import { useState } from "react";
import { useSearchParams } from "react-router-dom";
import { api } from "../../api";
import { useServer } from "../../context/ServerContext";
import { LINES } from "../listText";
import ParsedInput from "../ParsedInput";
import { Btn, Card, Field, Notice, Toggle, errText, inputCls, monoCls, useLoad } from "../ui";
import { NoGeo, Rank, SpanPicker, Stats, TODAY, TabPage, Trend, banResult, bytes, linkCls, num, spanQuery, tdRow, thRow, type Span } from "../traffic";

interface Totals { requests: number; pv: number; uv: number; ip: number; bytes: number; spider: number; errors: number }
type SiteRow = Totals & { domain: string; qps: number; slow_secs: number };
interface Settings { enabled: boolean; keep_days: number; exclude_ips: string[] }
interface Overview { totals: Totals; sites: SiteRow[]; settings: Settings }
interface Point { t: string; requests: number; pv: number; bytes: number; spider: number; errors: number; uv?: number; ip?: number }
interface Named { name: string; count: number }
interface Top { name: string; geo?: string; requests: number; pv: number; bytes: number; errors: number }
interface Report {
  begun: number | null; totals: Totals; prev: Totals; series: Point[]; prev_series: Point[]; days: { day: string; status: Record<string, number>; spiders: Record<string, number> }[];
  status: Named[]; clients: Named[]; devices: Named[]; spiders: Named[]; refs: Named[]; regions: Named[]; geo: boolean; ips: Top[]; uris: Top[]; active: number; qps: number; slow_secs: number; settings: Settings;
}
interface LogRow { time: string; ip: string; geo?: string; method: string; uri: string; status: string; bytes?: number; referer?: string; ua?: string; spider?: string | null; secs?: string; upstream?: string }

const TABS = [["sites", "网站列表"], ["overview", "概览"], ["ips", "访问 IP"], ["regions", "地区"], ["uris", "网址与来源"], ["spiders", "蜘蛛"], ["clients", "客户端"], ["status", "状态码"], ["logs", "访问日志"], ["slow", "慢请求"], ["settings", "设置"]].map(([key, label]) => ({ key, label }));

const HINT = {
  pv: "打开页面的次数：成功返回的网页请求，不含图片、样式、脚本和蜘蛛", uv: "按 IP 加浏览器区分的访客；人数多时有约 1% 的误差", ip: "打开过页面的不同 IP；数量多时有约 1% 的误差",
  requests: "访问日志里记到的全部请求；没有写日志的图片、样式等不算", spider: "按 User-Agent 识别，可以被冒充",
};

export default function PlusReport() {
  const { activeServerId } = useServer();
  const [params, setParams] = useSearchParams();
  const tab = TABS.some((x) => x.key === params.get("tab")) ? params.get("tab")! : "sites";
  const [span, setSpan] = useState<Span>(TODAY);
  const all = useLoad(() => api.get<Overview>(`/plus/monitor?${spanQuery(span)}`), [activeServerId, spanQuery(span)]);
  const busiest = all.data ? [...all.data.sites].sort((a, b) => b.requests - a.requests)[0]?.domain : undefined;
  const site = params.get("site") || busiest || "";
  const go = (t: string, s = params.get("site") ?? "") => setParams({ ...(t !== "sites" && { tab: t }), ...(s && { site: s }) }, { replace: true });
  const [msg, setMsg] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const act = async (fn: () => Promise<string>) => {
    setBusy(true); setError(""); setMsg("");
    try { setMsg(await fn()); return true; } catch (e) { setError(errText(e)); return false; } finally { setBusy(false); }
  };
  const ban = (ip: string) => void act(async () => banResult(ip, await api.post("/plus/waf/ip/ban", { ip })));
  const perSite = tab !== "sites" && tab !== "settings";
  const ranged = tab === "sites" || (perSite && tab !== "logs" && tab !== "slow");

  return (
    <TabPage title="网站监控报表" tabs={TABS} tab={tab} onTab={(k) => go(k)}>
      {(error || all.error) && <Notice kind="error">{error || all.error}</Notice>}
      {msg && <Notice kind="ok">{msg}</Notice>}
      {all.data && !all.data.settings.enabled && <Notice kind="info">统计已关闭，不会有新的数据。可以在「设置」里重新开启。</Notice>}
      {(perSite || ranged) && (
        <div className="flex flex-wrap items-center gap-3">
          {perSite && <select aria-label="网站" className={inputCls.replace("w-full ", "")} value={site} onChange={(e) => go(tab, e.target.value)}>
            {site && !all.data?.sites.some((s) => s.domain === site) && <option>{site}</option>}
            {(all.data?.sites ?? []).map((s) => <option key={s.domain}>{s.domain}</option>)}
          </select>}
          {ranged && <SpanPicker value={span} onChange={setSpan} />}
        </div>
      )}
      {tab === "sites" && all.data && <SiteList d={all.data} open={(s) => go("overview", s)} logs={(s) => go("logs", s)} />}
      {perSite && all.data && !site && <p className="py-6 text-center text-dark-300">这台服务器上还没有网站的访问日志</p>}
      {perSite && site && (tab === "logs" || tab === "slow"
        ? <Logs key={site + tab} server={activeServerId} site={site} slow={tab === "slow"} onBan={ban} busy={busy} act={act} secs={all.data?.sites.find((s) => s.domain === site)?.slow_secs ?? 0} reload={all.reload} />
        : <Detail server={activeServerId} site={site} span={span} tab={tab} onBan={ban} busy={busy} />)}
      {tab === "settings" && all.data && <SettingsForm key={JSON.stringify(all.data.settings)} s={all.data.settings} busy={busy} save={async (s) => { if (await act(async () => { await api.put("/plus/monitor/settings", s); return "设置已保存。"; })) await all.reload(); }} />}
    </TabPage>
  );
}

type SortKey = "pv" | "uv" | "ip" | "bytes" | "requests" | "errors" | "spider" | "qps";
const COLS: [SortKey, string][] = [["pv", "浏览量"], ["uv", "访客数"], ["ip", "IP 数"], ["bytes", "流量"], ["requests", "请求数"], ["qps", "每秒请求"], ["errors", "错误数"], ["spider", "蜘蛛"]];

function SiteList({ d, open, logs }: { d: Overview; open: (s: string) => void; logs: (s: string) => void }) {
  const [by, setBy] = useState<SortKey>("pv");
  const t = d.totals;
  const rows = [...d.sites].sort((a, b) => b[by] - a[by] || a.domain.localeCompare(b.domain));
  return (
    <>
      <Stats items={[
        { label: "浏览量（PV）", value: num(t.pv), hint: HINT.pv }, { label: "访客数（UV）", value: num(t.uv), hint: HINT.uv }, { label: "IP 数", value: num(t.ip), hint: HINT.ip },
        { label: "请求数", value: num(t.requests), hint: HINT.requests }, { label: "流量", value: bytes(t.bytes) }, { label: "蜘蛛", value: num(t.spider), hint: HINT.spider }, { label: "错误数", value: num(t.errors), hint: "状态码 400 及以上" },
      ]} />
      <div className="overflow-x-auto"><table className="w-full min-w-[56rem] text-sm">
        <thead><tr className={thRow}><th>网站</th>{COLS.map(([k, label]) => <th key={k} aria-sort={by === k ? "descending" : undefined}><button type="button" className={by === k ? "text-dark-50 font-semibold" : "hover:text-dark-100"} onClick={() => setBy(k)}>{label}{by === k ? " ↓" : ""}</button></th>)}<th className="text-right">操作</th></tr></thead>
        <tbody>
          {rows.map((s) => (
            <tr key={s.domain} className={tdRow}>
              <td><button className={linkCls + " font-mono"} onClick={() => open(s.domain)}>{s.domain}</button></td>
              {COLS.map(([k]) => <td key={k} className={k === "errors" && s.errors > 0 ? "text-danger-400" : ""}>{k === "bytes" ? bytes(s.bytes) : k === "qps" ? s.qps : num(s[k])}</td>)}
              <td className="text-right space-x-3 whitespace-nowrap !pr-0"><button className={linkCls} onClick={() => open(s.domain)}>报表</button><button className={linkCls} onClick={() => logs(s.domain)}>日志</button></td>
            </tr>
          ))}
          {rows.length === 0 && <tr><td colSpan={10} className="py-6 text-center text-dark-300">还没有网站的访问日志</td></tr>}
        </tbody>
      </table></div>
      <p className="text-sm text-dark-300">数据来自各网站的访问日志，每分钟更新一次，打开本页时也会更新。</p>
    </>
  );
}

const METRICS: [keyof Point, string][] = [["pv", "浏览量"], ["uv", "访客数"], ["ip", "IP 数"], ["requests", "请求数"], ["bytes", "流量"], ["spider", "蜘蛛"], ["errors", "错误数"]];

function Detail({ server, site, span, tab, onBan, busy }: { server: string | null | undefined; site: string; span: Span; tab: string; onBan: (ip: string) => void; busy: boolean }) {
  const r = useLoad(() => api.get<Report>(`/plus/monitor/site/${site}?${spanQuery(span)}`), [server, site, spanQuery(span)]);
  const [metric, setMetric] = useState<keyof Point>("pv");
  const [compare, setCompare] = useState(true);
  const d = r.data;
  if (r.error) return <Notice kind="error">{r.error}</Notice>;
  if (!d) return <p className="text-dark-300 text-sm">加载中…</p>;
  const { totals: t, prev: p } = d;
  // 访客数和 IP 数要去重，单日按小时看时没有这两项
  const metrics = METRICS.filter(([k]) => d.series[0]?.[k] !== undefined);
  const m = metrics.some(([k]) => k === metric) ? metric : "pv";
  const values = (s: Point[]) => s.map((x) => Number(x[m] ?? 0));
  if (tab === "overview") return (
    <>
      <Stats items={[
        { label: "浏览量（PV）", value: num(t.pv), old: num(p.pv), hint: HINT.pv }, { label: "访客数（UV）", value: num(t.uv), old: num(p.uv), hint: HINT.uv }, { label: "IP 数", value: num(t.ip), old: num(p.ip), hint: HINT.ip },
        { label: "请求数", value: num(t.requests), old: num(p.requests), hint: HINT.requests }, { label: "流量", value: bytes(t.bytes), old: bytes(p.bytes) }, { label: "蜘蛛", value: num(t.spider), old: num(p.spider), hint: HINT.spider },
        { label: "近 10 分钟访客", value: num(d.active) }, { label: "每秒请求", value: String(d.qps), hint: "最近一分钟的平均值" },
      ]} />
      <div className="flex flex-wrap items-center gap-4 text-sm">
        <div role="radiogroup" aria-label="趋势指标" className="flex flex-wrap gap-4">
          {metrics.map(([k, label]) => <label key={k} className="flex items-center gap-1.5 cursor-pointer text-dark-100"><input type="radio" name="metric" className="accent-rust-500" checked={m === k} onChange={() => setMetric(k)} />{label}</label>)}
        </div>
        <Toggle checked={compare} onChange={setCompare} label="对比上一时段" />
      </div>
      <Trend label={metrics.find(([k]) => k === m)![1]} x={d.series.map((x) => x.t)} format={m === "bytes" ? bytes : num}
        lines={[{ name: "本时段", values: values(d.series.slice(0, d.begun ?? undefined)) }, ...(compare ? [{ name: "上一时段", values: values(d.prev_series), dashed: true }] : [])]} />
    </>
  );
  if (tab === "regions") return <>{!d.geo && <NoGeo />}<Rank title="访客地区（按浏览量）" rows={d.regions} empty="这段时间没有地区数据" /><p className="text-sm text-dark-300">国内按省份，国外按国家。只统计下载归属地库之后的访问；IP 归属地是估计值，手机网络和代理可能不准。</p></>;
  if (tab === "ips") return <TopTable geo={d.geo} rows={d.ips} head="IP" empty="这段时间没有访问" act={(ip) => <button className={linkCls} disabled={busy} onClick={() => onBan(ip)}>封禁 IP</button>} />;
  if (tab === "uris") return (
    <div className="grid grid-cols-1 xl:grid-cols-[2fr_1fr] gap-6">
      <section className="min-w-0"><h2 className="text-dark-50 font-semibold mb-2">网址（前 100）</h2><TopTable rows={d.uris} head="网址" empty="这段时间没有访问" /></section>
      <Rank title="来源网站（按打开页面的次数）" rows={d.refs} empty="这段时间没有来源记录" />
    </div>
  );
  if (tab === "spiders") return <><Rank title="蜘蛛访问次数" rows={d.spiders} empty="这段时间没有蜘蛛访问" /><ByDay days={d.days} pick="spiders" /><p className="text-sm text-dark-300">按 User-Agent 里自报的名字识别，没有核对来源 IP，可能有冒充的。</p></>;
  if (tab === "clients") return <div className="grid grid-cols-1 lg:grid-cols-2 gap-6"><Rank title="浏览器与客户端（按请求数）" rows={d.clients} empty="这段时间没有访问" /><Rank title="设备（按浏览量）" rows={d.devices} empty="这段时间没有访问" /></div>;
  return <><Rank title="状态码" rows={d.status} empty="这段时间没有访问" /><ByDay days={d.days} pick="status" /></>;
}

function TopTable({ rows, head, empty, act, geo }: { rows: Top[]; head: string; geo?: boolean; empty: string; act?: (n: string) => React.ReactNode }) {
  return (
    <div className="overflow-x-auto"><table className="w-full min-w-[34rem] text-sm">
      <thead><tr className={thRow}><th>{head}</th>{geo && <th>归属地</th>}<th>请求数</th><th>浏览量</th><th>流量</th><th>错误数</th>{act && <th className="text-right">操作</th>}</tr></thead>
      <tbody>
        {rows.map((r) => <tr key={r.name} className={tdRow}><td className="font-mono text-xs break-all">{r.name || "（空）"}</td>{geo && <td>{r.geo || "—"}</td>}<td>{num(r.requests)}</td><td>{num(r.pv)}</td><td className="whitespace-nowrap">{bytes(r.bytes)}</td><td>{num(r.errors)}</td>{act && <td className="text-right !pr-0">{act(r.name)}</td>}</tr>)}
        {rows.length === 0 && <tr><td colSpan={7} className="py-6 text-center text-dark-300">{empty}</td></tr>}
      </tbody>
    </table></div>
  );
}

/** 选了多天时，每天一行 */
function ByDay({ days, pick }: { days: Report["days"]; pick: "status" | "spiders" }) {
  const names = [...new Set(days.flatMap((d) => Object.keys(d[pick])))].sort();
  if (days.length === 0 || names.length === 0) return null;
  return (
    <div className="overflow-x-auto"><table className="w-full text-sm">
      <thead><tr className={thRow}><th>日期</th>{names.map((n) => <th key={n}>{n}</th>)}</tr></thead>
      <tbody>{[...days].reverse().map((d) => <tr key={d.day} className={tdRow}><td className="whitespace-nowrap">{d.day}</td>{names.map((n) => <td key={n}>{num(d[pick][n])}</td>)}</tr>)}</tbody>
    </table></div>
  );
}

function Logs({ server, site, slow, onBan, busy, act, secs, reload }: {
  server: string | null | undefined; site: string; slow: boolean; onBan: (ip: string) => void; busy: boolean; act: (fn: () => Promise<string>) => Promise<boolean>; secs: number; reload: () => Promise<void>;
}) {
  const [kind, setKind] = useState(slow ? "slow" : "");
  const [typed, setTyped] = useState("");
  const [q, setQ] = useState("");
  const [open, setOpen] = useState<LogRow | null>(null);
  const r = useLoad(() => api.get<{ rows: LogRow[] }>(`/plus/monitor/site/${site}/log?${new URLSearchParams({ kind, q, limit: "300" })}`), [server, site, kind, q]);
  const sel = inputCls.replace("w-full ", "");
  return (
    <>
      <form className="flex flex-wrap items-center gap-2" onSubmit={(e) => { e.preventDefault(); if (typed === q) void r.reload(); else setQ(typed); }}>
        {slow
          ? <label className="flex items-center gap-2 text-sm text-dark-100">记录耗时超过
            <select className={sel} value={secs} disabled={busy} onChange={(e) => { const n = +e.target.value; void act(async () => { await api.put(`/plus/waf/site/${site}`, { slow_secs: n }); return n ? `已开始记录 ${site} 耗时超过 ${n} 秒的请求。` : "已停止记录慢请求。"; }).then((ok) => { if (ok) void reload(); }); }}>
              <option value={0}>不记录</option>{[1, 2, 3, 5, 10].map((n) => <option key={n} value={n}>{n} 秒</option>)}
            </select>的请求</label>
          : <select aria-label="日志类型" className={sel} value={kind} onChange={(e) => setKind(e.target.value)}><option value="">全部请求</option><option value="error">只看错误（400 及以上）</option><option value="spider">只看蜘蛛</option></select>}
        <input className={sel + " w-64"} placeholder={slow ? "IP 或网址" : "IP、网址、来源或 User-Agent"} value={typed} onChange={(e) => setTyped(e.target.value)} />
        <Btn type="submit" disabled={r.loading}>搜索</Btn>
      </form>
      {r.error && <Notice kind="error">{r.error}</Notice>}
      <div className="overflow-x-auto"><table className="w-full min-w-[48rem] text-sm">
        <thead><tr className={thRow}><th>时间</th><th>IP</th><th>网址</th><th>状态</th>{slow ? <><th>总耗时</th><th>程序耗时</th></> : <th>大小</th>}<th className="text-right">操作</th></tr></thead>
        <tbody>
          {(r.data?.rows ?? []).map((x, i) => (
            <tr key={i} className={tdRow}>
              <td className="whitespace-nowrap">{slow ? x.time.slice(0, 19).replace("T", " ") : x.time.split(" ")[0]}</td><td><span className="font-mono">{x.ip}</span>{x.geo && <div className="text-xs text-dark-300">{x.geo}</div>}</td>
              <td className="font-mono text-xs max-w-md truncate" title={x.uri}>{x.method} {x.uri}</td><td className={+x.status >= 400 ? "text-danger-400" : ""}>{x.status}</td>
              {slow ? <><td>{x.secs} 秒</td><td>{x.upstream && x.upstream !== "-" ? `${x.upstream} 秒` : "—"}</td></> : <td className="whitespace-nowrap">{bytes(x.bytes)}</td>}
              <td className="text-right space-x-3 whitespace-nowrap !pr-0"><button className={linkCls} disabled={busy} onClick={() => onBan(x.ip)}>封禁 IP</button>{!slow && <button className={linkCls} onClick={() => setOpen(x)}>详情</button>}</td>
            </tr>
          ))}
          {r.data?.rows.length === 0 && <tr><td colSpan={7} className="py-6 text-center text-dark-300">{slow && !secs ? "还没有开启慢请求记录，请在上面选择时间" : "没有符合条件的记录"}</td></tr>}
        </tbody>
      </table></div>
      <p className="text-sm text-dark-300">最多显示最近 300 条{slow ? "" : "，来自当前的访问日志"}。</p>
      {open && <Card dialog={() => setOpen(null)} title="请求详情" actions={<Btn kind="ghost" onClick={() => setOpen(null)}>关闭</Btn>}>
        <dl className="text-sm space-y-2">
          {([["时间", open.time], ["IP", open.geo ? `${open.ip}（${open.geo}）` : open.ip], ["请求", `${open.method} ${open.uri}`], ["返回状态", open.status], ["来源", open.referer || "-"], ["User-Agent", open.ua || "-"], ["蜘蛛", open.spider || "不是"]] as const).map(([k, v]) => (
            <div key={k} className="flex gap-3"><dt className="w-24 shrink-0 text-dark-300">{k}</dt><dd className="text-dark-50 break-all">{v}</dd></div>
          ))}
        </dl>
      </Card>}
    </>
  );
}

function SettingsForm({ s, busy, save }: { s: Settings; busy: boolean; save: (s: Settings) => Promise<void> }) {
  const [v, setV] = useState(s);
  return (
    <div className="space-y-4 max-w-2xl">
      <Toggle checked={v.enabled} onChange={(x) => setV({ ...v, enabled: x })} label="统计网站访问（关闭后不再收集，已有数据保留）" />
      <Field label="数据保留天数" hint="1～366 天；更早的统计会自动删除，不影响访问日志本身"><input type="number" min={1} max={366} className={inputCls} value={v.keep_days} onChange={(e) => setV({ ...v, keep_days: +e.target.value || 0 })} /></Field>
      <Field label="不统计的 IP" hint="每行一个，例如自己的办公网络或监控探针；只对之后的访问有效"><ParsedInput className={monoCls} rows={4} shape={LINES} value={v.exclude_ips} onChange={(x) => setV({ ...v, exclude_ips: x })} /></Field>
      <Btn disabled={busy} onClick={() => void save(v)}>保存</Btn>
    </div>
  );
}
