import { useState } from "react";
import { api } from "../../api";
import ConfirmDialog from "../../components/ConfirmDialog";
import { Badge, Btn, Card, Field, Notice, Page, Toggle, errText, inputCls, monoCls, useLoad } from "../ui";
import ParsedInput from "../ParsedInput";
import { LINES, WORDS, toLines } from "../listText";
import { purgeReport, type PurgeNode } from "../purge";

interface Backend { addr: string; weight: number; backup: boolean; enabled: boolean }
interface CacheRule { exts: string[]; prefix: string; minutes: number }
interface EdgeCfg {
  name: string; kind: "lb" | "cdn"; domains: string[]; backends: Backend[]; algorithm: string; scheme: string; host_header: string;
  ssl_cert: string; ssl_key: string; force_https: boolean; websocket: boolean;
  health: { enabled: boolean; path: string; interval_secs: number; timeout_secs: number; fails: number };
  cache: { enabled: boolean; default_minutes: number; rules: CacheRule[]; ignore_query: boolean; max_size_gb: number; force: boolean };
  extra: string;
}
interface Probe { fails: number; down: boolean; last_error: string }
interface NodeState { server_id: string; ok: boolean; error?: string | null; status?: { health: Record<string, Probe>; cache_bytes: number } | null }
interface EdgeRow { id: string; name: string; kind: string; config: EdgeCfg; server_ids: string[]; nodes: NodeState[] }
interface Saved { nodes: { server_id: string; ok: boolean; error?: string }[]; unreachable?: string[] }
interface Node { id: string; name: string; ip: string | null; status: string; plus: string | null }
interface Stat { server_id: string; ok: boolean; error?: string; stats?: { requests: number; bytes: number; hit: number; miss: number; status_5xx: number; by_backend: Record<string, number>; from: string; to: string } }

const blank = (kind: "lb" | "cdn"): EdgeCfg => ({
  name: "", kind, domains: [], backends: [{ addr: "", weight: 1, backup: false, enabled: true }], algorithm: "round_robin", scheme: "http", host_header: "",
  ssl_cert: "", ssl_key: "", force_https: false, websocket: true,
  health: { enabled: true, path: "/", interval_secs: 10, timeout_secs: 5, fails: 3 },
  cache: kind === "cdn"
    ? { enabled: true, default_minutes: 0, rules: [{ exts: ["jpg", "jpeg", "png", "gif", "webp", "svg", "ico", "css", "js", "woff", "woff2", "ttf", "mp4"], prefix: "", minutes: 1440 }], ignore_query: false, max_size_gb: 10, force: false }
    : { enabled: false, default_minutes: 0, rules: [], ignore_query: false, max_size_gb: 10, force: false },
  extra: "",
});
const size = (n: number) => (n > 1 << 30 ? (n / (1 << 30)).toFixed(2) + " GB" : n > 1 << 20 ? (n / (1 << 20)).toFixed(1) + " MB" : (n / 1024).toFixed(0) + " KB");
const ALGO: [string, string][] = [["round_robin", "轮询（按权重）"], ["least_conn", "最少连接"], ["ip_hash", "按来源 IP 固定"], ["uri_hash", "按 URL 一致性哈希"]];

export default function PlusEdge() {
  const list = useLoad(() => api.get<{ edges: EdgeRow[]; withdrawing?: { name: string; node: string }[] }>("/plus/edge"), []);
  const nodes = useLoad(() => api.get<{ nodes: Node[] }>("/plus/nodes"), []);
  const [edit, setEdit] = useState<{ id: string; cfg: EdgeCfg; servers: string[] } | null>(null);
  const [error, setError] = useState("");
  const [msg, setMsg] = useState("");
  const [busy, setBusy] = useState(false);
  const [removing, setRemoving] = useState<EdgeRow | null>(null);
  const [purging, setPurging] = useState<{ row: EdgeRow; urls: string } | null>(null);
  const [stats, setStats] = useState<{ row: EdgeRow; nodes: Stat[] } | null>(null);
  const nodeName = (id: string) => nodes.data?.nodes.find((n) => n.id === id)?.name ?? id.slice(0, 8);

  const owing = (ids: string[]) => `这些节点现在联系不上，上面的旧配置还在生效，恢复连接后面板会自动撤下：${ids.map(nodeName).join("、")}`;

  const set = (patch: Partial<EdgeCfg>) => edit && setEdit({ ...edit, cfg: { ...edit.cfg, ...patch } });
  const setB = (i: number, patch: Partial<Backend>) => edit && set({ backends: edit.cfg.backends.map((b, k) => (k === i ? { ...b, ...patch } : b)) });
  const setR = (i: number, patch: Partial<CacheRule>) => edit && set({ cache: { ...edit.cfg.cache, rules: edit.cfg.cache.rules.map((r, k) => (k === i ? { ...r, ...patch } : r)) } });

  const save = async () => {
    if (!edit) return;
    setBusy(true); setError(""); setMsg("");
    try {
      const body = { config: edit.cfg, server_ids: edit.servers };
      const r = edit.id ? await api.put<Saved>(`/plus/edge/${edit.id}`, body) : await api.post<Saved>("/plus/edge", body);
      const failed = r.nodes.filter((n) => !n.ok);
      if (failed.length) setError(`已保存，但有 ${failed.length} 个节点下发失败，面板会在节点恢复后自动补发：\n` + failed.map((n) => `${nodeName(n.server_id)}：${n.error}`).join("\n"));
      else if (r.unreachable?.length) setError(`已下发到 ${r.nodes.length} 个节点。` + owing(r.unreachable));
      else setMsg(`已下发到 ${r.nodes.length} 个节点。`);
      setEdit(null); await list.reload();
    } catch (e) { setError(errText(e)); } finally { setBusy(false); }
  };

  return (
    <Page title="负载均衡与 CDN" subtitle="把一份配置同时下发到多个节点：负载均衡把请求分给多台后端并自动摘除故障机；CDN 在各节点缓存源站内容。把域名解析到这些节点的 IP 即可生效。"
      actions={<><Btn kind="ghost" onClick={() => { setEdit({ id: "", cfg: blank("cdn"), servers: [] }); setMsg(""); }}>添加 CDN 站点</Btn><Btn onClick={() => { setEdit({ id: "", cfg: blank("lb"), servers: [] }); setMsg(""); }}>添加负载均衡</Btn></>}>
      {(error || list.error || nodes.error) && <Notice kind="error">{error || list.error || nodes.error}</Notice>}
      {msg && <Notice kind="ok">{msg}</Notice>}
      {!!list.data?.withdrawing?.length && <Notice kind="error">{`还有节点没有撤下旧配置，恢复连接后会自动处理：${list.data.withdrawing.map((w) => `${w.node} 上的「${w.name}」`).join("、")}`}</Notice>}

      {edit && (
        <Card dialog={() => setEdit(null)} title={(edit.id ? "编辑" : "添加") + (edit.cfg.kind === "cdn" ? " CDN 站点" : "负载均衡")} actions={<><Btn kind="ghost" onClick={() => setEdit(null)}>取消</Btn><Btn onClick={save} disabled={busy}>{busy ? "下发中…" : "保存并下发"}</Btn></>}>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <Field label="名称"><input className={inputCls} value={edit.cfg.name} onChange={(e) => set({ name: e.target.value })} /></Field>
            <Field label="域名" hint="每行一个，支持 *.example.com"><ParsedInput className={monoCls} rows={2} shape={LINES} value={edit.cfg.domains} onChange={(v) => set({ domains: v })} /></Field>
          </div>
          <Field label="部署到这些节点">
            <div className="flex flex-wrap gap-4">
              {(nodes.data?.nodes ?? []).map((n) => (
                <label key={n.id} className={`flex items-center gap-2 text-sm ${n.plus ? "text-dark-100" : "text-dark-400"}`}>
                  <input type="checkbox" className="accent-rust-500 w-4 h-4" disabled={!n.plus} checked={edit.servers.includes(n.id)}
                    onChange={(e) => setEdit({ ...edit, servers: e.target.checked ? [...edit.servers, n.id] : edit.servers.filter((x) => x !== n.id) })} />
                  <span data-no-i18n>{n.name}{n.ip ? ` (${n.ip})` : ""}</span>{!n.plus && <Badge tone="mute">代理程序不是 Plus 版</Badge>}
                </label>
              ))}
            </div>
          </Field>

          <div className="border-t border-dark-600 pt-4 space-y-3">
            <div className="flex items-center justify-between"><h3 className="text-dark-50 text-sm font-semibold">{edit.cfg.kind === "cdn" ? "源站" : "后端服务器"}</h3><Btn kind="ghost" onClick={() => set({ backends: [...edit.cfg.backends, { addr: "", weight: 1, backup: false, enabled: true }] })}>添加</Btn></div>
            {edit.cfg.backends.map((b, i) => (
              <div key={i} className="flex flex-wrap items-center gap-3">
                <input className={monoCls + " max-w-xs"} placeholder="10.0.0.2:8080" value={b.addr} onChange={(e) => setB(i, { addr: e.target.value.trim() })} />
                <label className="text-sm text-dark-200 flex items-center gap-1">权重<input type="number" min={1} className={inputCls + " w-20"} value={b.weight} onChange={(e) => setB(i, { weight: +e.target.value || 1 })} /></label>
                <Toggle checked={b.backup} onChange={(v) => setB(i, { backup: v })} label="备用" />
                <Toggle checked={b.enabled} onChange={(v) => setB(i, { enabled: v })} label="启用" />
                {edit.cfg.backends.length > 1 && <button className="text-danger-400 text-sm hover:underline" onClick={() => set({ backends: edit.cfg.backends.filter((_, k) => k !== i) })}>移除</button>}
              </div>
            ))}
            <div className="grid grid-cols-1 md:grid-cols-4 gap-4">
              <Field label="调度算法"><select className={inputCls} value={edit.cfg.algorithm} onChange={(e) => set({ algorithm: e.target.value })}>{ALGO.map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select></Field>
              <Field label="回源协议"><select className={inputCls} value={edit.cfg.scheme} onChange={(e) => set({ scheme: e.target.value })}><option value="http">HTTP</option><option value="https">HTTPS</option></select></Field>
              <Field label="回源 Host" hint="留空 = 访客访问的域名"><input className={monoCls} value={edit.cfg.host_header} onChange={(e) => set({ host_header: e.target.value.trim() })} /></Field>
              <div className="flex items-end pb-2"><Toggle checked={edit.cfg.websocket} onChange={(v) => set({ websocket: v })} label="支持 WebSocket" /></div>
            </div>
          </div>

          <div className="border-t border-dark-600 pt-4 space-y-3">
            <Toggle checked={edit.cfg.health.enabled} onChange={(v) => set({ health: { ...edit.cfg.health, enabled: v } })} label="主动健康检查（故障后端自动摘除，恢复后自动加回）" />
            {edit.cfg.health.enabled && <div className="grid grid-cols-1 md:grid-cols-4 gap-4">
              <Field label="检查路径"><input className={monoCls} value={edit.cfg.health.path} onChange={(e) => set({ health: { ...edit.cfg.health, path: e.target.value } })} /></Field>
              <Field label="间隔（秒）"><input type="number" min={2} className={inputCls} value={edit.cfg.health.interval_secs} onChange={(e) => set({ health: { ...edit.cfg.health, interval_secs: +e.target.value || 10 } })} /></Field>
              <Field label="超时（秒）"><input type="number" min={1} className={inputCls} value={edit.cfg.health.timeout_secs} onChange={(e) => set({ health: { ...edit.cfg.health, timeout_secs: +e.target.value || 5 } })} /></Field>
              <Field label="连续失败几次后摘除"><input type="number" min={1} className={inputCls} value={edit.cfg.health.fails} onChange={(e) => set({ health: { ...edit.cfg.health, fails: +e.target.value || 3 } })} /></Field>
            </div>}
          </div>

          <div className="border-t border-dark-600 pt-4 space-y-3">
            <Toggle checked={edit.cfg.cache.enabled} onChange={(v) => set({ cache: { ...edit.cfg.cache, enabled: v } })} label="开启缓存" />
            {edit.cfg.cache.enabled && <>
              {edit.cfg.cache.rules.map((r, i) => (
                <div key={i} className="flex flex-wrap items-center gap-3">
                  <ParsedInput className={monoCls + " flex-1 min-w-64"} placeholder="扩展名（空格分隔）：jpg png css js" shape={WORDS} value={r.exts} onChange={(v) => setR(i, { exts: v })} />
                  <input className={monoCls + " w-48"} placeholder="或路径前缀 /static/" value={r.prefix} disabled={r.exts.length > 0} onChange={(e) => setR(i, { prefix: e.target.value.trim() })} />
                  <label className="text-sm text-dark-200 flex items-center gap-1">缓存<input type="number" min={0} className={inputCls + " w-24"} value={r.minutes} onChange={(e) => setR(i, { minutes: +e.target.value || 0 })} />分钟</label>
                  <button className="text-danger-400 text-sm hover:underline" onClick={() => set({ cache: { ...edit.cfg.cache, rules: edit.cfg.cache.rules.filter((_, k) => k !== i) } })}>移除</button>
                </div>
              ))}
              <Btn kind="ghost" onClick={() => set({ cache: { ...edit.cfg.cache, rules: [...edit.cfg.cache.rules, { exts: [], prefix: "", minutes: 60 }] } })}>添加缓存规则</Btn>
              <div className="grid grid-cols-1 md:grid-cols-4 gap-4">
                <Field label="其余内容缓存（分钟）" hint="0 = 不缓存，动态页面建议 0；带登录信息的请求不会缓存"><input type="number" min={0} className={inputCls} value={edit.cfg.cache.default_minutes} onChange={(e) => set({ cache: { ...edit.cfg.cache, default_minutes: +e.target.value || 0 } })} /></Field>
                <Field label="缓存空间上限（GB）"><input type="number" min={1} className={inputCls} value={edit.cfg.cache.max_size_gb} onChange={(e) => set({ cache: { ...edit.cfg.cache, max_size_gb: +e.target.value || 10 } })} /></Field>
                <div className="flex items-end pb-2"><Toggle checked={edit.cfg.cache.ignore_query} onChange={(v) => set({ cache: { ...edit.cfg.cache, ignore_query: v } })} label="忽略 URL 参数" /></div>
                <div className="flex items-end pb-2"><Toggle checked={edit.cfg.cache.force} onChange={(v) => set({ cache: { ...edit.cfg.cache, force: v } })} label="强制缓存（忽略源站的不缓存头）" /></div>
              </div>
            </>}
          </div>

          <div className="border-t border-dark-600 pt-4 grid grid-cols-1 md:grid-cols-2 gap-4">
            <Field label="证书（PEM，含中间证书）" hint="留空则只提供 HTTP"><textarea className={monoCls} rows={4} spellCheck={false} value={edit.cfg.ssl_cert} onChange={(e) => set({ ssl_cert: e.target.value })} /></Field>
            <Field label="私钥（PEM）"><textarea className={monoCls} rows={4} spellCheck={false} value={edit.cfg.ssl_key} onChange={(e) => set({ ssl_key: e.target.value })} /></Field>
            <Toggle checked={edit.cfg.force_https} onChange={(v) => set({ force_https: v })} label="强制跳转到 HTTPS" />
          </div>
        </Card>
      )}

      <Card>
        {list.loading && !list.data ? <p className="text-dark-300 text-sm">加载中…</p> : (
          <table className="w-full min-w-[36rem] text-sm [&_th]:pr-4 [&_td]:pr-4 [&_th:last-child]:pr-0 [&_td:last-child]:pr-0">
            <thead><tr className="text-left text-dark-300 border-b border-dark-600"><th className="py-2">名称</th><th>域名</th><th>节点与后端状态</th><th className="text-right">操作</th></tr></thead>
            <tbody>
              {(list.data?.edges ?? []).map((r) => (
                <tr key={r.id} className="border-b border-dark-700 align-top">
                  <td className="py-3"><div className="text-dark-50">{r.name}</div><Badge tone="mute">{r.kind === "cdn" ? "CDN" : "负载均衡"}</Badge></td>
                  <td className="font-mono text-dark-100 text-xs whitespace-pre" data-no-i18n>{r.config.domains.join("\n")}</td>
                  <td className="space-y-1">
                    {r.nodes.map((n) => (
                      <div key={n.server_id} className="text-xs">
                        <span className="text-dark-100" data-no-i18n>{nodeName(n.server_id)}</span>{" "}
                        {n.ok ? <Badge tone="ok">已生效</Badge> : <Badge tone="bad">{n.error || "异常"}</Badge>}{" "}
                        {n.status && Object.entries(n.status.health).map(([addr, p]) => <span key={addr} title={p.last_error} className="mr-1"><Badge tone={p.down ? "bad" : p.fails ? "warn" : "ok"}><span data-no-i18n>{addr}</span>{p.down ? " 已摘除" : ""}</Badge></span>)}
                        {!!n.status?.cache_bytes && <span className="text-dark-400" data-no-i18n>缓存 {size(n.status.cache_bytes)}</span>}
                      </div>
                    ))}
                  </td>
                  <td className="text-right space-x-3 whitespace-nowrap">
                    <button className="text-rust-400 hover:underline" onClick={() => api.get<{ nodes: Stat[] }>(`/plus/edge/${r.id}/stats`).then((s) => setStats({ row: r, nodes: s.nodes })).catch((e) => setError(errText(e)))}>统计</button>
                    {r.config.cache.enabled && <button className="text-rust-400 hover:underline" onClick={() => setPurging({ row: r, urls: "" })}>清缓存</button>}
                    <button className="text-rust-400 hover:underline" onClick={() => { setEdit({ id: r.id, cfg: { ...blank(r.config.kind), ...r.config }, servers: r.server_ids }); setMsg(""); }}>编辑</button>
                    <button className="text-danger-400 hover:underline" onClick={() => setRemoving(r)}>删除</button>
                  </td>
                </tr>
              ))}
              {list.data?.edges.length === 0 && <tr><td colSpan={4} className="py-6 text-center text-dark-300">还没有负载均衡或 CDN 站点</td></tr>}
            </tbody>
          </table>
        )}
      </Card>

      {stats && (
        <Card dialog={() => setStats(null)} title={`访问统计 · ${stats.row.name}`} hint="取自各节点最近一段访问日志。" actions={<Btn kind="ghost" onClick={() => setStats(null)}>关闭</Btn>}>
          <table className="w-full min-w-[36rem] text-sm [&_th]:pr-4 [&_td]:pr-4 [&_th:last-child]:pr-0 [&_td:last-child]:pr-0"><thead><tr className="text-left text-dark-300 border-b border-dark-600"><th className="py-2">节点</th><th>请求数</th><th>流量</th><th>缓存命中率</th><th>5xx</th><th>各后端请求数</th></tr></thead>
            <tbody>{stats.nodes.map((n) => (
              <tr key={n.server_id} className="border-b border-dark-700" data-no-i18n>
                <td className="py-2 text-dark-50">{nodeName(n.server_id)}</td>
                {n.ok && n.stats ? <>
                  <td>{n.stats.requests}</td><td>{size(n.stats.bytes)}</td>
                  <td>{n.stats.hit + n.stats.miss ? ((n.stats.hit * 100) / (n.stats.hit + n.stats.miss)).toFixed(1) + "%" : "—"}</td>
                  <td>{n.stats.status_5xx}</td><td className="font-mono text-xs">{Object.entries(n.stats.by_backend).map(([k, v]) => `${k} × ${v}`).join("　") || "—"}</td>
                </> : <td colSpan={5} className="text-danger-400">{n.error}</td>}
              </tr>))}</tbody></table>
        </Card>
      )}
      {purging && (
        <Card dialog={() => setPurging(null)} title={`清除缓存 · ${purging.row.name}`} hint="每行一个完整 URL，也可以是 URL 前缀（例如 https://example.com/static/）。留空表示清除全部缓存。"
          actions={<><Btn kind="ghost" onClick={() => setPurging(null)}>取消</Btn><Btn onClick={async () => {
            setError("");
            try {
              const r = await api.post<{ nodes: PurgeNode[] }>(`/plus/edge/${purging.row.id}/purge`, { urls: toLines(purging.urls) });
              const said = purgeReport(r.nodes, nodeName); setMsg(said.done); setError(said.failed); setPurging(null); void list.reload();
            } catch (e) { setError(errText(e)); }
          }}>清除</Btn></>}>
          <textarea className={monoCls} rows={5} value={purging.urls} onChange={(e) => setPurging({ ...purging, urls: e.target.value })} />
        </Card>
      )}
      {removing && <ConfirmDialog label={`删除「${removing.name}」？会从所有节点上撤下配置并清空缓存。`} confirmLabel="删除" onCancel={() => setRemoving(null)}
        onConfirm={async () => { const r = removing; setRemoving(null); setError(""); try { const d = await api.delete<{ unreachable?: string[] }>(`/plus/edge/${r.id}`); if (d.unreachable?.length) setError(owing(d.unreachable)); else setMsg("已删除。"); await list.reload(); } catch (e) { setError(errText(e)); } }} />}
    </Page>
  );
}
