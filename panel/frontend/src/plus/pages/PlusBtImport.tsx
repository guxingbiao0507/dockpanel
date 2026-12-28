import { useState } from "react";
import { api } from "../../api";
import { longJob } from "../requests";
import ConfirmDialog from "../../components/ConfirmDialog";
import { useServer } from "../../context/ServerContext";
import { Badge, Btn, Card, Field, Notice, Page, Toggle, errText, monoCls, useLoad } from "../ui";

interface Plan { domain: string; aliases: string[]; runtime: string; php_version: string | null; legacy_php: string; proxy_port: number | null; proxies: unknown[]; rewrite: boolean; ssl: boolean; files: boolean; notes: string[]; blockers: string[]; exists: boolean }
interface BtSite { id: number; name: string; project_type: string; php_version: string | null; status: string; _plan: Plan }
interface BtDb { id: number; site_id: number | null; name: string; type: string; size_bytes: number | null; _has: { dump: boolean } }
interface BtCron { id: number; name: string; type: string; cron_expr: string | null; status: string }
interface Info {
  dir: string;
  manifest: { generated_at: string; host: { panel_version: string | null; webserver: string; os: string }; sites: BtSite[]; databases: BtDb[]; crons: BtCron[]; warnings: string[]; export: { with_files: boolean; with_db: boolean; with_secrets: boolean } | null };
  site_rate_limit: { per_hour: number | null; used: number };
}
interface Step { step: string; ok: boolean; detail: string; note?: boolean }
type Result = { ok: boolean; steps: Step[] };
interface Imported { id: string; domain: string; bundle: string; created_at: string; databases: number; mine: boolean; by: string }
interface Kept { domain: string; files: number; bytes: number; saved_at: number; dir: string }
interface Bundle { name: string; dir: string; bytes: number; files: number; modified: number; valid: boolean; sites: number; databases: number; has_secrets: boolean }

const RUNTIME: Record<string, string> = { php: "PHP", static: "静态", proxy: "反向代理" };
const size = (n: number | null) => (n == null ? "—" : n > 1 << 30 ? (n / (1 << 30)).toFixed(2) + " GB" : n > 1 << 20 ? (n / (1 << 20)).toFixed(1) + " MB" : (n / 1024).toFixed(0) + " KB");
const CRON_OK = ["toShell", "toUrl"];

export default function PlusBtImport() {
  const [dir, setDir] = useState("/var/backups/dockpanel/bt-import/bt-bundle");
  const [info, setInfo] = useState<Info | null>(null);
  const { activeServerId } = useServer();
  const bundles = useLoad(() => api.get<{ inbox: string; bundles: Bundle[] }>("/plus/bt/bundles"), [activeServerId]);
  const [dropping, setDropping] = useState<Bundle | null>(null);
  const [msg, setMsg] = useState("");
  const drop = async (b: Bundle) => {
    setDropping(null); setError(""); setMsg("");
    try {
      const r = await api.post<{ freed: number }>("/plus/bt/bundles/remove", { name: b.name });
      setMsg(`已删除迁移包 ${b.name}，释放 ${size(r.freed)}。`);
      if (info?.dir === b.dir) setInfo(null);
      bundles.reload();
    } catch (e) { setError(errText(e)); }
  };
  const [error, setError] = useState("");
  const [busy, setBusy] = useState("");
  const [pick, setPick] = useState<Record<string, boolean>>({});
  const [dbPick, setDbPick] = useState<Record<string, string>>({}); // database → site name
  const [cronPick, setCronPick] = useState<Record<number, boolean>>({});
  const [withFiles, setWithFiles] = useState(true);
  const [rewriteDb, setRewriteDb] = useState(true);
  const imports = useLoad(() => api.get<{ imports: Imported[] }>("/plus/bt/imports"), [activeServerId]);
  const [undoing, setUndoing] = useState<Imported | null>(null);
  const kept = useLoad(() => api.get<{ kept: Kept[] }>("/plus/bt/kept-configs"), [activeServerId]);
  const [forgetting, setForgetting] = useState<Kept | null>(null);
  const forget = async (k: Kept) => {
    setForgetting(null); setError(""); setMsg(""); setBusy("forget");
    try {
      await api.post("/plus/bt/kept-configs/remove", { domain: k.domain });
      setMsg(`已删除 ${k.domain} 另存的原配置文件。`);
      kept.reload();
    } catch (e) { setError(errText(e)); } finally { setBusy(""); }
  };
  const undo = async (i: Imported) => {
    setUndoing(null); setError(""); setMsg(""); setBusy("undo");
    try {
      const r = await api.post<{ detail: string }>(`/plus/bt/imports/${i.id}/undo`);
      setMsg(r.detail);
      imports.reload(); kept.reload();
      if (info) void inspect(info.dir);
    } catch (e) { setError(errText(e)); } finally { setBusy(""); }
  };
  const [results, setResults] = useState<Record<string, Result>>({});
  const [cronResults, setCronResults] = useState<Record<number, { ok: boolean; detail: string }>>({});

  const inspect = async (from?: string) => {
    const target = (from ?? dir).trim();
    setBusy("inspect"); setError(""); setResults({}); setCronResults({});
    try {
      const r = await api.post<Info>("/plus/bt/inspect", { dir: target });
      setInfo(r);
      setPick(Object.fromEntries(r.manifest.sites.map((s) => [s.name, !s._plan.exists && s._plan.blockers.length === 0])));
      // A database follows the site BaoTa linked it to.
      setDbPick(Object.fromEntries(r.manifest.databases.filter((d) => d._has.dump && d.type === "MySQL" && d.site_id != null)
        .map((d) => [d.name, r.manifest.sites.find((s) => s.id === d.site_id)?.name ?? ""]).filter(([, s]) => s)));
      setCronPick(Object.fromEntries(r.manifest.crons.map((c) => [c.id, CRON_OK.includes(c.type) && !!c.cron_expr])));
    } catch (e) { setInfo(null); setError(errText(e)); } finally { setBusy(""); }
  };

  const run = async () => {
    if (!info) return;
    setError("");
    for (const s of info.manifest.sites.filter((x) => pick[x.name] && !results[x.name]?.ok)) {
      setBusy("site:" + s.name);
      try {
        const databases = Object.entries(dbPick).filter(([, site]) => site === s.name).map(([d]) => d);
        const r = await longJob(api.post<Result>("/plus/bt/import-site", { dir: info.dir, site: s.name, with_files: withFiles, rewrite_db_config: rewriteDb, databases }));
        setResults((old) => ({ ...old, [s.name]: r }));
      } catch (e) { setResults((old) => ({ ...old, [s.name]: { ok: false, steps: [{ step: "导入", ok: false, detail: errText(e) }] } })); }
    }
    for (const c of info.manifest.crons.filter((x) => cronPick[x.id] && !cronResults[x.id]?.ok)) {
      setBusy("cron:" + c.id);
      try {
        const r = await api.post<{ ok: boolean; detail: string }>("/plus/bt/import-cron", { dir: info.dir, id: c.id });
        setCronResults((old) => ({ ...old, [c.id]: r }));
      } catch (e) { setCronResults((old) => ({ ...old, [c.id]: { ok: false, detail: errText(e) } })); }
    }
    setBusy(""); imports.reload(); kept.reload();
  };

  // Pulling straight from a BaoTa panel. The key lives only in this page's
  // memory: it is sent with each request and never saved.
  const [bt, setBt] = useState({ url: "", key: "", insecure: true, with_files: true, with_db: true, make_backups: false });
  const [btSites, setBtSites] = useState<string[] | null>(null);
  const [btPick, setBtPick] = useState<Record<string, boolean>>({});
  const [btInfo, setBtInfo] = useState("");
  const [pullLog, setPullLog] = useState<string[]>([]);
  const conn = { url: bt.url.trim(), key: bt.key.trim(), insecure: bt.insecure };

  const testBt = async () => {
    setBusy("bt-test"); setError(""); setBtSites(null);
    try {
      const r = await api.post<{ panel_version: string | null; os: string | null; sites: string[]; databases: number }>("/plus/bt/api/test", conn);
      setBtSites(r.sites); setBtPick(Object.fromEntries(r.sites.map((n) => [n, true])));
      setBtInfo(`宝塔 ${r.panel_version ?? "?"}${r.os ? " · " + r.os : ""} · ${r.sites.length} 个站点 · ${r.databases} 个数据库`);
    } catch (e) { setError(errText(e)); } finally { setBusy(""); }
  };

  const pullBt = async () => {
    if (!btSites) return;
    const chosen = btSites.filter((n) => btPick[n]);
    setBusy("bt-pull"); setError(""); setPullLog([]); setInfo(null);
    try {
      const { job } = await api.post<{ job: string }>("/plus/bt/api/pull", { ...conn, with_files: bt.with_files, with_db: bt.with_db, make_backups: bt.make_backups, sites: chosen.length === btSites.length ? [] : chosen });
      for (;;) {
        await new Promise((r) => setTimeout(r, 2000));
        const st = await api.get<{ state: string; log: string[]; dir: string }>(`/plus/bt/api/pull/${job}`);
        setPullLog(st.log);
        if (st.state === "running") continue;
        bundles.reload();
        if (st.state === "done") { setDir(st.dir); await inspect(st.dir); }
        else setError("拉取没有完成，原因见下方记录的最后几行。");
        break;
      }
    } catch (e) { setError(errText(e)); } finally { setBusy(""); }
  };

  const m = info?.manifest;
  const chosen = m ? m.sites.filter((s) => pick[s.name]).length : 0;
  const limit = info?.site_rate_limit;
  const overLimit = !!limit?.per_hour && limit.used + chosen > limit.per_hour;

  return (
    <Page title="从宝塔导入" subtitle="把宝塔上的站点、数据库和计划任务重建到当前节点：可以通过宝塔 API 直接拉取，也可以先用导出脚本生成迁移包。">
      {error && <Notice kind="error">{error}</Notice>}
      <Card title="方式一：通过宝塔 API 直接拉取" hint="先在宝塔「面板设置 → API 接口」里开启 API，并把本节点的 IP 加入白名单。配置只读取、不修改；站点文件和数据库取的是宝塔上最新的一份备份，备份之后的改动不在里面。密钥只在本次操作中使用，不会保存。">
        <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
          <Field label="宝塔面板地址" hint="例如 https://1.2.3.4:8888，不需要带安全入口"><input className={monoCls} value={bt.url} onChange={(e) => setBt({ ...bt, url: e.target.value })} placeholder="https://" /></Field>
          <Field label="API 密钥"><input className={monoCls} type="password" autoComplete="off" value={bt.key} onChange={(e) => setBt({ ...bt, key: e.target.value })} /></Field>
        </div>
        <div className="flex flex-wrap items-center gap-x-6 gap-y-2">
          <Toggle checked={bt.insecure} onChange={(v) => setBt({ ...bt, insecure: v })} label="跳过证书校验（宝塔默认是自签名证书）" />
          <Toggle checked={bt.with_files} onChange={(v) => setBt({ ...bt, with_files: v })} label="拉取站点文件" />
          <Toggle checked={bt.with_db} onChange={(v) => setBt({ ...bt, with_db: v })} label="拉取数据库" />
          <Toggle checked={bt.make_backups} onChange={(v) => setBt({ ...bt, make_backups: v })} label="没有一天内的备份时让宝塔新建" />
        </div>
        {bt.make_backups && <Notice kind="info">勾选后，对于一天内没有备份过的站点或数据库，会调用宝塔自己的「备份」功能新建一份。备份会占用宝塔主机的磁盘，并留在宝塔的备份列表里，不会自动删除。</Notice>}
        <div className="flex items-center gap-3">
          <Btn kind="ghost" onClick={testBt} disabled={!!busy || !conn.url || !conn.key}>{busy === "bt-test" ? "连接中…" : "测试连接"}</Btn>
          <Btn onClick={pullBt} disabled={!!busy || !btSites || !btSites.some((n) => btPick[n])}>{busy === "bt-pull" ? "拉取中…" : "开始拉取"}</Btn>
          {btInfo && btSites && <span className="text-sm text-dark-200" data-no-i18n>{btInfo}</span>}
        </div>
        {btSites && btSites.length > 0 && (
          <div className="flex flex-wrap gap-x-5 gap-y-1">
            {btSites.map((n) => (
              <label key={n} className="flex items-center gap-2 text-xs text-dark-200">
                <input type="checkbox" className="accent-rust-500" disabled={!!busy} checked={!!btPick[n]} onChange={(e) => setBtPick({ ...btPick, [n]: e.target.checked })} />
                <span className="font-mono" data-no-i18n>{n}</span>
              </label>
            ))}
          </div>
        )}
        {pullLog.length > 0 && <pre className="bg-dark-900 border border-dark-600 rounded-lg p-3 text-xs text-dark-100 font-mono overflow-auto max-h-56" data-no-i18n>{pullLog.slice(-200).join("\n")}</pre>}
      </Card>

      <Card title="方式二：用导出脚本生成迁移包" hint="在宝塔主机上运行导出脚本（scripts/plus/bt-export.py），再把整个目录传到本节点。带上 --with-files --with-db 才会包含站点文件和数据库；带 --with-secrets 才会包含证书私钥。迁移包要放在 /var/backups/dockpanel/bt-import/ 下（面板读不到 /root 和 /tmp）。">
        <pre className="bg-dark-900 border border-dark-600 rounded-lg p-3 text-xs text-dark-100 font-mono overflow-auto" data-no-i18n>{`python3 bt-export.py --export -o /root/bt-bundle --all --with-files --with-db --with-secrets
scp -r /root/bt-bundle root@新服务器:/var/backups/dockpanel/bt-import/`}</pre>
        <div className="flex items-end gap-3">
          <div className="flex-1"><Field label="迁移包在本节点上的目录"><input className={monoCls} value={dir} onChange={(e) => setDir(e.target.value)} /></Field></div>
          <Btn onClick={() => inspect()} disabled={busy === "inspect" || !dir.trim()}>{busy === "inspect" ? "读取中…" : "读取迁移包"}</Btn>
        </div>
      </Card>

      {msg && <Notice kind="ok">{msg}</Notice>}
      {(imports.data?.imports.length ?? 0) > 0 && (
        <Card title="已导入的站点" hint="导入结果不对时可以整体撤销：删除这次导入创建的站点，连同它的文件、数据库和证书。计划任务是单独导入的，不在撤销范围内。">
          <table className="w-full min-w-[36rem] text-sm [&_th]:pr-4 [&_td]:pr-4 [&_th:last-child]:pr-0 [&_td:last-child]:pr-0">
            <thead><tr className="text-left text-dark-300 border-b border-dark-600"><th className="py-2">站点</th><th>数据库</th><th>来自</th><th>导入时间</th><th className="text-right">操作</th></tr></thead>
            <tbody>
              {imports.data!.imports.map((i) => (
                <tr key={i.id} className="border-b border-dark-700">
                  <td className="py-2 text-dark-50" data-no-i18n>{i.domain}</td>
                  <td className="text-dark-200">{i.databases} 个</td>
                  <td className="font-mono text-xs text-dark-300 break-all" data-no-i18n>{i.bundle.split("/").pop()}</td>
                  <td className="text-dark-300 text-xs whitespace-nowrap" data-no-i18n>{new Date(i.created_at).toLocaleString()}</td>
                  <td className="text-right whitespace-nowrap">{i.mine
                    ? <button className="text-danger-400 hover:underline disabled:opacity-50" disabled={!!busy} onClick={() => setUndoing(i)}>{busy === "undo" ? "撤销中…" : "撤销导入"}</button>
                    : <span className="text-dark-300 text-xs" title="站点归导入它的账号所有，只有该账号能撤销">由 <span data-no-i18n>{i.by}</span> 导入</span>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </Card>
      )}
      {(kept.data?.kept.length ?? 0) > 0 && (
        <Card title="另存的原配置文件" hint="自动改写数据库配置前，原文件会另存在节点上（网站目录之外，仅 root 可读）。里面有旧服务器的数据库密码，确认新站点运行正常、不再需要对照后，建议删除。">
          <table className="w-full min-w-[36rem] text-sm [&_th]:pr-4 [&_td]:pr-4 [&_th:last-child]:pr-0 [&_td:last-child]:pr-0">
            <thead><tr className="text-left text-dark-300 border-b border-dark-600"><th className="py-2">站点</th><th className="whitespace-nowrap">文件</th><th>位置</th><th>保存时间</th><th className="text-right">操作</th></tr></thead>
            <tbody>
              {kept.data!.kept.map((k) => (
                <tr key={k.domain} className="border-b border-dark-700">
                  <td className="py-2 text-dark-50" data-no-i18n>{k.domain}</td>
                  <td className="text-dark-200">{k.files} 个</td>
                  <td className="font-mono text-xs text-dark-300 break-all" data-no-i18n>{k.dir}</td>
                  <td className="text-dark-300 text-xs whitespace-nowrap" data-no-i18n>{k.saved_at ? new Date(k.saved_at * 1000).toLocaleString() : "-"}</td>
                  <td className="text-right whitespace-nowrap"><button className="text-danger-400 hover:underline disabled:opacity-50" disabled={!!busy} onClick={() => setForgetting(k)}>删除</button></td>
                </tr>
              ))}
            </tbody>
          </table>
        </Card>
      )}
      {forgetting && <ConfirmDialog label={`删除「${forgetting.domain}」另存的 ${forgetting.files} 个原配置文件？删除后无法再对照或还原改写前的配置，站点本身不受影响。`} confirmLabel="删除" onCancel={() => setForgetting(null)} onConfirm={() => void forget(forgetting)} />}
      {undoing && <ConfirmDialog label={`撤销「${undoing.domain}」的导入？这会删除这个站点，连同它的文件、${undoing.databases} 个数据库和证书，导入之后在这个站点上做的改动也会一起丢失。宝塔那边的原站点不受影响。`} confirmLabel="撤销导入" onCancel={() => setUndoing(null)} onConfirm={() => void undo(undoing)} />}
      {(bundles.data?.bundles.length ?? 0) > 0 && (
        <Card title="节点上现有的迁移包" hint="迁移包里有站点文件和数据库，带 --with-secrets 导出的还有证书私钥。导入完成、确认新站点正常后，建议删除。">
          <table className="w-full min-w-[36rem] text-sm [&_th]:pr-4 [&_td]:pr-4 [&_th:last-child]:pr-0 [&_td:last-child]:pr-0">
            <thead><tr className="text-left text-dark-300 border-b border-dark-600"><th className="py-2">目录</th><th>内容</th><th>大小</th><th>时间</th><th className="text-right">操作</th></tr></thead>
            <tbody>
              {bundles.data!.bundles.map((b) => (
                <tr key={b.name} className="border-b border-dark-700">
                  <td className="py-2 font-mono text-xs text-dark-100 break-all" data-no-i18n>{b.name}</td>
                  <td className="text-dark-200">{b.valid ? <>{b.sites} 个站点 · {b.databases} 个数据库 {b.has_secrets && <Badge tone="warn">含私钥</Badge>}</> : <Badge tone="mute">未完成或不是迁移包</Badge>}</td>
                  <td className="text-dark-200 whitespace-nowrap" data-no-i18n>{size(b.bytes)}</td>
                  <td className="text-dark-300 text-xs whitespace-nowrap" data-no-i18n>{new Date(b.modified * 1000).toLocaleString()}</td>
                  <td className="text-right space-x-3 whitespace-nowrap">
                    {b.valid && <button className="text-rust-400 hover:underline" onClick={() => { setDir(b.dir); void inspect(b.dir); }}>读取</button>}
                    <button className="text-danger-400 hover:underline" onClick={() => setDropping(b)}>删除</button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </Card>
      )}
      {dropping && <ConfirmDialog label={`删除迁移包「${dropping.name}」（${size(dropping.bytes)}）？里面的站点文件和数据库导出会一并删除，已经导入的站点不受影响。`} confirmLabel="删除" onCancel={() => setDropping(null)} onConfirm={() => void drop(dropping)} />}

      {m && (
        <>
          <Card title="选择要导入的内容" hint={`宝塔 ${m.host.panel_version ?? "?"} · ${m.host.webserver} · 导出于 ${m.generated_at}`}
            actions={<><Toggle checked={withFiles} onChange={setWithFiles} label="同时导入站点文件" /><Toggle checked={rewriteDb} onChange={setRewriteDb} label="自动改写站点的数据库配置" /><Btn onClick={run} disabled={!!busy || (chosen === 0 && !Object.values(cronPick).some(Boolean))}>{busy ? "导入中…" : "开始导入"}</Btn></>}>
            {overLimit && <Notice kind="error">面板限制每小时最多新建 {limit!.per_hour} 个站点（最近一小时已建 {limit!.used} 个），而你选了 {chosen} 个。超出的会失败；可先在「安全」设置里调高这个限制，或分批导入。</Notice>}
            {m.host.webserver !== "nginx" && <Notice kind="error">源主机用的是 {m.host.webserver}，伪静态等规则不是 nginx 语法，不会自动迁移。</Notice>}
            <table className="w-full min-w-[36rem] text-sm [&_th]:pr-4 [&_td]:pr-4 [&_th:last-child]:pr-0 [&_td:last-child]:pr-0">
              <thead><tr className="text-left text-dark-300 border-b border-dark-600"><th className="py-2 w-8"></th><th>站点</th><th>将创建为</th><th>随站点迁移</th><th>数据库</th></tr></thead>
              <tbody>
                {m.sites.map((s) => {
                  const p = s._plan;
                  const dbs = m.databases.filter((d) => d._has.dump && d.type === "MySQL");
                  return (
                    <tr key={s.name} className="border-b border-dark-700 align-top">
                      <td className="py-3"><input type="checkbox" className="accent-rust-500 w-4 h-4" disabled={p.exists || p.blockers.length > 0 || !!busy} checked={!!pick[s.name]} onChange={(e) => setPick({ ...pick, [s.name]: e.target.checked })} /></td>
                      <td className="py-3"><div className="text-dark-50 font-mono" data-no-i18n>{p.domain || s.name}</div>
                        {p.aliases.length > 0 && <div className="text-xs text-dark-400 font-mono" data-no-i18n>{p.aliases.join("　")}</div>}
                        {p.exists && <Badge tone="mute">本节点已有同名站点</Badge>}{p.blockers.map((b) => <div key={b} className="text-xs text-danger-400">{b}</div>)}
                        {busy === "site:" + s.name && <Badge tone="warn">导入中…</Badge>}
                      </td>
                      <td className="py-3 text-dark-200">{RUNTIME[p.runtime] ?? p.runtime}{p.legacy_php ? ` ${p.legacy_php}` : p.php_version ? ` ${p.php_version}` : ""}{p.proxy_port ? ` → 本机 ${p.proxy_port}` : ""}</td>
                      <td className="py-3 space-x-1">
                        {p.rewrite && <Badge tone="ok">伪静态</Badge>}{p.proxies.length > 0 && <Badge tone="ok">反代 × {p.proxies.length}</Badge>}{p.ssl && <Badge tone="ok">证书</Badge>}
                        {p.files ? <Badge tone="ok">文件</Badge> : <Badge tone="mute">无文件</Badge>}
                        {p.notes.map((n) => <div key={n} className="text-xs text-warn-400 mt-1">· {n}</div>)}
                      </td>
                      <td className="py-3">
                        {dbs.filter((d) => dbPick[d.name] === s.name || !dbPick[d.name]).map((d) => (
                          <label key={d.name} className="flex items-center gap-2 text-xs text-dark-200">
                            <input type="checkbox" className="accent-rust-500" disabled={!!busy} checked={dbPick[d.name] === s.name}
                              onChange={(e) => { const n = { ...dbPick }; if (e.target.checked) n[d.name] = s.name; else delete n[d.name]; setDbPick(n); }} />
                            <span className="font-mono" data-no-i18n>{d.name}</span><span className="text-dark-400" data-no-i18n>{size(d.size_bytes)}</span>
                          </label>
                        ))}
                      </td>
                    </tr>
                  );
                })}
                {m.sites.length === 0 && <tr><td colSpan={5} className="py-6 text-center text-dark-300">迁移包里没有站点</td></tr>}
              </tbody>
            </table>
            {m.databases.some((d) => !d._has.dump || d.type !== "MySQL") && <p className="text-xs text-dark-400">未列出的数据库：没有导出文件，或不是 MySQL（{m.databases.filter((d) => !d._has.dump || d.type !== "MySQL").map((d) => d.name).join("、")}）。</p>}
          </Card>

          {m.crons.length > 0 && (
            <Card title="计划任务" hint="只有 Shell 脚本和访问 URL 两类可以直接迁移；宝塔内置的备份、日志切割任务需要用本面板的对应功能重新设置。">
              <table className="w-full text-sm [&_th]:pr-4 [&_td]:pr-4 [&_th:last-child]:pr-0 [&_td:last-child]:pr-0"><tbody>
                {m.crons.map((c) => {
                  const can = CRON_OK.includes(c.type) && !!c.cron_expr; const r = cronResults[c.id];
                  return (
                    <tr key={c.id} className="border-b border-dark-700">
                      <td className="py-2 w-8"><input type="checkbox" className="accent-rust-500 w-4 h-4" disabled={!can || !!busy} checked={!!cronPick[c.id]} onChange={(e) => setCronPick({ ...cronPick, [c.id]: e.target.checked })} /></td>
                      <td className="text-dark-50">{c.name}</td><td className="font-mono text-xs text-dark-200" data-no-i18n>{c.cron_expr ?? "—"}</td>
                      <td>{can ? <Badge tone="ok">{c.type === "toUrl" ? "访问 URL" : "Shell 脚本"}</Badge> : <Badge tone="mute">不能直接迁移</Badge>}</td>
                      <td className={r ? (r.ok ? "text-dark-200 text-xs" : "text-danger-400 text-xs") : ""}>{r?.detail}</td>
                    </tr>
                  );
                })}
              </tbody></table>
            </Card>
          )}

          {Object.keys(results).length > 0 && (
            <Card title="导入结果" hint="带「失败」的步骤不影响其余步骤；修正后可以在对应页面手工补上。">
              {Object.entries(results).map(([name, r]) => (
                <div key={name} className="border-b border-dark-700 pb-3">
                  <div className="flex items-center gap-2 mb-1"><span className="text-dark-50 font-mono" data-no-i18n>{name}</span>{r.ok ? <Badge tone="ok">完成</Badge> : <Badge tone="bad">有步骤失败</Badge>}</div>
                  {r.steps.map((s, i) => (
                    <div key={i} className={`text-xs ${s.note ? "text-warn-400" : s.ok ? "text-dark-200" : "text-danger-400"}`}>{s.note ? "提示" : s.ok ? "✓" : "✗ 失败"} {s.note ? "" : s.step + "："}{s.detail}</div>
                  ))}
                </div>
              ))}
            </Card>
          )}
          {m.warnings.length > 0 && <Card title="导出时的提醒">{m.warnings.map((w) => <div key={w} className="text-xs text-dark-200">· {w}</div>)}</Card>}
        </>
      )}
    </Page>
  );
}
