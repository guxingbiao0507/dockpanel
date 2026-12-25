// 宝塔式的「网站」页：分类页签、工具栏、带勾选的表格、行内文字操作、批量操作，
// 「设置」是一个左侧页签的弹窗。数据和操作全部走原版的 /api/sites 等接口。
import { useCallback, useEffect, useMemo, useState, type FormEvent } from "react";
import { Link } from "react-router-dom";
import { api } from "../../../api";
import ProvisionLog from "../../../components/ProvisionLog";
import { useAuth } from "../../../context/AuthContext";
import {
  BtActions, BtBtn, BtCard, BtConfirm, BtDialog, BtNotice, BtPage, BtRow, BtSearch, BtState, BtTable, BtTabs, BtToolbar,
  errText, useT, type BtColumn,
} from "../kit";

interface Site {
  id: string;
  domain: string;
  runtime: string;
  status: string;
  ssl_enabled: boolean;
  enabled: boolean;
  php_version?: string | null;
  created_at: string;
  owner_email?: string | null;
}
interface PhpVersion {
  version: string;
  installed: boolean;
  fpm_running: boolean;
}
interface Backup {
  id: string;
  filename: string;
  size_bytes: number;
  created_at: string;
}

const RUNTIMES = ["php", "static", "node", "python", "proxy"] as const;

function runtimeName(t: (zh: string, en: string) => string, r: string): string {
  switch (r) {
    case "php": return t("PHP 项目", "PHP");
    case "static": return t("HTML 项目", "Static");
    case "node": return t("Node 项目", "Node.js");
    case "python": return t("Python 项目", "Python");
    case "proxy": return t("反向代理", "Reverse proxy");
    default: return r;
  }
}

const rootOf = (s: Site) => `/var/www/${s.domain}/public`;
const day = (iso: string) => iso.slice(0, 10);
const size = (n: number) => (n >= 1 << 20 ? `${(n / (1 << 20)).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);

/* ── 添加站点 ─────────────────────────────────────────── */

function AddSite({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const t = useT();
  const [domain, setDomain] = useState("");
  const [runtime, setRuntime] = useState("php");
  const [php, setPhp] = useState("");
  const [preset, setPreset] = useState("generic");
  const [port, setPort] = useState("");
  const [command, setCommand] = useState("");
  const [db, setDb] = useState("");
  const [dbName, setDbName] = useState("");
  const [versions, setVersions] = useState<PhpVersion[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [created, setCreated] = useState<Site | null>(null);
  const [dbNote, setDbNote] = useState("");

  useEffect(() => {
    api.get<{ versions: PhpVersion[] }>("/php/versions").then((d) => {
      const installed = d.versions.filter((v) => v.installed);
      setVersions(installed);
      setPhp(installed.length ? installed[installed.length - 1].version : "");
    }).catch(() => {});
  }, []);

  // 数据库名默认跟着域名走：只留字母数字和下划线
  const suggested = domain.trim().toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 32);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setError("");
    setBusy(true);
    try {
      const body: Record<string, unknown> = { domain: domain.trim(), runtime };
      if (runtime === "php") {
        body.php_version = php;
        body.php_preset = preset;
      }
      if (runtime === "proxy") body.proxy_port = parseInt(port, 10);
      if (runtime === "node" || runtime === "python") body.app_command = command;
      const site = await api.post<Site>("/sites", body);
      if (db) {
        try {
          await api.post("/databases", { site_id: site.id, name: dbName.trim() || suggested, engine: db });
          setDbNote(t(`数据库 ${dbName.trim() || suggested} 已创建，账号密码在「数据库」页查看。`, `Database ${dbName.trim() || suggested} created; see the Databases page for its credentials.`));
        } catch (err) {
          setDbNote(t(`站点已创建，但数据库没有建成：${errText(err)}。可以稍后在「数据库」页再建。`, `The site was created but the database was not: ${errText(err)}.`));
        }
      }
      setCreated(site);
      onDone();
    } catch (err) {
      setError(errText(err));
    } finally {
      setBusy(false);
    }
  };

  if (created) {
    return (
      <BtDialog title={t(`正在创建站点 ${created.domain}`, `Creating ${created.domain}`)} onClose={onClose} footer={<BtBtn kind="primary" onClick={onClose}>{t("完成", "Done")}</BtBtn>}>
        {dbNote && <div className="mb-4"><BtNotice kind="info">{dbNote}</BtNotice></div>}
        <div data-no-i18n={undefined}><ProvisionLog siteId={created.id} onComplete={onDone} /></div>
      </BtDialog>
    );
  }

  return (
    <BtDialog
      title={t("添加站点", "Add site")}
      onClose={onClose}
      footer={
        <>
          <BtBtn onClick={onClose}>{t("取消", "Cancel")}</BtBtn>
          <BtBtn kind="primary" type="submit" disabled={busy || !domain.trim() || (runtime === "php" && !php)} onClick={() => (document.getElementById("bt-add-site") as HTMLFormElement | null)?.requestSubmit()}>
            {busy ? t("创建中…", "Creating…") : t("确定", "OK")}
          </BtBtn>
        </>
      }
    >
      <form id="bt-add-site" onSubmit={submit}>
        {error && <div className="mb-4"><BtNotice kind="error">{error}</BtNotice></div>}
        <BtRow label={t("域名", "Domain")} required hint={t("一个站点填一个主域名，例如 www.example.com；域名要先解析到本机才能签发证书。", "One primary domain per site, e.g. www.example.com.")}>
          <input className="bt-input" value={domain} onChange={(e) => setDomain(e.target.value)} placeholder="www.example.com" autoFocus />
        </BtRow>
        <BtRow label={t("项目类型", "Type")}>
          <select className="bt-select" style={{ width: 220 }} value={runtime} onChange={(e) => setRuntime(e.target.value)}>
            {RUNTIMES.map((r) => <option key={r} value={r}>{runtimeName(t, r)}</option>)}
          </select>
        </BtRow>
        <BtRow label={t("根目录", "Root")} hint={t("根目录由面板按域名固定生成，不能自选。", "The root is derived from the domain.")}>
          <input className="bt-input" value={domain.trim() ? `/var/www/${domain.trim()}/public` : "/var/www/"} readOnly />
        </BtRow>
        {runtime === "php" && (
          <>
            <BtRow label={t("PHP 版本", "PHP version")} hint={versions.length === 0 ? <>{t("还没有安装 PHP，", "No PHP installed. ")}<Link className="bt-link" to="/plus/php">{t("去安装", "Install")}</Link></> : undefined}>
              <select className="bt-select" style={{ width: 220 }} value={php} onChange={(e) => setPhp(e.target.value)}>
                {versions.map((v) => <option key={v.version} value={v.version}>PHP-{v.version.replace(".", "")}</option>)}
              </select>
            </BtRow>
            <BtRow label={t("程序类型", "Preset")} hint={t("决定伪静态规则和入口目录。", "Sets the rewrite rules and the entry directory.")}>
              <select className="bt-select" style={{ width: 220 }} value={preset} onChange={(e) => setPreset(e.target.value)}>
                {["generic", "laravel", "wordpress", "drupal", "joomla", "symfony", "codeigniter", "magento"].map((p) => (
                  <option key={p} value={p}>{p === "generic" ? t("通用 PHP", "Generic PHP") : p.charAt(0).toUpperCase() + p.slice(1)}</option>
                ))}
              </select>
            </BtRow>
          </>
        )}
        {runtime === "proxy" && (
          <BtRow label={t("目标端口", "Target port")} required hint={t("本机上已经在运行的服务端口，例如 3000。", "The local port your service already listens on.")}>
            <input className="bt-input" style={{ width: 220 }} value={port} onChange={(e) => setPort(e.target.value.replace(/\D/g, ""))} placeholder="3000" />
          </BtRow>
        )}
        {(runtime === "node" || runtime === "python") && (
          <BtRow label={t("启动命令", "Start command")} required>
            <input className="bt-input font-mono" value={command} onChange={(e) => setCommand(e.target.value)} placeholder={runtime === "node" ? "node server.js" : "python app.py"} />
          </BtRow>
        )}
        <BtRow label={t("数据库", "Database")}>
          <span className="flex flex-wrap items-center gap-2">
            <select className="bt-select" style={{ width: 220 }} value={db} onChange={(e) => setDb(e.target.value)}>
              <option value="">{t("不创建", "None")}</option>
              <option value="mysql">MySQL</option>
              <option value="postgres">PostgreSQL</option>
            </select>
            {db && <input className="bt-input" style={{ width: 220 }} value={dbName} onChange={(e) => setDbName(e.target.value)} placeholder={suggested || t("数据库名", "Database name")} aria-label={t("数据库名", "Database name")} />}
          </span>
        </BtRow>
      </form>
    </BtDialog>
  );
}

/* ── 站点设置（左侧页签） ─────────────────────────────── */

function SiteSettings({ site, onClose, onChanged }: { site: Site; onClose: () => void; onChanged: () => void }) {
  const t = useT();
  const [tab, setTab] = useState("domain");
  const [versions, setVersions] = useState<PhpVersion[]>([]);
  const [php, setPhp] = useState(site.php_version || "");
  const [backups, setBackups] = useState<Backup[] | null>(null);
  const [busy, setBusy] = useState("");
  const [note, setNote] = useState<{ kind: "ok" | "error"; text: string } | null>(null);

  useEffect(() => {
    if (site.runtime === "php") api.get<{ versions: PhpVersion[] }>("/php/versions").then((d) => setVersions(d.versions.filter((v) => v.installed))).catch(() => {});
  }, [site.runtime]);
  const loadBackups = useCallback(() => {
    api.get<Backup[]>(`/sites/${site.id}/backups`).then(setBackups).catch(() => setBackups([]));
  }, [site.id]);
  useEffect(() => {
    if (tab === "backup" && backups === null) loadBackups();
  }, [tab, backups, loadBackups]);

  const run = async (key: string, fn: () => Promise<unknown>, ok: string) => {
    setBusy(key);
    setNote(null);
    try {
      await fn();
      setNote({ kind: "ok", text: ok });
      onChanged();
    } catch (err) {
      setNote({ kind: "error", text: errText(err) });
    } finally {
      setBusy("");
    }
  };

  const tabs: [string, string][] = [
    ["domain", t("域名管理", "Domain")],
    ["dir", t("网站目录", "Directory")],
    ...(site.runtime === "php" ? ([["php", t("PHP 版本", "PHP version")]] as [string, string][]) : []),
    ["ssl", "SSL"],
    ["rewrite", t("伪静态", "Rewrite")],
    ["limit", t("访问限制", "Access")],
    ["backup", t("备份", "Backups")],
    ["log", t("网站日志", "Logs")],
    ["other", t("其他设置", "Other")],
  ];
  const jump = (to: string, text: string) => <Link className="bt-btn bt-btn-default" to={to} onClick={onClose}>{text}</Link>;

  return (
    <BtDialog title={t(`站点修改[${site.domain}] -- 添加时间[${day(site.created_at)}]`, `Site settings [${site.domain}] — added ${day(site.created_at)}`)} onClose={onClose} width={860}>
      <div className="bt-side-tabs">
        <nav aria-label={t("设置分类", "Sections")}>
          {tabs.map(([k, label]) => <button key={k} type="button" className={tab === k ? "active" : ""} onClick={() => { setTab(k); setNote(null); }}>{label}</button>)}
        </nav>
        <section>
          {note && <div className="mb-4"><BtNotice kind={note.kind} onClose={() => setNote(null)}>{note.text}</BtNotice></div>}

          {tab === "domain" && (
            <div className="space-y-4">
              <table className="bt-table">
                <thead><tr><th>{t("域名", "Domain")}</th><th>{t("端口", "Port")}</th><th style={{ textAlign: "right" }}>{t("操作", "Actions")}</th></tr></thead>
                <tbody><tr><td><a className="bt-link" href={`http://${site.domain}`} target="_blank" rel="noreferrer">{site.domain}</a></td><td>{site.ssl_enabled ? "80 / 443" : "80"}</td><td style={{ textAlign: "right" }} className="text-dark-400">{t("主域名", "Primary")}</td></tr></tbody>
              </table>
              <p className="text-dark-300 leading-6">{t("改主域名、添加别名域名在完整设置里操作。", "Renaming and aliases live in the full settings.")}</p>
              {jump(`/sites/${site.id}?view=orig`, t("打开完整设置", "Open full settings"))}
            </div>
          )}

          {tab === "dir" && (
            <div className="space-y-4">
              <BtRow label={t("网站目录", "Root")}><input className="bt-input font-mono" value={rootOf(site)} readOnly /></BtRow>
              <BtRow label={t("项目类型", "Type")}><input className="bt-input" value={runtimeName(t, site.runtime)} readOnly /></BtRow>
              {jump(`/sites/${site.id}/files`, t("打开文件管理", "Open file manager"))}
            </div>
          )}

          {tab === "php" && (
            <div className="space-y-4">
              <BtRow label={t("PHP 版本", "PHP version")} hint={<>{t("列表里只有已安装的版本，", "Only installed versions are listed. ")}<Link className="bt-link" to="/plus/php" onClick={onClose}>{t("安装其他版本", "Install more")}</Link></>}>
                <span className="flex items-center gap-2">
                  <select className="bt-select" style={{ width: 200 }} value={php} onChange={(e) => setPhp(e.target.value)}>
                    {!versions.some((v) => v.version === php) && <option value={php}>{php ? `PHP-${php.replace(".", "")}` : t("请选择", "Choose")}</option>}
                    {versions.map((v) => <option key={v.version} value={v.version}>PHP-{v.version.replace(".", "")}</option>)}
                  </select>
                  <BtBtn kind="primary" disabled={!php || busy === "php"} onClick={() => run("php", () => api.put(`/sites/${site.id}/php`, { version: php }), t(`已切换到 PHP ${php}`, `Switched to PHP ${php}`))}>
                    {busy === "php" ? t("切换中…", "Switching…") : t("切换", "Switch")}
                  </BtBtn>
                </span>
              </BtRow>
            </div>
          )}

          {tab === "ssl" && (
            <div className="space-y-4">
              <BtNotice kind={site.ssl_enabled ? "ok" : "info"}>{site.ssl_enabled ? t("这个站点已经部署了证书。", "A certificate is deployed.") : t("这个站点还没有部署证书。", "No certificate deployed yet.")}</BtNotice>
              <p className="text-dark-300 leading-6">{t("申请 Let's Encrypt 证书前，域名必须已经解析到本机，并且 80 端口能从公网访问。", "The domain must resolve here and port 80 must be reachable before requesting a certificate.")}</p>
              <div className="flex flex-wrap gap-2">
                <BtBtn kind="primary" disabled={busy === "ssl"} onClick={() => run("ssl", () => api.post(`/sites/${site.id}/ssl`), t("证书已签发并部署", "Certificate issued"))}>
                  {busy === "ssl" ? t("申请中…", "Requesting…") : site.ssl_enabled ? t("重新申请", "Request again") : t("申请 Let's Encrypt 证书", "Request Let's Encrypt")}
                </BtBtn>
                {jump(`/sites/${site.id}?view=orig`, t("DNS 验证、上传证书", "DNS-01, upload"))}
              </div>
            </div>
          )}

          {tab === "rewrite" && (
            <div className="space-y-4">
              <p className="text-dark-300 leading-6">{t("伪静态规则、防盗链、自定义 Nginx 片段在「站点增强」里，按站点保存，改完自动检查配置并重载。", "Rewrite rules, hotlink protection and custom Nginx snippets live in Site Tools.")}</p>
              {jump(`/plus/sites/${site.id}`, t("打开站点增强", "Open Site Tools"))}
            </div>
          )}

          {tab === "limit" && (
            <div className="space-y-4">
              <p className="text-dark-300 leading-6">{t("密码访问、IP 黑白名单、限速在「站点增强」里；WAF 和安全响应头在完整设置里。", "Password protection, IP lists and rate limits are in Site Tools; WAF and security headers are in the full settings.")}</p>
              <div className="flex flex-wrap gap-2">
                {jump(`/plus/sites/${site.id}`, t("打开站点增强", "Open Site Tools"))}
                {jump(`/sites/${site.id}?view=orig`, t("WAF 与安全头", "WAF & headers"))}
              </div>
            </div>
          )}

          {tab === "backup" && (
            <div className="space-y-3">
              <div className="flex flex-wrap gap-2">
                <BtBtn kind="primary" disabled={busy === "backup"} onClick={() => run("backup", async () => { await api.post(`/sites/${site.id}/backups`); loadBackups(); }, t("备份已开始，稍后刷新列表。", "Backup started."))}>
                  {busy === "backup" ? t("备份中…", "Backing up…") : t("立即备份", "Back up now")}
                </BtBtn>
                <BtBtn onClick={loadBackups}>{t("刷新", "Refresh")}</BtBtn>
                {jump(`/sites/${site.id}/backups`, t("恢复、定时备份", "Restore, schedule"))}
              </div>
              <table className="bt-table">
                <thead><tr><th>{t("文件名", "File")}</th><th>{t("大小", "Size")}</th><th>{t("备份时间", "Created")}</th></tr></thead>
                <tbody>
                  {(backups || []).map((b) => <tr key={b.id}><td className="font-mono">{b.filename}</td><td>{size(b.size_bytes)}</td><td>{b.created_at.replace("T", " ").slice(0, 19)}</td></tr>)}
                  {(backups || []).length === 0 && <tr><td colSpan={3}><div className="bt-empty">{backups === null ? t("加载中…", "Loading…") : t("暂无备份", "No backups")}</div></td></tr>}
                </tbody>
              </table>
            </div>
          )}

          {tab === "log" && (
            <div className="space-y-4">
              <p className="text-dark-300 leading-6">{t("访问日志和错误日志可以在线查看、搜索。", "Access and error logs can be viewed and searched.")}</p>
              {jump(`/sites/${site.id}?view=orig`, t("查看网站日志", "View logs"))}
            </div>
          )}

          {tab === "other" && (
            <div className="space-y-4">
              <BtRow label={t("运行状态", "Status")}>
                <span className="flex items-center gap-3">
                  <BtState on={site.enabled} onText={t("运行中", "Running")} offText={t("已停止", "Stopped")} />
                  <BtBtn disabled={busy === "toggle"} onClick={() => run("toggle", () => api.put(`/sites/${site.id}/toggle`, { enabled: !site.enabled }), site.enabled ? t("站点已停止", "Site stopped") : t("站点已启动", "Site started"))}>
                    {site.enabled ? t("停止站点", "Stop") : t("启动站点", "Start")}
                  </BtBtn>
                </span>
              </BtRow>
              <BtRow label={t("更多", "More")}>
                <span className="flex flex-wrap gap-2">
                  {jump(`/sites/${site.id}/crons`, t("计划任务", "Cron"))}
                  {jump(`/sites/${site.id}/deploy`, t("Git 部署", "Git deploy"))}
                  {jump(`/sites/${site.id}?view=orig`, t("完整设置", "Full settings"))}
                </span>
              </BtRow>
            </div>
          )}
        </section>
      </div>
    </BtDialog>
  );
}

/* ── 列表页 ─────────────────────────────────────────── */

export default function BtSites() {
  const t = useT();
  const { user } = useAuth();
  const isAdmin = user?.role === "admin";
  const [sites, setSites] = useState<Site[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [ok, setOk] = useState("");
  const [tab, setTab] = useState("all");
  const [search, setSearch] = useState("");
  const [all, setAll] = useState(false);
  const [adding, setAdding] = useState(false);
  const [editing, setEditing] = useState<string | null>(null);
  const [removing, setRemoving] = useState<Site[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [backupCount, setBackupCount] = useState<Record<string, number>>({});

  const load = useCallback(async () => {
    try {
      const list = await api.get<Site[]>(all && isAdmin ? "/admin/sites" : "/sites");
      setSites(list);
      setError("");
      // 「备份」一列：逐个站点数一下。站点多时只数前 50 个，其余显示「查看」
      const counts = await Promise.all(list.slice(0, 50).map((s) => api.get<Backup[]>(`/sites/${s.id}/backups`).then((b) => [s.id, b.length] as const).catch(() => [s.id, -1] as const)));
      setBackupCount(Object.fromEntries(counts));
    } catch (err) {
      setError(errText(err));
    } finally {
      setLoading(false);
    }
  }, [all, isAdmin]);
  useEffect(() => {
    load();
  }, [load]);

  const act = async (fn: () => Promise<unknown>, done: string) => {
    setBusy(true);
    setError("");
    setOk("");
    try {
      await fn();
      setOk(done);
      await load();
    } catch (err) {
      setError(errText(err));
    } finally {
      setBusy(false);
    }
  };
  /** 逐个执行，把失败的记下来而不是在第一个失败时停住 */
  const each = async (rows: Site[], fn: (s: Site) => Promise<unknown>, verb: string) => {
    const failed: string[] = [];
    for (const s of rows) {
      try {
        await fn(s);
      } catch (err) {
        failed.push(`${s.domain}：${errText(err)}`);
      }
    }
    if (failed.length) throw new Error(t(`${rows.length - failed.length} 个${verb}成功，${failed.length} 个失败 — ${failed.join("；")}`, `${rows.length - failed.length} ok, ${failed.length} failed — ${failed.join("; ")}`));
  };

  const present = useMemo(() => RUNTIMES.filter((r) => sites.some((s) => s.runtime === r)), [sites]);
  const tabs = [
    { key: "all", label: t("全部项目", "All"), count: sites.length },
    ...present.map((r) => ({ key: r as string, label: runtimeName(t, r), count: sites.filter((s) => s.runtime === r).length })),
  ];
  const q = search.trim().toLowerCase();
  const rows = sites.filter((s) => (tab === "all" || s.runtime === tab) && (!q || s.domain.toLowerCase().includes(q)));
  const editingSite = sites.find((s) => s.id === editing) || null;

  const columns: BtColumn<Site>[] = [
    { key: "domain", title: t("网站名", "Site"), sort: (s) => s.domain, render: (s) => <button type="button" className="bt-link font-medium" onClick={() => setEditing(s.id)}>{s.domain}</button> },
    {
      key: "status", title: t("状态", "Status"), sort: (s) => (s.enabled ? 0 : 1),
      render: (s) => s.status && s.status !== "active" && s.status !== "disabled"
        ? <span className="text-warn-500">{s.status === "provisioning" ? t("创建中…", "Provisioning…") : s.status}</span>
        : <BtState on={s.enabled} onText={t("运行中", "Running")} offText={t("已停止", "Stopped")} title={s.enabled ? t("点击停止站点", "Click to stop") : t("点击启动站点", "Click to start")}
            onClick={() => act(() => api.put(`/sites/${s.id}/toggle`, { enabled: !s.enabled }), s.enabled ? t(`${s.domain} 已停止`, `${s.domain} stopped`) : t(`${s.domain} 已启动`, `${s.domain} started`))} />,
    },
    {
      key: "backup", title: t("备份", "Backups"),
      render: (s) => {
        const n = backupCount[s.id];
        return <Link className={`bt-link${n === 0 ? " bt-link-warn" : ""}`} to={`/sites/${s.id}/backups`} style={n === 0 ? { color: "#b45309" } : undefined}>{n === undefined || n < 0 ? t("查看", "View") : n === 0 ? t("无备份", "None") : t(`有备份(${n})`, `${n} backups`)}</Link>;
      },
    },
    { key: "root", title: t("根目录", "Root"), render: (s) => <Link className="bt-link font-mono" to={`/sites/${s.id}/files`}>{rootOf(s)}</Link> },
    { key: "runtime", title: t("类型", "Type"), sort: (s) => s.runtime, render: (s) => (s.runtime === "php" && s.php_version ? `PHP ${s.php_version}` : runtimeName(t, s.runtime)) },
    { key: "ssl", title: "SSL", render: (s) => (s.ssl_enabled ? <span className="text-rust-400">{t("已部署", "On")}</span> : <button type="button" className="bt-link" style={{ color: "#b45309" }} onClick={() => setEditing(s.id)}>{t("未部署", "Off")}</button>) },
    ...(all ? [{ key: "owner", title: t("所属账号", "Owner"), render: (s: Site) => s.owner_email || "-" }] : []),
    { key: "created", title: t("添加时间", "Added"), sort: (s) => s.created_at, render: (s) => day(s.created_at) },
    {
      key: "ops", title: t("操作", "Actions"), align: "right",
      render: (s) => <BtActions actions={[
        { label: t("文件", "Files"), to: `/sites/${s.id}/files` },
        { label: t("增强", "Tools"), to: `/plus/sites/${s.id}`, title: t("伪静态、访问限制、防盗链", "Rewrite, access, hotlink") },
        { label: t("设置", "Settings"), onClick: () => setEditing(s.id) },
        { label: t("删除", "Delete"), danger: true, onClick: () => setRemoving([s]) },
      ]} />,
    },
  ];

  return (
    <BtPage>
      <BtTabs tabs={tabs} active={tab} onChange={setTab} />
      <BtCard>
        {error && <div className="mb-3"><BtNotice kind="error" onClose={() => setError("")}>{error}</BtNotice></div>}
        {ok && <div className="mb-3"><BtNotice kind="ok" onClose={() => setOk("")}>{ok}</BtNotice></div>}
        <BtToolbar>
          <BtBtn kind="primary" onClick={() => setAdding(true)}>{t("添加站点", "Add site")}</BtBtn>
          <Link className="bt-btn bt-btn-default" to="/plus/php">{t("PHP 版本管理", "PHP versions")}</Link>
          <Link className="bt-btn bt-btn-default" to="/plus/bt-import">{t("从宝塔导入", "Import from BaoTa")}</Link>
          <Link className="bt-btn bt-btn-default" to="/sites?view=orig" title={t("原版的站点列表：转移站点归属等", "The original list: ownership transfer and more")}>{t("高级", "Advanced")}</Link>
          <span className="flex-1" />
          {isAdmin && (
            <label className="inline-flex items-center gap-2 text-dark-300">
              <input type="checkbox" checked={all} onChange={(e) => setAll(e.target.checked)} style={{ accentColor: "#17863a" }} />
              {t("所有账号的站点", "All accounts")}
            </label>
          )}
          <BtSearch value={search} onChange={setSearch} placeholder={t("请输入域名", "Search domains")} />
          <BtBtn onClick={() => { setLoading(true); load(); }} title={t("刷新", "Refresh")}>{t("刷新", "Refresh")}</BtBtn>
        </BtToolbar>
        <BtTable
          rows={rows}
          columns={columns}
          rowKey={(s) => s.id}
          loading={loading}
          empty={q ? t("没有匹配的站点", "No matching sites") : t("还没有站点，点「添加站点」创建第一个", "No sites yet")}
          batch={[
            { key: "start", label: t("启动站点", "Start"), run: (list) => act(() => each(list.filter((s) => !s.enabled), (s) => api.put(`/sites/${s.id}/toggle`, { enabled: true }), "启动"), t("已启动所选站点", "Started")) },
            { key: "stop", label: t("停止站点", "Stop"), run: (list) => act(() => each(list.filter((s) => s.enabled), (s) => api.put(`/sites/${s.id}/toggle`, { enabled: false }), "停止"), t("已停止所选站点", "Stopped")) },
            { key: "backup", label: t("备份站点", "Back up"), run: (list) => act(() => each(list, (s) => api.post(`/sites/${s.id}/backups`), "备份"), t("已开始备份所选站点", "Backups started")) },
            { key: "delete", label: t("删除站点", "Delete"), run: (list) => setRemoving(list) },
          ]}
        />
      </BtCard>

      {adding && <AddSite onClose={() => setAdding(false)} onDone={load} />}
      {editingSite && <SiteSettings site={editingSite} onClose={() => setEditing(null)} onChanged={load} />}
      {removing && (
        <BtConfirm
          title={t("删除站点", "Delete site")}
          danger
          busy={busy}
          okText={t("删除", "Delete")}
          onCancel={() => setRemoving(null)}
          onOk={async () => {
            const list = removing;
            await act(() => each(list, (s) => api.delete(`/sites/${s.id}`), "删除"), t(`已删除 ${list.length} 个站点`, `Deleted ${list.length} site(s)`));
            setRemoving(null);
          }}
        >
          <p>{t(`确定删除下面 ${removing.length} 个站点吗？站点文件、配置和它名下的数据库都会一起删除；删除前面板会先自动备份一次。`, `Delete ${removing.length} site(s)? Files, configuration and the site's databases are removed; the panel takes a backup first.`)}</p>
          <ul className="mt-2 font-mono text-dark-200">{removing.map((s) => <li key={s.id}>{s.domain}</li>)}</ul>
        </BtConfirm>
      )}
    </BtPage>
  );
}
