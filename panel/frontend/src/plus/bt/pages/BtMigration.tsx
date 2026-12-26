// 宝塔式的「迁移」页：迁移记录表格，新建、选择内容、查看结果都用弹窗。
// 数据走原版的 /api/migration；分析和导入都在服务器上进行，页面靠轮询记录得知结果。
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { Link, Navigate } from "react-router-dom";
import { api } from "../../../api";
import { useAuth } from "../../../context/AuthContext";
import { useServer } from "../../../context/ServerContext";
import {
  BtActions, BtBtn, BtCard, BtConfirm, BtDialog, BtNotice, BtPage, BtRow, BtSearch, BtTable, BtTabs, BtToolbar,
  errText, localTime, useT, type BtColumn,
} from "../kit";

interface InvSite { domain: string; doc_root: string; size_bytes: number; runtime: string; file_count: number }
interface InvDb { name: string; file: string; size_bytes: number; engine: string }
interface Inventory { sites: InvSite[]; databases: InvDb[]; mail_accounts: { email: string; domain: string }[]; warnings: string[] }
interface Result {
  error?: string;
  sites_imported?: { domain: string; site_id: string; needs_config?: string | null }[];
  sites_skipped?: string[];
  databases_imported?: { name: string; port: number }[];
  databases_failed?: string[];
  errors?: string[];
}
interface Rec { id: string; server_id: string | null; source: string; status: string; backup_path: string; inventory: Inventory | null; result: Result | null; created_at: string; updated_at: string }
interface Step { step: string; label: string; status: string; message?: string | null }

const rowKey = (r: Rec) => r.id;
const live = (r: Rec) => r.status === "analyzing" || r.status === "importing";
const SOURCES: Record<string, string> = { cpanel: "cPanel", plesk: "Plesk", hestiacp: "HestiaCP" };
const size = (n: number) => (n >= 1073741824 ? `${(n / 1073741824).toFixed(1)} GB` : n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.max(0, n / 1024).toFixed(0)} KB`);
/** 真正的错误。「要手动配置」的网站后端也会往 errors 里写一条，那不算失败，单独提示。 */
function realErrors(r: Rec): string[] {
  const setup = new Set((r.result?.sites_imported || []).filter((s) => s.needs_config).map((s) => `${s.domain}: ${s.needs_config}`));
  return (r.result?.errors || []).filter((e) => !setup.has(e));
}
const hasProblems = (r: Rec) => realErrors(r).length > 0 || !!r.result?.databases_failed?.length;

function Steps({ now }: { now: 1 | 2 | 3 }) {
  const t = useT();
  return (
    <ol className="flex flex-wrap items-center gap-2 mb-4 text-sm">
      {[t("分析备份", "Analyze"), t("选择内容", "Choose"), t("导入", "Import")].map((name, i) => (
        <li key={name} className={`flex items-center gap-2 ${i + 1 === now ? "text-rust-400 font-semibold" : "text-dark-300"}`} aria-current={i + 1 === now ? "step" : undefined}>
          {i > 0 && <span className="text-dark-300">›</span>}<span>{i + 1}. {name}</span>
        </li>
      ))}
    </ol>
  );
}

/** 已用时间，每秒走一次；按记录的创建时间算，刷新页面也不会归零 */
function Elapsed({ since }: { since: string }) {
  const t = useT();
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, []);
  const s = Math.max(0, Math.floor((now - new Date(since).getTime()) / 1000));
  return <>{t(`已用 ${Math.floor(s / 60)} 分 ${s % 60} 秒`, `${Math.floor(s / 60)}m ${s % 60}s`)}</>;
}

export default function BtMigration() {
  const t = useT();
  const { user } = useAuth();
  const isAdmin = user?.role === "admin";
  const { servers, activeServer } = useServer();
  const [rows, setRows] = useState<Rec[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [error, setError] = useState("");
  const [ok, setOk] = useState("");
  const [busy, setBusy] = useState("");
  const [search, setSearch] = useState("");
  const [form, setForm] = useState<{ mode: "path" | "url"; path: string; url: string; source: string } | null>(null);
  const [view, setView] = useState<{ kind: "pick" | "result"; id: string } | null>(null);
  const [gone, setGone] = useState<Rec | null>(null);
  const seq = useRef(0);

  const load = useCallback(async (quiet = false) => {
    const mine = ++seq.current;
    try {
      const d = await api.get<Rec[]>("/migration");
      if (mine !== seq.current) return;
      setRows(d);
      setFailed(false);
      if (!quiet) setError("");
    } catch (err) {
      if (mine !== seq.current) return;
      // 轮询偶尔失败不算结果：分析和导入在服务器上照常进行，下一轮再问
      if (quiet) return;
      setRows((old) => old || []);
      setFailed(true);
      setError(errText(err));
    }
  }, []);
  useEffect(() => {
    if (!isAdmin) return;
    void load();
    return () => { seq.current++; };
  }, [isAdmin, load]);
  const waiting = !!rows?.some(live);
  useEffect(() => {
    if (!waiting) return;
    const id = window.setInterval(() => { void load(true); }, 3000);
    return () => window.clearInterval(id);
  }, [waiting, load]);

  if (!user) return null;
  if (!isAdmin) return <Navigate to="/" replace />;

  const nodeName = (id: string | null) => servers.find((s) => s.id === id)?.name || (id ? t("已移除的节点", "Removed node") : "-");
  const current = view && rows?.find((r) => r.id === view.id);

  const analyze = async () => {
    if (!form) return;
    setBusy("analyze");
    setError("");
    try {
      const rec = await api.post<Rec>("/migration/analyze", { ...(form.mode === "path" ? { path: form.path.trim() } : { url: form.url.trim() }), source: form.source });
      setForm(null);
      setOk(t("已开始分析，完成后点「选择内容」继续。可以离开这个页面，分析不会停。", "Analysis started. Use “Choose content” when it is done; it keeps running if you leave."));
      setRows((old) => [rec, ...(old || []).filter((r) => r.id !== rec.id)]);
      void load(true);
    } catch (err) {
      setError(errText(err));
    } finally {
      setBusy("");
    }
  };
  const remove = async (r: Rec) => {
    setBusy("remove");
    setError("");
    setOk("");
    try {
      await api.delete(`/migration/${r.id}`);
      setOk(t("迁移记录已删除", "Record deleted"));
      await load(true);
    } catch (err) {
      setError(errText(err));
    } finally {
      setBusy("");
      setGone(null);
    }
  };

  const status = (r: Rec) => {
    if (r.status === "analyzing") return <span className="text-warn-500">{t("分析中", "Analyzing")}，<Elapsed since={r.created_at} /></span>;
    if (r.status === "importing") return <span className="text-warn-500">{t("导入中", "Importing")}</span>;
    if (r.status === "analyzed") return <span className="text-rust-400">{t("分析完成，待导入", "Ready to import")}</span>;
    if (r.status === "failed") return <span className="text-danger-500" title={r.result?.error}>{t("失败", "Failed")}</span>;
    // 后端导入完一律记为 done，哪怕有几项没成功，要看结果里的错误
    if (r.status === "done") return hasProblems(r) ? <span className="text-danger-500">{t("已结束，有错误", "Finished with errors")}</span> : <span className="text-rust-400">{t("已导入", "Imported")}{r.result?.sites_imported?.some((s) => s.needs_config) && t("，有网站待配置", ", setup needed")}</span>;
    return r.status;
  };
  const columns: BtColumn<Rec>[] = [
    { key: "path", title: t("备份文件", "Backup"), sort: (r) => r.backup_path, render: (r) => <span className="font-mono inline-block max-w-[340px] truncate align-middle" title={r.backup_path}>{r.backup_path}</span> },
    { key: "source", title: t("来源面板", "Source"), sort: (r) => r.source, render: (r) => SOURCES[r.source] || r.source },
    { key: "node", title: t("节点", "Node"), render: (r) => nodeName(r.server_id) },
    { key: "status", title: t("状态", "Status"), sort: (r) => r.status, render: status },
    { key: "time", title: t("创建时间", "Created"), sort: (r) => r.created_at, render: (r) => localTime(r.created_at) },
    {
      key: "ops", title: t("操作", "Actions"), align: "right",
      render: (r) => <BtActions actions={[
        ...(r.status === "analyzed" ? [{ label: t("选择内容", "Choose content"), onClick: () => { setError(""); setView({ kind: "pick", id: r.id }); } }] : []),
        ...(r.status === "importing" ? [{ label: t("查看进度", "Progress"), onClick: () => setView({ kind: "result", id: r.id }) }] : []),
        ...(r.status === "done" || r.status === "failed" ? [{ label: t("查看结果", "Result"), onClick: () => setView({ kind: "result", id: r.id }) }] : []),
        // 分析、导入中途删掉记录会把正在用的临时文件一起清掉
        { label: t("删除", "Delete"), danger: true, disabled: live(r) || !!busy, title: live(r) ? t("等它结束后才能删除", "Wait until it finishes") : undefined, onClick: () => setGone(r) },
      ]} />,
    },
  ];
  const q = search.trim().toLowerCase();
  const list = (rows || []).filter((r) => !q || r.backup_path.toLowerCase().includes(q));
  const bad = !form ? false : form.mode === "path" ? !form.path.trim() : !/^https?:\/\/.+/i.test(form.url.trim());
  const notices = (
    <>
      {error && <div className="mb-3"><BtNotice kind="error" onClose={() => setError("")}>{error}</BtNotice></div>}
      {ok && !form && <div className="mb-3"><BtNotice kind="ok" onClose={() => setOk("")}>{ok}</BtNotice></div>}
    </>
  );
  return (
    <BtPage>
      <BtTabs active="list" onChange={() => {}} tabs={[{ key: "list", label: t("迁移记录", "Migrations") }]}
        right={<><Link className="bt-link" to="/plus/bt-import">{t("从宝塔导入", "Import from BT")}</Link><Link className="bt-link" to="/migration?view=orig">{t("原版页面", "Original page")}</Link></>} />
      <BtCard>
        {!form && notices}
        <BtToolbar>
          <BtBtn kind="primary" onClick={() => { setError(""); setOk(""); setForm({ mode: "path", path: "", url: "", source: "cpanel" }); }}>{t("新建迁移", "New migration")}</BtBtn>
          <span className="flex-1" />
          <BtSearch value={search} onChange={setSearch} placeholder={t("请输入备份文件名", "Search backups")} />
          <BtBtn onClick={() => { void load(); }}>{t("刷新", "Refresh")}</BtBtn>
        </BtToolbar>
        <BtTable rows={list} columns={columns} rowKey={rowKey} loading={rows === null} empty={failed ? t("加载失败，请刷新重试", "Could not load; refresh to retry") : t("没有迁移记录", "No migrations")} />
        <ul className="bt-tips mt-3">
          <li>{t("从 cPanel、Plesk、HestiaCP 的整站备份里导入网站文件和数据库。步骤：分析备份 → 选择内容 → 导入。", "Imports sites and databases from a full cPanel, Plesk or HestiaCP backup: analyze, choose, import.")}</li>
          <li>{t("邮箱账号只列出来供参考，不会迁移；数据库用户也不会迁移，要自己新建。", "Mail accounts are listed only, not migrated; database users are not migrated either.")}</li>
          <li>{t("分析完请尽快导入：解压出来的文件是临时的，服务器或节点程序重启后就没有了，那时要重新分析。", "Import soon after analyzing: extracted files are temporary and lost when the server or its agent restarts.")}</li>
          <li>{t("只显示你自己最近的 50 条记录。", "Shows your latest 50 records only.")}</li>
        </ul>
      </BtCard>

      {form && (
        <BtDialog title={t("新建迁移", "New migration")} width={620} onClose={() => setForm(null)}
          footer={<><BtBtn onClick={() => setForm(null)}>{t("取消", "Cancel")}</BtBtn><BtBtn kind="primary" disabled={bad || busy === "analyze"} onClick={() => { void analyze(); }}>{busy === "analyze" ? t("提交中…", "Starting…") : t("开始分析", "Analyze")}</BtBtn></>}>
          <Steps now={1} />
          {notices}
          <BtRow label={t("来源面板", "Source panel")} required>
            <select className="bt-select" value={form.source} onChange={(e) => setForm({ ...form, source: e.target.value })} aria-label={t("来源面板", "Source panel")}>
              {Object.entries(SOURCES).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
            </select>
          </BtRow>
          <BtRow label={t("备份在哪", "Backup is")} required>
            <select className="bt-select" value={form.mode} onChange={(e) => setForm({ ...form, mode: e.target.value === "url" ? "url" : "path" })} aria-label={t("备份在哪", "Backup is")}>
              <option value="path">{t("已在服务器上", "On the server")}</option>
              <option value="url">{t("从网址下载", "At a URL")}</option>
            </select>
          </BtRow>
          {form.mode === "path" ? (
            <BtRow label={t("文件路径", "File path")} required hint={t(`在节点「${activeServer?.name || t("本机", "local")}」上，必须放在 /var/backups/ 目录里。`, `On node ${activeServer?.name || "local"}; it must be under /var/backups/.`)}><input className="bt-input font-mono" autoFocus value={form.path} onChange={(e) => setForm({ ...form, path: e.target.value })} placeholder="/var/backups/backup-example.tar.gz" /></BtRow>
          ) : (
            <BtRow label={t("下载地址", "URL")} required hint={t("服务器自己去下载，只支持 http 和 https，不能是内网地址。下载的文件留在 /var/backups/dockpanel/migration-fetch/。", "The server downloads it. http(s) only, no internal addresses. The file stays in /var/backups/dockpanel/migration-fetch/.")}><input className="bt-input font-mono" autoFocus value={form.url} onChange={(e) => setForm({ ...form, url: e.target.value })} placeholder="https://example.com/backup.tar.gz" /></BtRow>
          )}
          <ul className="bt-tips"><li>{t("分析只解压和读取备份，不改动现有网站。备份大的话要几分钟。", "Analysis only unpacks and reads the backup; existing sites are untouched. Large backups take minutes.")}</li></ul>
        </BtDialog>
      )}
      {view?.kind === "pick" && current?.status === "analyzed" && current.inventory && (
        <Pick rec={current} inv={current.inventory} nodeName={nodeName(current.server_id)} sameNode={!!activeServer && activeServer.id === current.server_id} onClose={() => setView(null)}
          onStarted={() => { setRows((old) => (old || []).map((r) => (r.id === current.id ? { ...r, status: "importing" } : r))); setView({ kind: "result", id: current.id }); void load(true); }} />
      )}
      {view?.kind === "result" && current && <Progress key={current.id} rec={current} nodeName={nodeName(current.server_id)} onClose={() => setView(null)} />}
      {gone && (
        <BtConfirm title={t("删除迁移记录", "Delete record")} danger busy={busy === "remove"} okText={t("删除", "Delete")} onCancel={() => setGone(null)} onOk={() => { void remove(gone); }}>
          <p>{t("确定删除这条记录吗？记录和解压出来的临时文件会一起删除，不能恢复；还没导入的内容要重新分析。", "Delete this record? It and its extracted temporary files are removed for good; anything not imported must be analyzed again.")}</p>
          <p className="mt-2">{t("已经导入的网站和数据库、原来的备份文件都不受影响。节点连不上时，临时文件会留在那台服务器上。", "Imported sites and databases and the original backup are kept. If the node is unreachable, temporary files stay on it.")}</p>
        </BtConfirm>
      )}
    </BtPage>
  );
}

/* ── 选择内容 ─────────────────────────────────────── */

const siteKey = (s: InvSite) => s.domain;
const dbKey = (d: InvDb) => d.name;
const toggled = (set: Set<string>, v: string) => {
  const next = new Set(set);
  if (!next.delete(v)) next.add(v);
  return next;
};
function Tick({ on, label, onChange }: { on: boolean; label: string; onChange: () => void }) {
  return <input type="checkbox" checked={on} onChange={onChange} aria-label={label} style={{ accentColor: "#17863a" }} />;
}

function Pick({ rec, inv, nodeName, sameNode, onClose, onStarted }: { rec: Rec; inv: Inventory; nodeName: string; sameNode: boolean; onClose: () => void; onStarted: () => void }) {
  const t = useT();
  const [sites, setSites] = useState(() => new Set(inv.sites.map(siteKey)));
  const [dbs, setDbs] = useState(() => new Set(inv.databases.map(dbKey)));
  const [owner, setOwner] = useState<Record<string, string>>({});
  const [existing, setExisting] = useState<string[]>([]);
  const [existingError, setExistingError] = useState("");
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  // 数据库也可以归到已有的网站下。网站列表按当前节点查，和记录不是同一个节点时就不提供。
  useEffect(() => {
    if (!sameNode || !inv.databases.length) return;
    let stale = false;
    api.get<{ domain: string }[]>("/sites?limit=200").then((d) => { if (!stale) setExisting(d.map((s) => s.domain)); }).catch((err) => { if (!stale) setExistingError(errText(err)); });
    return () => { stale = true; };
  }, [sameNode, inv.databases.length]);

  const picked = inv.sites.filter((s) => sites.has(s.domain));
  const names = picked.map((s) => s.domain);
  const others = existing.filter((d) => !names.includes(d));
  // 只选了一个网站时数据库自动归它；取消勾选网站后，之前的选择要作废
  const ownerOf = (db: string) => {
    const o = owner[db];
    if (o && (names.includes(o) || others.includes(o))) return o;
    return names.length === 1 ? names[0] : "";
  };
  const pickedDbs = inv.databases.filter((d) => dbs.has(d.name));
  const orphan = pickedDbs.filter((d) => !ownerOf(d.name));
  const nothing = !picked.length && !pickedDbs.length;

  const start = async () => {
    setBusy(true);
    setError("");
    try {
      await api.post(`/migration/${rec.id}/import`, {
        sites: picked.map((s) => ({ domain: s.domain, doc_root: s.doc_root, runtime: s.runtime })),
        databases: pickedDbs.map((d) => ({ name: d.name, file: d.file, engine: d.engine, site_domain: ownerOf(d.name) || undefined })),
      });
      onStarted();
    } catch (err) {
      setError(errText(err));
      setAsking(false);
      setBusy(false);
    }
  };
  const siteCols: BtColumn<InvSite>[] = [
    { key: "pick", title: t("导入", "Import"), width: "60px", render: (s) => <Tick on={sites.has(s.domain)} label={s.domain} onChange={() => setSites(toggled(sites, s.domain))} /> },
    { key: "domain", title: t("网站", "Site"), sort: (s) => s.domain, render: (s) => <span className="font-medium">{s.domain}</span> },
    { key: "runtime", title: t("类型", "Type"), render: (s) => (s.runtime === "static" ? t("静态", "Static") : s.runtime.toUpperCase()) },
    { key: "files", title: t("文件数", "Files"), sort: (s) => s.file_count, render: (s) => s.file_count.toLocaleString() },
    { key: "size", title: t("大小", "Size"), sort: (s) => s.size_bytes, render: (s) => size(s.size_bytes) },
  ];
  const dbCols: BtColumn<InvDb>[] = [
    { key: "pick", title: t("导入", "Import"), width: "60px", render: (d) => <Tick on={dbs.has(d.name)} label={d.name} onChange={() => setDbs(toggled(dbs, d.name))} /> },
    { key: "name", title: t("数据库", "Database"), sort: (d) => d.name, render: (d) => <span className="font-medium">{d.name}</span> },
    { key: "engine", title: t("类型", "Type"), render: (d) => d.engine },
    { key: "size", title: t("大小", "Size"), sort: (d) => d.size_bytes, render: (d) => size(d.size_bytes) },
    {
      key: "site", title: t("归到网站", "Belongs to"),
      render: (d) => dbs.has(d.name) ? (
        <select className="bt-select" value={ownerOf(d.name)} onChange={(e) => setOwner({ ...owner, [d.name]: e.target.value })} aria-label={t(`${d.name} 归到哪个网站`, `Site for ${d.name}`)}>
          <option value="">{t("请选择", "Choose…")}</option>
          {names.length > 0 && <optgroup label={t("这次导入的网站", "In this import")}>{names.map((n) => <option key={n} value={n}>{n}</option>)}</optgroup>}
          {others.length > 0 && <optgroup label={t("已有的网站", "Existing sites")}>{others.map((n) => <option key={n} value={n}>{n}</option>)}</optgroup>}
        </select>
      ) : "-",
    },
  ];
  return (
    <BtDialog title={t("选择要导入的内容", "Choose what to import")} width={880} onClose={onClose}
      footer={<><span className="mr-auto text-sm text-danger-500">{orphan.length ? t(`还有 ${orphan.length} 个数据库没有选网站`, `${orphan.length} database(s) need a site`) : ""}</span><BtBtn onClick={onClose}>{t("取消", "Cancel")}</BtBtn><BtBtn kind="primary" disabled={nothing || orphan.length > 0} onClick={() => setAsking(true)}>{t("开始导入", "Import")}</BtBtn></>}>
      <Steps now={2} />
      {error && <div className="mb-3"><BtNotice kind="error" onClose={() => setError("")}>{error}</BtNotice></div>}
      {inv.warnings.length > 0 && <div className="mb-3"><BtNotice kind="info">{t("分析时的提醒：", "Notes from the analysis:")}<ul className="list-disc pl-5">{inv.warnings.map((w, i) => <li key={i}>{w}</li>)}</ul></BtNotice></div>}
      <h3 className="bt-section-title mb-2">{t(`网站（已选 ${picked.length} / ${inv.sites.length}）`, `Sites (${picked.length} of ${inv.sites.length})`)}</h3>
      <BtTable rows={inv.sites} columns={siteCols} rowKey={siteKey} empty={t("备份里没有网站", "No sites in this backup")} />
      <h3 className="bt-section-title mt-5 mb-2">{t(`数据库（已选 ${pickedDbs.length} / ${inv.databases.length}）`, `Databases (${pickedDbs.length} of ${inv.databases.length})`)}</h3>
      {existingError && <div className="mb-3"><BtNotice kind="error">{t(`已有网站的列表加载失败，只能归到这次导入的网站：${existingError}`, `Could not list existing sites: ${existingError}`)}</BtNotice></div>}
      <BtTable rows={inv.databases} columns={dbCols} rowKey={dbKey} empty={t("备份里没有数据库", "No databases in this backup")} />
      {inv.mail_accounts.length > 0 && (
        <>
          <h3 className="bt-section-title mt-5 mb-2">{t(`邮箱账号（${inv.mail_accounts.length} 个，不会迁移）`, `Mail accounts (${inv.mail_accounts.length}, not migrated)`)}</h3>
          <p className="text-sm text-dark-300 break-words max-h-24 overflow-y-auto">{inv.mail_accounts.map((m) => m.email).join("、")}</p>
        </>
      )}
      <ul className="bt-tips mt-3">
        <li>{t("每个数据库必须归到一个网站下。备份里没写是哪个网站的，选了多个网站时要自己指定。", "Every database must belong to a site; the backup does not say which, so choose when importing several sites.")}</li>
        {!sameNode && inv.databases.length > 0 && <li>{t(`想归到已有的网站，请先把右上角的节点切换到「${nodeName}」。`, `To use an existing site, switch to node ${nodeName} first.`)}</li>}
      </ul>
      {asking && (
        <BtConfirm title={t("开始导入", "Start import")} busy={busy} okText={t("开始导入", "Import")} onCancel={() => setAsking(false)} onOk={() => { void start(); }}>
          <p>{t(`将在节点「${nodeName}」上新建 ${picked.length} 个网站和 ${pickedDbs.length} 个数据库，并导入文件和数据。同名网站已存在时会跳过，不会覆盖。`, `Creates ${picked.length} site(s) and ${pickedDbs.length} database(s) on ${nodeName} and imports their data. Sites that already exist are skipped, not overwritten.`)}</p>
          <p className="mt-2">{t("开始后不能中途取消，也没有一键撤销，不要的内容只能到网站、数据库页面手动删除。一次分析只能导入一次，漏选的要重新分析。", "It cannot be cancelled or undone in one step; delete unwanted items by hand. Each analysis can be imported only once.")}</p>
        </BtConfirm>
      )}
    </BtDialog>
  );
}

/* ── 进度和结果 ───────────────────────────────────── */

function Progress({ rec, nodeName, onClose }: { rec: Rec; nodeName: string; onClose: () => void }) {
  const t = useT();
  const [steps, setSteps] = useState<Step[]>([]);
  const [lost, setLost] = useState(false);
  const importing = rec.status === "importing";

  // 日志断开不代表导入结束，结果以记录的状态为准（外层每 3 秒查一次）。
  // 重连后后端会从头重放，按步骤名覆盖，不会重复。
  useEffect(() => {
    if (!importing) return;
    const es = new EventSource(`/api/migration/${rec.id}/progress`);
    es.onopen = () => setLost(false);
    es.onmessage = (event) => {
      let s: Step;
      try { s = JSON.parse(event.data); } catch { return; }
      if (s.step === "complete") { es.close(); return; }
      setSteps((old) => (old.some((x) => x.step === s.step) ? old.map((x) => (x.step === s.step ? s : x)) : [...old, s]));
    };
    es.onerror = () => setLost(true);
    return () => es.close();
  }, [importing, rec.id]);

  const label = (s: Step) => {
    const name = s.step.replace(/^(site|db)_/, "");
    return s.step.startsWith("site_") ? t(`网站 ${name}`, `Site ${name}`) : s.step.startsWith("db_") ? t(`数据库 ${name}`, `Database ${name}`) : s.label;
  };
  const state = (s: Step): ReactNode => {
    if (s.status === "error") return <span className="text-danger-500">{t("失败", "Failed")}</span>;
    if (s.status !== "done") return <span className="text-warn-500">{t("进行中", "Working")}</span>;
    if (s.message?.startsWith("Skipped")) return <span className="text-warn-500">{t("已跳过", "Skipped")}</span>;
    if (s.message?.includes("needs configuration")) return <span className="text-warn-500">{t("已导入，还要配置", "Imported, needs setup")}</span>;
    return <span className="text-rust-400">{t("完成", "Done")}</span>;
  };
  const r = rec.result || {};
  const errors = realErrors(rec);
  const needs = (r.sites_imported || []).filter((s) => s.needs_config);
  return (
    <BtDialog title={importing ? t("导入进度", "Import progress") : t("迁移结果", "Migration result")} width={760} onClose={onClose}
      footer={<><Link className="bt-btn bt-btn-default" to="/sites">{t("查看网站", "Sites")}</Link><Link className="bt-btn bt-btn-default" to="/databases">{t("查看数据库", "Databases")}</Link><BtBtn kind="primary" onClick={onClose}>{t("关闭", "Close")}</BtBtn></>}>
      {importing && <Steps now={3} />}
      {importing && (
        <div className="mb-3"><BtNotice kind="info">{t(`正在节点「${nodeName}」上导入，关掉窗口不会停。`, `Importing on ${nodeName}; closing this window does not stop it.`)}{lost && t("和进度日志的连接断了，导入结束后这里会显示结果。", " The progress log disconnected; the result appears here when it ends.")}</BtNotice></div>
      )}
      {!importing && (rec.status === "failed"
        ? <BtNotice kind="error">{r.error || t("分析失败，没有给出原因", "It failed without a reason")}</BtNotice>
        : (
          <>
            <div className="mb-4"><BtNotice kind={hasProblems(rec) ? "error" : "ok"}>{hasProblems(rec) ? t("导入已结束，有些内容没有成功，见下面的错误。", "Finished, but some items failed; see below.") : t("导入完成。", "Import finished.")}</BtNotice></div>
            <dl className="bt-kv mb-4">
              <div><dt>{t("导入的网站", "Sites imported")}</dt><dd className="break-words">{(r.sites_imported || []).map((s) => s.domain).join("、") || t("没有", "None")}</dd></div>
              <div><dt>{t("跳过的网站", "Sites skipped")}</dt><dd className="break-words">{(r.sites_skipped || []).join("、") || t("没有", "None")}</dd></div>
              <div><dt>{t("导入的数据库", "Databases imported")}</dt><dd className="break-words">{(r.databases_imported || []).map((d) => t(`${d.name}（端口 ${d.port}）`, `${d.name} (port ${d.port})`)).join("、") || t("没有", "None")}</dd></div>
              <div><dt>{t("失败的数据库", "Databases failed")}</dt><dd className="break-words">{(r.databases_failed || []).join("、") || t("没有", "None")}</dd></div>
            </dl>
            {needs.length > 0 && <div className="mb-4"><BtNotice kind="info">{t("这些网站的文件已导入，还要到网站设置里配置才能访问：", "Imported, but these sites need setup before they work:")}<ul className="list-disc pl-5">{needs.map((s) => <li key={s.domain}><Link className="bt-link" to={`/sites/${s.site_id}`}>{s.domain}</Link>：{s.needs_config}</li>)}</ul></BtNotice></div>}
            {errors.length > 0 && <><h3 className="bt-section-title mb-2">{t("错误", "Errors")}</h3><pre className="bt-pre mb-4" style={{ maxHeight: 240 }}>{errors.join("\n")}</pre></>}
            <ul className="bt-tips mb-3"><li>{t("数据库的新密码由面板生成，到数据库页面查看，并改到网站的配置文件里。确认网站正常后再改域名解析。", "Databases get new passwords; see the Databases page and update your site configs. Change DNS only after checking the sites.")}</li></ul>
          </>
        ))}
      {steps.length > 0 && (
        <>
          <h3 className="bt-section-title mb-2">{t("过程", "Steps")}</h3>
          <ul className="text-sm">{steps.map((s) => <li key={s.step} className="flex gap-3 py-1"><span className="font-medium">{label(s)}</span>{state(s)}{s.message && s.message !== "Imported" && <span className="text-dark-300 break-words min-w-0">{s.message}</span>}</li>)}</ul>
        </>
      )}
      {importing && !steps.length && !lost && <div className="bt-empty">{t("正在准备…", "Preparing…")}</div>}
    </BtDialog>
  );
}
