import { useState } from "react";
import { api } from "../../api";
import { Badge, Btn, Card, Field, Notice, Page, Toggle, errText, monoCls } from "../ui";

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

const RUNTIME: Record<string, string> = { php: "PHP", static: "静态", proxy: "反向代理" };
const size = (n: number | null) => (n == null ? "—" : n > 1 << 30 ? (n / (1 << 30)).toFixed(2) + " GB" : n > 1 << 20 ? (n / (1 << 20)).toFixed(1) + " MB" : (n / 1024).toFixed(0) + " KB");
const CRON_OK = ["toShell", "toUrl"];

export default function PlusBtImport() {
  const [dir, setDir] = useState("/var/backups/dockpanel/bt-import/bt-bundle");
  const [info, setInfo] = useState<Info | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState("");
  const [pick, setPick] = useState<Record<string, boolean>>({});
  const [dbPick, setDbPick] = useState<Record<string, string>>({}); // database → site name
  const [cronPick, setCronPick] = useState<Record<number, boolean>>({});
  const [withFiles, setWithFiles] = useState(true);
  const [results, setResults] = useState<Record<string, Result>>({});
  const [cronResults, setCronResults] = useState<Record<number, { ok: boolean; detail: string }>>({});

  const inspect = async () => {
    setBusy("inspect"); setError(""); setResults({}); setCronResults({});
    try {
      const r = await api.post<Info>("/plus/bt/inspect", { dir: dir.trim() });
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
        const r = await api.post<Result>("/plus/bt/import-site", { dir: info.dir, site: s.name, with_files: withFiles, databases });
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
    setBusy("");
  };

  const m = info?.manifest;
  const chosen = m ? m.sites.filter((s) => pick[s.name]).length : 0;
  const limit = info?.site_rate_limit;
  const overLimit = !!limit?.per_hour && limit.used + chosen > limit.per_hour;

  return (
    <Page title="从宝塔导入" subtitle="读取 bt-export.py 在宝塔主机上导出的迁移包，把站点、数据库和计划任务重建到当前节点。导入不会改动宝塔主机上的任何东西。">
      {error && <Notice kind="error">{error}</Notice>}
      <Card title="第一步：准备迁移包" hint="在宝塔主机上运行导出脚本（scripts/plus/bt-export.py），再把整个目录传到本节点。带上 --with-files --with-db 才会包含站点文件和数据库；带 --with-secrets 才会包含证书私钥。迁移包要放在 /var/backups/dockpanel/bt-import/ 下（面板读不到 /root 和 /tmp）。">
        <pre className="bg-dark-900 border border-dark-600 rounded-lg p-3 text-xs text-dark-100 font-mono overflow-auto" data-no-i18n>{`python3 bt-export.py --export -o /root/bt-bundle --all --with-files --with-db --with-secrets
scp -r /root/bt-bundle root@新服务器:/var/backups/dockpanel/bt-import/`}</pre>
        <div className="flex items-end gap-3">
          <div className="flex-1"><Field label="迁移包在本节点上的目录"><input className={monoCls} value={dir} onChange={(e) => setDir(e.target.value)} /></Field></div>
          <Btn onClick={inspect} disabled={busy === "inspect" || !dir.trim()}>{busy === "inspect" ? "读取中…" : "读取迁移包"}</Btn>
        </div>
      </Card>

      {m && (
        <>
          <Card title="第二步：选择要导入的内容" hint={`宝塔 ${m.host.panel_version ?? "?"} · ${m.host.webserver} · 导出于 ${m.generated_at}`}
            actions={<><Toggle checked={withFiles} onChange={setWithFiles} label="同时导入站点文件" /><Btn onClick={run} disabled={!!busy || (chosen === 0 && !Object.values(cronPick).some(Boolean))}>{busy ? "导入中…" : "开始导入"}</Btn></>}>
            {overLimit && <Notice kind="error">面板限制每小时最多新建 {limit!.per_hour} 个站点（最近一小时已建 {limit!.used} 个），而你选了 {chosen} 个。超出的会失败；可先在「安全」设置里调高这个限制，或分批导入。</Notice>}
            {m.host.webserver !== "nginx" && <Notice kind="error">源主机用的是 {m.host.webserver}，伪静态等规则不是 nginx 语法，不会自动迁移。</Notice>}
            <table className="w-full text-sm">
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
              <table className="w-full text-sm"><tbody>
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
