// 宝塔式的「网站」页：分类页签、工具栏、带勾选的表格、行内文字操作、批量操作，
// 「设置」是一个左侧页签的弹窗。数据和操作全部走原版的 /api/sites 等接口。
import { useCallback, useEffect, useMemo, useState, type FormEvent } from "react";
import { Link } from "react-router-dom";
import { api, ApiError } from "../../../api";
import { deleteSite, listAll } from "../../requests";
import ProvisionLog from "../../../components/ProvisionLog";
import { useAuth } from "../../../context/AuthContext";
import {
  BtActions, BtBtn, BtCard, BtConfirm, BtDialog, BtNotice, BtPage, BtRow, BtSearch, BtState, BtTable, BtTabs, BtToolbar,
  errText, useT, type BtColumn,
} from "../kit";
import { SiteSettings, day, rootOf, runtimeName, type Backup, type PhpVersion, type Site } from "./BtSiteSettings";

const RUNTIMES = ["php", "static", "node", "python", "proxy"] as const;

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
      <BtDialog live title={t(`正在创建站点 ${created.domain}`, `Creating ${created.domain}`)} onClose={onClose} footer={<BtBtn kind="primary" onClick={onClose}>{t("完成", "Done")}</BtBtn>}>
        {dbNote && <div className="mb-4"><BtNotice kind="info">{dbNote}</BtNotice></div>}
        <ProvisionLog siteId={created.id} onComplete={onDone} />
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
  const [unsaved, setUnsaved] = useState<{ site: Site; why: string }[]>([]);
  const [stopping, setStopping] = useState<Site[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [backupCount, setBackupCount] = useState<Record<string, number>>({});

  const load = useCallback(async () => {
    try {
      const list = await listAll<Site>(all && isAdmin ? "/admin/sites" : "/sites");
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
    let bad = "";
    try {
      await fn();
    } catch (err) {
      bad = errText(err);
    }
    // 失败也要刷新：一批里可能已经做成了几个
    await load();
    if (bad) setError(bad);
    else setOk(done);
    setBusy(false);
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
            onClick={() => { if (s.enabled) setStopping([s]); else void act(() => api.put(`/sites/${s.id}/toggle`, { enabled: true }), t(`${s.domain} 已启动`, `${s.domain} started`)); }} />,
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
            { key: "stop", label: t("停止站点", "Stop"), run: (list) => { const on = list.filter((s) => s.enabled); if (on.length) setStopping(on); } },
            { key: "backup", label: t("备份站点", "Back up"), run: (list) => act(() => each(list, (s) => api.post(`/sites/${s.id}/backups`), "备份"), t("已开始备份所选站点", "Backups started")) },
            { key: "delete", label: t("删除站点", "Delete"), run: (list) => setRemoving(list) },
          ]}
        />
      </BtCard>

      {adding && <AddSite onClose={() => setAdding(false)} onDone={load} />}
      {editingSite && <SiteSettings site={editingSite} onClose={() => setEditing(null)} onChanged={load} />}
      {stopping && (
        <BtConfirm title={t("停止站点", "Stop site")} danger busy={busy} okText={t("停止", "Stop")} onCancel={() => setStopping(null)}
          onOk={async () => {
            const list = stopping;
            await act(() => each(list, (s) => api.put(`/sites/${s.id}/toggle`, { enabled: false }), "停止"), t(`已停止 ${list.length} 个站点`, `Stopped ${list.length} site(s)`));
            setStopping(null);
          }}
        >
          <p>{t("停止后下面的站点立即不能访问，文件和数据库不受影响，随时可以再启动。确定停止吗？", "These sites go offline at once. Files and databases are kept and you can start them again.")}</p>
          <ul className="mt-2 font-mono text-dark-200">{stopping.map((s) => <li key={s.id}>{s.domain}</li>)}</ul>
        </BtConfirm>
      )}
      {removing && (
        <BtConfirm
          title={t("删除站点", "Delete site")}
          danger
          busy={busy}
          okText={t("删除", "Delete")}
          onCancel={() => setRemoving(null)}
          onOk={async () => {
            const list = removing;
            const kept: { site: Site; why: string }[] = [];
            await act(() => each(list, async (s) => {
              try {
                await deleteSite(s.id);
              } catch (err) {
                if (err instanceof ApiError && err.code === "backup_failed") kept.push({ site: s, why: errText(err) });
                throw err;
              }
            }, "删除"), t(`已删除 ${list.length} 个站点，删除前的备份在服务器的 /var/backups/dockpanel/域名/ 目录里`, `Deleted ${list.length} site(s); the backups are in /var/backups/dockpanel/<domain>/ on the server`));
            setRemoving(null);
            setUnsaved(kept);
          }}
        >
          <p>{t(`确定删除下面 ${removing.length} 个站点吗？站点文件、配置和它名下的数据库都会一起删除；删除前面板会先备份一次，备份没成功的站点不会删除。`, `Delete ${removing.length} site(s)? Files, configuration and the site's databases are removed. A backup is taken first; a site whose backup fails is kept.`)}</p>
          <ul className="mt-2 font-mono text-dark-200">{removing.map((s) => <li key={s.id}>{s.domain}</li>)}</ul>
        </BtConfirm>
      )}
      {unsaved.length > 0 && (
        <BtConfirm title={t("备份没有成功，站点没有删除", "Backup failed, site kept")} danger busy={busy} okText={t("不备份，直接删除", "Delete without a backup")} onCancel={() => setUnsaved([])}
          onOk={async () => {
            const list = unsaved.map((u) => u.site);
            await act(() => each(list, (s) => deleteSite(s.id, true), "删除"), t(`已删除 ${list.length} 个站点（没有备份）`, `Deleted ${list.length} site(s) without a backup`));
            setUnsaved([]);
          }}>
          <p>{t("下面的站点删除前备份失败，所以还保留着。直接删除后，它们的文件和数据库无法找回。", "These sites were kept because their backup failed. Deleting them now cannot be undone.")}</p>
          <ul className="mt-2 text-dark-200">{unsaved.map((u) => <li key={u.site.id}><span className="font-mono">{u.site.domain}</span>：{u.why}</li>)}</ul>
        </BtConfirm>
      )}
    </BtPage>
  );
}
