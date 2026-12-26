// 宝塔式的「WordPress 管理」页（管理员）：全部 WordPress 站点、批量更新、插件漏洞扫描、安全检查和加固。
// 数据和操作走原版的 /api/wordpress 和 /api/sites/{id}/wordpress。
import { useCallback, useEffect, useRef, useState } from "react";
import { Link, Navigate } from "react-router-dom";
import { api } from "../../../api";
import { useAuth } from "../../../context/AuthContext";
import {
  BtActions, BtBtn, BtCard, BtConfirm, BtDialog, BtNotice, BtPage, BtSearch, BtTable, BtTabs, BtToolbar,
  errText, localTime, useT, type BtColumn,
} from "../kit";

interface WpSite { site_id: string; domain: string; wp_version: string; vulns: number; critical_vulns: number }
interface Vuln { title: string; severity: string; fixed_in?: string | null; vuln_type: string }
interface PluginVuln { slug: string; name: string; installed_version: string; latest_version?: string | null; outdated: boolean; vulnerabilities?: Vuln[] }
interface Scan { plugin_vulns?: PluginVuln[]; total_vulns: number; critical_count: number; high_count: number; scanned_at: string }
interface Check { name: string; label: string; description?: string; status: string; auto_fixable: boolean }
interface History { check_name: string; status: string; checked_at: string }
interface BulkResult { site_id: string; domain?: string; ok: boolean; message?: string }
interface HardenResult { name: string; applied: boolean; message: string }
interface Ask { title: string; text: string; ok: string; run: () => Promise<unknown> }
type Target = "plugins" | "themes" | "core" | "all";

const rowKey = (s: WpSite) => s.site_id;
const vulnKey = (v: Vuln & { plugin: PluginVuln }) => `${v.plugin.slug}:${v.title}`;
const checkKey = (c: Check) => c.name;

function Toolkit() {
  const t = useT();
  const [tab, setTab] = useState("sites");
  const [sites, setSites] = useState<WpSite[] | null>(null);
  const [loadErr, setLoadErr] = useState("");
  // 核心可更新到的版本：字符串是新版本，null 是没有更新，"?" 是没查到
  const [updates, setUpdates] = useState<Record<string, string | null>>({});
  const [history, setHistory] = useState<Record<string, History[] | "error">>({});
  const [scans, setScans] = useState<Record<string, Scan>>({});
  const [checks, setChecks] = useState<Record<string, Check[]>>({});
  const [scanView, setScanView] = useState<string | null>(null);
  const [checkView, setCheckView] = useState<string | null>(null);
  const [search, setSearch] = useState("");
  const [error, setError] = useState("");
  const [ok, setOk] = useState("");
  const [busy, setBusy] = useState("");
  const [ask, setAsk] = useState<Ask | null>(null);
  // 逐站的长循环靠它停：卸载后 alive 为假，重新读列表后 round 变了
  const alive = useRef(true);
  const round = useRef(0);

  const loadHistory = useCallback(async (siteId: string) => {
    try {
      const rows = await api.get<History[]>(`/sites/${siteId}/wordpress/hardening-history`);
      setHistory((old) => ({ ...old, [siteId]: rows }));
    } catch {
      setHistory((old) => ({ ...old, [siteId]: "error" }));
    }
  }, []);
  const load = useCallback(async () => {
    const mine = ++round.current;
    try {
      // 列表接口把没装 WordPress 的网站也列了进来，它们的版本是 unknown
      const list = (await api.get<WpSite[]>("/wordpress/sites")).filter((s) => s.wp_version !== "unknown");
      if (!alive.current || mine !== round.current) return;
      setSites(list);
      setLoadErr("");
      setUpdates({});
      for (const s of list) void loadHistory(s.site_id);
      // 列表接口给的「可更新」永远是假，要逐个站点查；一个一个来，不挤占节点
      void (async () => {
        for (const s of list) {
          const v = await api.get<{ update_available?: string | null }>(`/sites/${s.site_id}/wordpress`).then((i) => i.update_available || null).catch(() => "?");
          if (!alive.current || mine !== round.current) return;
          setUpdates((old) => ({ ...old, [s.site_id]: v }));
        }
      })();
    } catch (err) {
      if (alive.current && mine === round.current) setLoadErr(errText(err));
    }
  }, [loadHistory]);
  useEffect(() => {
    alive.current = true;
    void load();
    return () => { alive.current = false; };
  }, [load]);

  const act = async (key: string, fn: () => Promise<string | void>) => {
    setBusy(key);
    setError("");
    setOk("");
    try {
      setOk((await fn()) || "");
      return true;
    } catch (err) {
      setError(errText(err));
      return false;
    } finally {
      setBusy("");
    }
  };

  const targetName: Record<Target, string> = { plugins: t("插件", "plugins"), themes: t("主题", "themes"), core: t("WordPress 核心", "WordPress core"), all: t("核心、插件和主题", "core, plugins and themes") };
  // 接口永远返回 200，每个站点成没成功要看 results；只看勾选数会把全部失败说成全部成功。
  // 节点不认 all，所以拆成三次；接口一次最多 50 个站点。
  const bulk = async (rows: WpSite[], target: Target): Promise<string> => {
    const bad: string[] = [];
    const steps: Target[] = target === "all" ? ["core", "plugins", "themes"] : [target];
    let good = 0;
    for (const step of steps) {
      for (let i = 0; i < rows.length; i += 50) {
        const r = await api.post<{ results?: BulkResult[] }>("/wordpress/bulk-update", { site_ids: rows.slice(i, i + 50).map((s) => s.site_id), target: step });
        for (const x of r.results || []) {
          if (x.ok) good++;
          else bad.push(`${x.domain || rows.find((s) => s.site_id === x.site_id)?.domain || x.site_id}（${targetName[step]}）: ${x.message || t("原因未知", "unknown error")}`);
        }
      }
    }
    await load();
    if (!good && !bad.length) throw new Error(t("服务器收到了请求，但没有返回任何站点的结果。", "The server accepted the request but reported on no sites."));
    if (bad.length) throw new Error(t(`成功 ${good} 项，失败 ${bad.length} 项：${bad.join("；")}`, `${good} succeeded, ${bad.length} failed: ${bad.join("; ")}`));
    return t(`${rows.length} 个站点的${targetName[target]}已更新`, `Updated ${targetName[target]} on ${rows.length} site(s)`);
  };
  const askBulk = (rows: WpSite[], target: Target) => {
    if (busy) return;
    setAsk({
      title: t("批量更新", "Bulk update"), ok: t("更新", "Update"), run: () => act("ask", () => bulk(rows, target)),
      text: t(`确定更新 ${rows.length} 个站点的${targetName[target]}吗？文件会被覆盖，直接改过的代码会丢失。更新前不会自动备份，出问题也不会自动退回；重要的站点请到站点的 WordPress 页用「安全更新」。`, `Update ${targetName[target]} on ${rows.length} site(s)? Files are overwritten, including local edits. No backup is made and nothing rolls back; use Safe update on the site's own page for important sites.`),
    });
  };
  const scan = (s: WpSite) => act(`scan:${s.site_id}`, async () => {
    const r = await api.post<Scan>(`/sites/${s.site_id}/wordpress/vuln-scan`);
    setScans((old) => ({ ...old, [s.site_id]: r }));
    // 扫描结果已经在手上，不用为它把所有站点重新探测一遍
    setSites((old) => old && old.map((x) => (x.site_id === s.site_id ? { ...x, vulns: r.total_vulns ?? 0, critical_vulns: r.critical_count ?? 0 } : x)));
    setScanView(s.site_id);
  });
  const readCheck = async (siteId: string) => {
    // 接口直接返回数组；也认 { checks: [...] } 的写法
    const r = await api.get<Check[] | { checks?: Check[] }>(`/sites/${siteId}/wordpress/security-check`);
    setChecks((old) => ({ ...old, [siteId]: Array.isArray(r) ? r : r?.checks || [] }));
    await loadHistory(siteId);
  };
  const checkOne = (s: WpSite) => act(`check:${s.site_id}`, async () => { await readCheck(s.site_id); setCheckView(s.site_id); });
  const checkAll = () => act("all", async () => {
    const bad: string[] = [];
    for (const s of sites || []) {
      if (!alive.current) return;
      await readCheck(s.site_id).catch((err) => bad.push(`${s.domain}: ${errText(err)}`));
    }
    if (bad.length) throw new Error(t(`${bad.length} 个站点检查失败：${bad.join("；")}`, `${bad.length} site(s) failed: ${bad.join("; ")}`));
    return t("全部站点已检查", "All sites checked");
  });

  const checkName = (c: { name: string; label: string }) => ({
    "disable-file-editing": t("禁止在后台编辑文件", "File editing disabled"),
    "wp-config-perms": t("wp-config.php 权限", "wp-config.php permissions"),
    "debug-disabled": t("关闭调试模式", "Debug mode disabled"),
    "db-prefix": t("数据库表前缀不是默认的 wp_", "Non-default DB prefix"),
    "block-php-uploads": t("禁止运行上传目录里的 PHP", "PHP blocked in uploads"),
    "force-ssl": t("后台强制使用 HTTPS", "Force SSL admin"),
    "auto-updates": t("核心自动更新", "Core auto-updates"),
  } as Record<string, string>)[c.name] || c.label;
  // 每一项修复都可能在 200 里返回 applied: false，要逐项看，不能笼统报成功
  const askFix = (s: WpSite, list: Check[]) => setAsk({
    title: t("修复安全项", "Apply fixes"), ok: t("修复", "Fix"),
    text: t(
      `确定在「${s.domain}」上修复：${list.map(checkName).join("、")}？会直接改动网站的 wp-config.php 或 uploads/.htaccess，不会先做备份，面板里也没有一键还原。${list.some((c) => c.name === "force-ssl") ? "注意：网站没有可用的 HTTPS 证书时，强制 HTTPS 会让你登录不了 WordPress 后台。" : ""}${list.some((c) => c.name === "block-php-uploads") ? "禁止上传目录运行 PHP 会在网站的 nginx 配置里加一条规则，已有的 uploads/.htaccess 会被替换；要取消，到网站设置的「防火墙/防盗链」里关闭。" : ""}`,
      `Apply on ${s.domain}: ${list.map(checkName).join(", ")}? This edits wp-config.php or uploads/.htaccess directly; no backup is made and there is no one-click undo.${list.some((c) => c.name === "force-ssl") ? " Without a working HTTPS certificate, forcing SSL locks you out of the WordPress admin." : ""}${list.some((c) => c.name === "block-php-uploads") ? " Blocking PHP in uploads adds a rule to the site's nginx configuration and replaces an existing uploads/.htaccess; turn it off again in the site's firewall settings." : ""}`),
    run: () => act("ask", async () => {
      const r = await api.post<HardenResult[]>(`/sites/${s.site_id}/wordpress/harden`, { fixes: list.map((c) => c.name) });
      const results = Array.isArray(r) ? r : [];
      const bad = results.filter((x) => !x.applied).map((x) => `${checkName({ name: x.name, label: x.name })}（${x.message || t("没有给出原因", "no reason given")}）`);
      let recheck = "";
      await readCheck(s.site_id).catch((err) => { recheck = t(`；重新检查失败：${errText(err)}`, `; re-check failed: ${errText(err)}`); });
      if (!results.length) throw new Error(t("服务器收到了请求，但没有返回修复结果。", "The server accepted the request but reported no fixes.") + recheck);
      if (bad.length || recheck) throw new Error(t(`${results.length} 项里修复了 ${results.length - bad.length} 项`, `Applied ${results.length - bad.length} of ${results.length}`) + (bad.length ? t(`，没有修复：${bad.join("；")}`, `; not applied: ${bad.join("; ")}`) : "") + recheck);
      return t(`已修复 ${results.length} 项`, `${results.length} fixed`);
    }),
  });
  const fixable = (list?: Check[]) => (list || []).filter((c) => c.status !== "pass" && c.auto_fixable);
  const lastChecked = (h?: History[] | "error") => (Array.isArray(h) ? h.reduce((max, r) => (r.checked_at > max ? r.checked_at : max), "") : "");
  /** 本次检查的结果优先，没有就用上次存下来的 */
  const verdict = (s: WpSite) => {
    const h = history[s.site_id];
    const list: { status: string }[] | undefined = checks[s.site_id] || (Array.isArray(h) && h.length ? h : undefined);
    if (!list) return h === "error" ? <span className="text-danger-500">{t("读取失败", "Failed to load")}</span> : <span className="text-dark-300">{h ? t("没有检查过", "Never checked") : "…"}</span>;
    const open = list.filter((c) => c.status !== "pass").length;
    // 警告也算没通过，只有全部通过才显示通过
    if (!list.length) return <span className="text-dark-300">{t("没有返回检查项", "No checks returned")}</span>;
    return open ? <span className={list.some((c) => c.status === "fail") ? "text-danger-500" : "text-warn-500"}>{t(`${open} 项未通过`, `${open} open`)}</span> : <span className="text-rust-400">{t("全部通过", "All passed")}</span>;
  };
  const severity = (s: string) => (s === "critical" ? <span className="text-danger-500 font-semibold">{t("严重", "Critical")}</span> : s === "high" ? <span className="text-danger-500">{t("高危", "High")}</span> : s === "medium" ? t("中危", "Medium") : s === "low" ? t("低危", "Low") : s);

  const nameCol: BtColumn<WpSite> = { key: "domain", title: t("网站", "Website"), sort: (s) => s.domain, render: (s) => <Link className="bt-link font-medium" to={`/sites/${s.site_id}/wordpress`}>{s.domain}</Link> };
  const versionCol: BtColumn<WpSite> = { key: "version", title: t("WordPress 版本", "WordPress"), sort: (s) => s.wp_version, render: (s) => <span className="font-mono">{s.wp_version}</span> };
  const siteColumns: BtColumn<WpSite>[] = [
    nameCol, versionCol,
    { key: "update", title: t("核心更新", "Core update"), sort: (s) => (updates[s.site_id] ? 0 : 1), render: (s) => { const u = updates[s.site_id]; return u === undefined ? <span className="text-dark-300">{t("检查中…", "Checking…")}</span> : u === "?" ? <span className="text-danger-500">{t("没查到", "Unknown")}</span> : u ? <span className="bt-tag">{t(`可更新到 ${u}`, `${u} available`)}</span> : <span className="text-dark-300">{t("没有新版本", "None")}</span>; } },
    { key: "vulns", title: t("插件漏洞", "Plugin vulnerabilities"), sort: (s) => s.critical_vulns * 1000 + s.vulns, render: (s) => (s.vulns > 0 ? <span className="text-danger-500">{t(`${s.vulns} 个`, `${s.vulns}`)}{s.critical_vulns > 0 && t(`（严重 ${s.critical_vulns}）`, ` (${s.critical_vulns} critical)`)}</span> : <span className="text-dark-300" title={t("以最近一次扫描为准；从没扫描过也显示这个", "From the latest scan; also shown when never scanned")}>{t("没有记录", "None recorded")}</span>) },
    {
      key: "ops", title: t("操作", "Actions"), align: "right",
      render: (s) => <BtActions actions={[
        { label: t("管理", "Manage"), to: `/sites/${s.site_id}/wordpress` },
        { label: busy === `scan:${s.site_id}` ? t("扫描中", "Scanning") : t("扫描漏洞", "Scan"), disabled: !!busy, onClick: () => { void scan(s); } },
        ...(scans[s.site_id] ? [{ label: t("扫描结果", "Result"), onClick: () => setScanView(s.site_id) }] : []),
        { label: t("更新", "Update"), disabled: !!busy, title: t("更新核心、全部插件和全部主题", "Update core, all plugins and themes"), onClick: () => askBulk([s], "all") },
      ]} />,
    },
  ];
  const secColumns: BtColumn<WpSite>[] = [
    nameCol, versionCol,
    { key: "verdict", title: t("检查结果", "Result"), render: verdict },
    { key: "last", title: t("上次检查", "Last check"), sort: (s) => lastChecked(history[s.site_id]), render: (s) => localTime(lastChecked(history[s.site_id])) },
    {
      key: "ops", title: t("操作", "Actions"), align: "right",
      render: (s) => <BtActions actions={[
        { label: busy === `check:${s.site_id}` ? t("检查中", "Checking") : checks[s.site_id] ? t("重新检查", "Re-check") : t("检查", "Check"), disabled: !!busy, onClick: () => { void checkOne(s); } },
        ...(checks[s.site_id] ? [{ label: t("详情", "Details"), onClick: () => setCheckView(s.site_id) }] : []),
        ...(fixable(checks[s.site_id]).length ? [{ label: t(`修复 ${fixable(checks[s.site_id]).length} 项`, `Fix ${fixable(checks[s.site_id]).length}`), disabled: !!busy, onClick: () => askFix(s, fixable(checks[s.site_id])) }] : []),
      ]} />,
    },
  ];

  const all = sites || [];
  const q = search.trim().toLowerCase();
  const rows = all.filter((s) => !q || s.domain.toLowerCase().includes(q));
  const upCount = all.filter((s) => updates[s.site_id] && updates[s.site_id] !== "?").length;
  const pending = all.some((s) => updates[s.site_id] === undefined);
  const vulns = all.reduce((n, s) => n + s.vulns, 0);
  const critical = all.reduce((n, s) => n + s.critical_vulns, 0);
  const scanSite = all.find((s) => s.site_id === scanView);
  const scanned = scanView ? scans[scanView] : undefined;
  const checkSite = all.find((s) => s.site_id === checkView);
  const checked = checkView ? checks[checkView] : undefined;
  const notices = (
    <>
      {error && <div className="mb-3"><BtNotice kind="error" onClose={() => setError("")}>{error}</BtNotice></div>}
      {ok && <div className="mb-3"><BtNotice kind="ok" onClose={() => setOk("")}>{ok}</BtNotice></div>}
    </>
  );
  const empty = sites === null ? t("读取失败", "Failed to load") : q ? t("没有匹配的网站", "No match") : t("没有找到 WordPress 网站，先在网站的 WordPress 页里安装", "No WordPress sites; install WordPress on a site first");
  const tools = (
    <>
      <span className="flex-1" />
      <BtSearch value={search} onChange={setSearch} placeholder={t("请输入域名", "Search sites")} />
      <BtBtn disabled={!!busy} onClick={() => { setBusy("refresh"); void load().finally(() => setBusy("")); }}>{busy === "refresh" ? t("读取中…", "Loading…") : t("刷新", "Refresh")}</BtBtn>
    </>
  );

  return (
    <BtPage>
      <BtTabs active={tab} onChange={(k) => { setSearch(""); setTab(k); }}
        tabs={[{ key: "sites", label: t("WordPress 网站", "WordPress sites"), count: sites?.length }, { key: "security", label: t("安全检查", "Security") }]}
        right={<Link className="bt-link" to="/wordpress-toolkit?view=orig">{t("原版页面", "Original page")}</Link>} />
      <BtCard>
        {!checkSite && notices}
        {loadErr && <div className="mb-3"><BtNotice kind="error">{t(`WordPress 网站读取失败：${loadErr}`, `Could not load the WordPress sites: ${loadErr}`)}</BtNotice></div>}
        {tab === "sites" ? (
          <>
            <dl className="bt-kv mb-4">
              <div><dt>{t("WordPress 网站", "WordPress sites")}</dt><dd>{sites ? all.length : "-"}</dd></div>
              <div><dt>{t("核心可更新", "Core updates")}</dt><dd className={upCount ? "text-danger-500" : undefined}>{sites ? upCount : "-"}{pending && <span className="ml-2 text-xs font-normal text-dark-300">{t("检查中…", "checking…")}</span>}</dd></div>
              <div><dt>{t("插件漏洞", "Vulnerabilities")}</dt><dd className={vulns ? "text-danger-500" : undefined}>{sites ? vulns : "-"}{critical > 0 && t(`（严重 ${critical}）`, ` (${critical} critical)`)}</dd></div>
            </dl>
            <BtToolbar>
              {/* 批量更新要先勾选，入口在表格底部 */}
              <BtBtn kind="primary" disabled={!!busy || !all.length} onClick={() => askBulk(all, "all")}>{t("更新全部网站", "Update all sites")}</BtBtn>
              {tools}
            </BtToolbar>
            <BtTable key="sites" rows={rows} columns={siteColumns} rowKey={rowKey} loading={sites === null && !loadErr} empty={empty}
              batch={(["plugins", "themes", "core", "all"] as Target[]).map((k) => ({ key: k, label: t(`更新${targetName[k]}`, `Update ${targetName[k]}`), run: (list: WpSite[]) => askBulk(list, k) }))} />
            <ul className="bt-tips mt-3">
              <li>{t("只列出当前节点上属于你自己账号的网站；响应超过 5 秒的网站可能不在列表里，刷新再试。", "Only your own sites on the current node are listed; a site that takes over 5 seconds to answer may be missing.")}</li>
              <li>{t("漏洞扫描只对照内置的 14 条常见插件漏洞，不是实时漏洞库，没有发现不等于没有漏洞。", "Scans check against 14 built-in plugin vulnerabilities, not a live feed.")}</li>
            </ul>
          </>
        ) : (
          <>
            <BtToolbar>
              <BtBtn kind="primary" disabled={!!busy || !all.length} onClick={() => { void checkAll(); }}>{busy === "all" ? t("检查中…", "Checking…") : t("检查全部网站", "Check all sites")}</BtBtn>
              {tools}
            </BtToolbar>
            <BtTable key="security" rows={rows} columns={secColumns} rowKey={rowKey} loading={sites === null && !loadErr} empty={empty} />
            <ul className="bt-tips mt-3"><li>{t("没有重新检查时显示的是上次存下来的结果；要修复，先点「检查」。", "Until re-checked, the last stored result is shown; run a check before fixing.")}</li></ul>
          </>
        )}
      </BtCard>

      {scanSite && scanned && (() => {
        const list = (scanned.plugin_vulns || []).flatMap((p) => (p.vulnerabilities || []).map((v) => ({ ...v, plugin: p })));
        const old = (scanned.plugin_vulns || []).filter((p) => p.outdated);
        return (
          <BtDialog title={t(`漏洞扫描：${scanSite.domain}`, `Vulnerability scan: ${scanSite.domain}`)} width={860} onClose={() => setScanView(null)} footer={<BtBtn onClick={() => setScanView(null)}>{t("关闭", "Close")}</BtBtn>}>
            <dl className="bt-kv mb-4">
              <div><dt>{t("漏洞总数", "Total")}</dt><dd>{scanned.total_vulns ?? 0}</dd></div>
              <div><dt>{t("严重", "Critical")}</dt><dd className={scanned.critical_count ? "text-danger-500" : undefined}>{scanned.critical_count ?? 0}</dd></div>
              <div><dt>{t("高危", "High")}</dt><dd className={scanned.high_count ? "text-danger-500" : undefined}>{scanned.high_count ?? 0}</dd></div>
              <div><dt>{t("扫描时间", "Scanned")}</dt><dd>{localTime(scanned.scanned_at)}</dd></div>
            </dl>
            <BtTable rows={list} rowKey={vulnKey} empty={t("没有发现已知漏洞", "No known vulnerabilities found")} columns={[
              { key: "plugin", title: t("插件", "Plugin"), render: (v) => v.plugin.name || v.plugin.slug },
              { key: "severity", title: t("级别", "Severity"), render: (v) => severity(v.severity) },
              { key: "title", title: t("漏洞", "Vulnerability"), render: (v) => v.title || v.vuln_type },
              { key: "version", title: t("当前版本", "Installed"), render: (v) => v.plugin.installed_version },
              { key: "fixed", title: t("修复版本", "Fixed in"), render: (v) => v.fixed_in || "-" },
            ]} />
            <ul className="bt-tips mt-3">
              {old.length > 0 && <li>{t(`有新版本的插件：${old.map((p) => p.name || p.slug).join("、")}`, `Plugins with updates: ${old.map((p) => p.name || p.slug).join(", ")}`)}</li>}
              <li>{t("只对照内置的 14 条常见插件漏洞，不是实时漏洞库。", "Checked against 14 built-in plugin vulnerabilities, not a live feed.")}</li>
            </ul>
          </BtDialog>
        );
      })()}

      {checkSite && checked && (
        <BtDialog title={t(`安全检查：${checkSite.domain}`, `Security check: ${checkSite.domain}`)} width={860} onClose={() => setCheckView(null)}
          footer={<><BtBtn onClick={() => setCheckView(null)}>{t("关闭", "Close")}</BtBtn>{fixable(checked).length > 0 && <BtBtn kind="primary" disabled={!!busy} onClick={() => askFix(checkSite, fixable(checked))}>{t(`修复全部 ${fixable(checked).length} 项`, `Fix all ${fixable(checked).length}`)}</BtBtn>}</>}>
          {notices}
          <BtTable rows={checked} rowKey={checkKey} empty={t("没有返回检查项", "No checks returned")} columns={[
            { key: "name", title: t("检查项", "Check"), render: (c) => <span title={c.description}>{checkName(c)}</span> },
            { key: "status", title: t("结果", "Result"), sort: (c) => c.status, render: (c) => (c.status === "pass" ? <span className="text-rust-400">{t("通过", "Pass")}</span> : c.status === "warning" ? <span className="text-warn-500">{t("建议处理", "Warning")}</span> : <span className="text-danger-500">{t("未通过", "Fail")}</span>) },
            { key: "ops", title: t("操作", "Actions"), align: "right", render: (c) => (c.status === "pass" ? "-" : c.auto_fixable ? <BtActions actions={[{ label: t("修复", "Fix"), disabled: !!busy, onClick: () => askFix(checkSite, [c]) }]} /> : <span className="text-dark-300">{t("需要手动处理", "Fix by hand")}</span>) },
          ]} />
        </BtDialog>
      )}

      {ask && (
        <BtConfirm title={ask.title} danger busy={busy === "ask"} okText={ask.ok} onCancel={() => { if (busy !== "ask") setAsk(null); }} onOk={async () => { await ask.run(); setAsk(null); }}>
          <p>{ask.text}</p>
        </BtConfirm>
      )}
    </BtPage>
  );
}

export default function BtWpToolkit() {
  const { user } = useAuth();
  if (!user || user.role !== "admin") return <Navigate to="/" replace />;
  return <Toolkit />;
}
