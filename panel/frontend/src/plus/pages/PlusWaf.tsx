import { useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { api } from "../../api";
import ConfirmDialog from "../../components/ConfirmDialog";
import { useServer } from "../../context/ServerContext";
import { LINES } from "../listText";
import ParsedInput from "../ParsedInput";
import { Btn, Card, Field, Notice, Toggle, errText, inputCls, monoCls, useLoad } from "../ui";
import { Rank, SpanPicker, Stats, TODAY, TabPage, Trend, banResult, linkCls, num, spanQuery, tdRow, thRow } from "../traffic";

interface Global {
  enabled: boolean; sqli: boolean; xss: boolean; traversal: boolean; sensitive: boolean; scanner: boolean;
  ip_white: string[]; ip_black: string[]; ua_black: string[]; uri_black: string[]; uri_white: string[]; alert_hits: number;
}
interface SiteRow { domain: string; enabled: boolean; cc_rate: number; cc_burst: number }
interface Item { name: string; requests: number }
interface Point { t: string; requests: number }
interface Report {
  requests: number; blocked: number; addresses: number; counting: boolean; begun: number | null; series: Point[]; blocked_series: Point[];
  reasons: { name: string; count: number }[]; sites: { name: string; count: number }[]; ips: Item[]; uris: Item[];
}
interface Hit { time: string; ip: string; host: string; site: string; method: string; uri: string; status: string; reason: string; ua: string }

const REASON: Record<string, string> = {
  cc: "访问太频繁（CC）", ip: "IP 黑名单", ua: "User-Agent 规则", uri: "URL 规则", hotlink: "盗链", "php-dir": "禁止执行 PHP 的目录",
  sqli: "SQL 注入", xss: "跨站脚本（XSS）", traversal: "目录穿越", sensitive: "敏感文件", scanner: "扫描工具",
};
const reason = (r: string) => REASON[r] ?? r;

const RULES: [keyof Pick<Global, "sqli" | "xss" | "traversal" | "sensitive" | "scanner">, string, string][] = [
  ["sqli", "SQL 注入", "拦截网址里带 union select、sleep()、' or 1=1 这类写法的请求"],
  ["xss", "跨站脚本（XSS）", "拦截网址里带 <script>、onerror= 等脚本片段的请求"],
  ["traversal", "目录穿越", "拦截 ../../、/etc/passwd、php:// 等试图读取站外文件的请求"],
  ["sensitive", "敏感文件", "拦截对 .git、.env、.sql、.bak、wp-config.php 备份等文件的访问；网站要提供 .sql 下载时不要开"],
  ["scanner", "扫描工具", "拦截自称 sqlmap、nikto、nuclei 等扫描器的访问"],
];

const TABS = [["overview", "概览"], ["sites", "网站防护"], ["events", "拦截记录"], ["lists", "黑白名单"], ["rules", "全局规则"]].map(([key, label]) => ({ key, label }));

export default function PlusWaf() {
  const { activeServerId } = useServer();
  const [params, setParams] = useSearchParams();
  const tab = TABS.some((x) => x.key === params.get("tab")) ? params.get("tab")! : "overview";
  const waf = useLoad(() => api.get<{ global: Global; sites: SiteRow[] }>("/plus/waf"), [activeServerId]);
  const [msg, setMsg] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [confirmOff, setConfirmOff] = useState(false);

  const act = async (fn: () => Promise<string>) => {
    setBusy(true); setError(""); setMsg("");
    try { setMsg(await fn()); await waf.reload(); return true; } catch (e) { setError(errText(e)); return false; } finally { setBusy(false); }
  };
  const g = waf.data?.global;
  const store = (next: Global, done: string) => act(async () => { await api.put("/plus/waf", next); return done; });
  const ban = (ip: string) => act(async () => banResult(ip, await api.post("/plus/waf/ip/ban", { ip })));
  const site = (d: string, body: object, done: string) => act(async () => { await api.put(`/plus/waf/site/${d}`, body); return done; });

  return (
    <TabPage title="Nginx 防火墙" tabs={TABS} tab={tab} onTab={(k) => setParams(k === "overview" ? {} : { tab: k }, { replace: true })}>
      {(error || waf.error) && <Notice kind="error">{error || waf.error}</Notice>}
      {msg && <Notice kind="ok">{msg}</Notice>}
      {g && (
        <div className={`flex flex-wrap items-center gap-4 rounded-lg border px-4 py-3 ${g.enabled ? "border-dark-600" : "border-danger-500/40 bg-danger-500/10"}`}>
          <b className={g.enabled ? "text-dark-50" : "text-danger-400"}>{g.enabled ? "防火墙已开启" : "防火墙已关闭"}</b>
          <span className="text-sm text-dark-200">{g.enabled ? `${waf.data!.sites.filter((s) => s.enabled).length} / ${waf.data!.sites.length} 个网站正在受保护` : "所有网站的频率限制、黑名单和规则拦截都已停用"}</span>
          <span className="flex-1" />
          <Btn kind={g.enabled ? "danger" : "primary"} disabled={busy} onClick={() => (g.enabled ? setConfirmOff(true) : void store({ ...g, enabled: true }, "防火墙已开启。"))}>{g.enabled ? "关闭防火墙" : "立即开启"}</Btn>
        </div>
      )}
      {tab === "overview" && <Overview server={activeServerId} onBan={ban} busy={busy} />}
      {tab === "sites" && <Sites rows={waf.data?.sites} busy={busy} set={site} />}
      {tab === "events" && <Events server={activeServerId} sites={waf.data?.sites ?? []} onBan={ban} busy={busy} />}
      {tab === "lists" && g && <Lists key={JSON.stringify(g)} g={g} busy={busy} save={(n) => store(n, "黑白名单已保存并生效。")} />}
      {tab === "rules" && g && <Rules key={JSON.stringify(g)} g={g} busy={busy} save={(n) => store(n, "规则已保存并生效。")} />}
      {confirmOff && g && <ConfirmDialog label="关闭防火墙？这台服务器上所有网站的频率限制、黑名单和攻击规则都会立即停用，直到重新开启。各网站自己的设置不会丢。" confirmLabel="关闭防火墙"
        onCancel={() => setConfirmOff(false)} onConfirm={() => { setConfirmOff(false); void store({ ...g, enabled: false }, "防火墙已关闭。"); }} />}
    </TabPage>
  );
}

function Overview({ server, onBan, busy }: { server: string | null | undefined; onBan: (ip: string) => void; busy: boolean }) {
  const [span, setSpan] = useState(TODAY);
  const r = useLoad(() => api.get<Report>(`/plus/waf/report?${spanQuery(span)}`), [server, spanQuery(span)]);
  const d = r.data;
  const rows = (v: Item[]) => v.slice(0, 20).map((i) => ({ name: i.name, count: i.requests }));
  return (
    <>
      <div className="flex flex-wrap items-center gap-2"><SpanPicker value={span} onChange={setSpan} /><Btn kind="ghost" disabled={r.loading} onClick={() => void r.reload()}>刷新</Btn></div>
      {r.error && <Notice kind="error">{r.error}</Notice>}
      {d && !d.counting && <Notice kind="info">「网站监控报表」的统计已关闭，这里不会有新数据；拦截本身不受影响。</Notice>}
      {d && <>
        <Stats items={[
          { label: "总请求数", value: num(d.requests), hint: "访问日志里记到的请求；图片、样式等没有写日志的不算" }, { label: "拦截次数", value: num(d.blocked) },
          { label: "攻击 IP 数", value: num(d.addresses) }, { label: "拦截占比", value: d.requests ? `${((d.blocked / d.requests) * 100).toFixed(2)}%` : "—" },
        ]} />
        <Trend label="拦截趋势" x={d.blocked_series.map((p) => p.t)} lines={[{ name: "拦截次数", values: d.blocked_series.slice(0, d.begun ?? undefined).map((p) => p.requests) }]} />
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
          <Rank title="拦截类型" rows={d.reasons} name={reason} empty="这段时间没有拦截" />
          <Rank title="攻击来源 IP" rows={rows(d.ips)} empty="这段时间没有拦截" action={(ip) => <button className={linkCls} disabled={busy} onClick={() => onBan(ip)}>封禁</button>} />
          <Rank title="被攻击的网站" rows={d.sites} empty="这段时间没有拦截" />
          <Rank title="被攻击的网址" rows={rows(d.uris)} empty="这段时间没有拦截" />
        </div>
      </>}
    </>
  );
}

function Sites({ rows, busy, set }: { rows?: SiteRow[]; busy: boolean; set: (d: string, body: object, done: string) => Promise<boolean> }) {
  const [q, setQ] = useState("");
  const [edit, setEdit] = useState<SiteRow | null>(null);
  const list = (rows ?? []).filter((s) => s.domain.includes(q.trim().toLowerCase()));
  return (
    <>
      <input className={inputCls + " max-w-xs"} placeholder="搜索网站" value={q} onChange={(e) => setQ(e.target.value)} />
      <div className="overflow-x-auto"><table className="w-full min-w-[36rem] text-sm">
        <thead><tr className={thRow}><th>网站</th><th>防护</th><th>每个 IP 每秒最多请求</th><th className="text-right">操作</th></tr></thead>
        <tbody>
          {list.map((s) => (
            <tr key={s.domain} className={tdRow}>
              <td className="font-mono">{s.domain}</td>
              <td><Toggle checked={s.enabled} label={s.enabled ? "已开启" : "未开启"} onChange={(v) => { if (!busy) void set(s.domain, { enabled: v }, `${s.domain} 的防护已${v ? "开启" : "关闭"}。`); }} /></td>
              <td>{s.cc_rate ? `${s.cc_rate} 次` : "不限制"}{s.cc_rate > 0 && !s.enabled && <span className="text-dark-300">（防护未开启，不生效）</span>}</td>
              <td className="text-right space-x-3 whitespace-nowrap !pr-0">
                <Link className={linkCls} to={`/plus/waf?tab=events&site=${s.domain}`}>拦截记录</Link>
                <button className={linkCls} onClick={() => setEdit(s)}>频率限制</button>
              </td>
            </tr>
          ))}
          {rows && list.length === 0 && <tr><td colSpan={4} className="py-6 text-center text-dark-300">没有网站</td></tr>}
        </tbody>
      </table></div>
      <p className="text-sm text-dark-300">开启后，全局的黑白名单和规则、这个网站自己的规则都会生效。单个网站的黑名单、防盗链等细则在「站点增强 → 设置 → 防火墙」里。</p>
      {edit && <Card dialog={() => setEdit(null)} title={`频率限制 · ${edit.domain}`} actions={<><Btn kind="ghost" onClick={() => setEdit(null)}>取消</Btn>
        <Btn disabled={busy} onClick={async () => { if (await set(edit.domain, { cc_rate: edit.cc_rate, cc_burst: edit.cc_burst }, "频率限制已保存。")) setEdit(null); }}>保存</Btn></>}>
        <Field label="每个 IP 每秒最多请求" hint="0 = 不限制；超出的请求返回 429。一般网站 20～50 比较合适"><input type="number" min={0} className={inputCls} value={edit.cc_rate} onChange={(e) => setEdit({ ...edit, cc_rate: Math.max(0, +e.target.value || 0) })} /></Field>
        <Field label="允许的突发请求数" hint="打开一个页面会同时请求很多文件；0 = 自动取上限的 2 倍"><input type="number" min={0} className={inputCls} value={edit.cc_burst} onChange={(e) => setEdit({ ...edit, cc_burst: Math.max(0, +e.target.value || 0) })} /></Field>
      </Card>}
    </>
  );
}

function Events({ server, sites, onBan, busy }: { server: string | null | undefined; sites: SiteRow[]; onBan: (ip: string) => void; busy: boolean }) {
  const [params, setParams] = useSearchParams();
  const site = params.get("site") ?? "";
  const [why, setWhy] = useState("");
  const [typed, setTyped] = useState("");
  const [q, setQ] = useState("");
  const [open, setOpen] = useState<Hit | null>(null);
  const r = useLoad(() => api.get<{ rows: Hit[] }>(`/plus/waf/log?${new URLSearchParams({ domain: site, reason: why, q, limit: "300" })}`), [server, site, why, q]);
  const sel = inputCls.replace("w-full ", "");
  return (
    <>
      <form className="flex flex-wrap items-center gap-2" onSubmit={(e) => { e.preventDefault(); if (typed === q) void r.reload(); else setQ(typed); }}>
        <select aria-label="网站" className={sel} value={site} onChange={(e) => setParams({ tab: "events", ...(e.target.value && { site: e.target.value }) }, { replace: true })}>
          <option value="">全部网站</option>
          {site && !sites.some((s) => s.domain === site) && <option>{site}</option>}
          {sites.map((s) => <option key={s.domain}>{s.domain}</option>)}
        </select>
        <select aria-label="拦截类型" className={sel} value={why} onChange={(e) => setWhy(e.target.value)}>
          <option value="">全部类型</option>
          {Object.entries(REASON).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
        </select>
        <input className={sel + " w-64"} placeholder="IP、域名、网址或 User-Agent" value={typed} onChange={(e) => setTyped(e.target.value)} />
        <Btn type="submit" disabled={r.loading}>搜索</Btn>
      </form>
      {r.error && <Notice kind="error">{r.error}</Notice>}
      <div className="overflow-x-auto"><table className="w-full min-w-[52rem] text-sm">
        <thead><tr className={thRow}><th>时间</th><th>IP</th><th>网站</th><th>类型</th><th>网址</th><th>状态</th><th className="text-right">操作</th></tr></thead>
        <tbody>
          {(r.data?.rows ?? []).map((h, i) => (
            <tr key={i} className={tdRow}>
              <td className="whitespace-nowrap">{h.time.slice(0, 19).replace("T", " ")}</td><td className="font-mono">{h.ip}</td><td className="font-mono">{h.host}</td><td className="whitespace-nowrap">{reason(h.reason)}</td>
              <td className="font-mono text-xs max-w-xs truncate" title={h.uri}>{h.method} {h.uri}</td><td>{h.status}</td>
              <td className="text-right space-x-3 whitespace-nowrap !pr-0"><button className={linkCls} disabled={busy} onClick={() => onBan(h.ip)}>封禁 IP</button><button className={linkCls} onClick={() => setOpen(h)}>详情</button></td>
            </tr>
          ))}
          {r.data?.rows.length === 0 && <tr><td colSpan={7} className="py-6 text-center text-dark-300">没有拦截记录</td></tr>}
        </tbody>
      </table></div>
      <p className="text-sm text-dark-300">最多显示最近 300 条；更早的记录按天统计在「概览」里。</p>
      {open && <Card dialog={() => setOpen(null)} title="拦截详情" actions={<Btn kind="ghost" onClick={() => setOpen(null)}>关闭</Btn>}>
        <dl className="text-sm space-y-2">
          {([["时间", open.time], ["来源 IP", open.ip], ["访问的域名", open.host], ["所属网站", open.site], ["拦截类型", reason(open.reason)], ["请求", `${open.method} ${open.uri}`], ["返回状态", open.status], ["User-Agent", open.ua || "（空）"]] as const).map(([k, v]) => (
            <div key={k} className="flex gap-3"><dt className="w-24 shrink-0 text-dark-300">{k}</dt><dd className="text-dark-50 break-all">{v}</dd></div>
          ))}
        </dl>
      </Card>}
    </>
  );
}

function Lists({ g, busy, save }: { g: Global; busy: boolean; save: (g: Global) => Promise<boolean> }) {
  const [v, setV] = useState(g);
  const box = (key: "ip_white" | "ip_black" | "ua_black" | "uri_black" | "uri_white", label: string, hint: string) => (
    <Field label={label} hint={hint}><ParsedInput className={monoCls} rows={7} shape={LINES} value={v[key]} onChange={(x) => setV({ ...v, [key]: x })} /></Field>
  );
  return (
    <>
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
        {box("ip_black", "IP 黑名单", "每行一个 IP 或网段，例如 203.0.113.5 或 203.0.113.0/24")}
        {box("ip_white", "IP 白名单", "优先级最高：名单里的 IP 不受任何规则和频率限制")}
        {box("ua_black", "User-Agent 黑名单", "每行一条正则，不区分大小写")}
        {box("uri_black", "URL 黑名单", "每行一条正则，匹配整个网址（含 ? 后面的参数）")}
        {box("uri_white", "URL 白名单", "每行一个路径开头，例如 /api/callback；这些路径不受 URL、User-Agent 和攻击规则限制，IP 黑名单和频率限制仍有效")}
      </div>
      <div className="flex items-center gap-3"><Btn disabled={busy} onClick={() => void save(v)}>保存</Btn><span className="text-sm text-dark-300">对所有开启防护的网站立即生效；保存前会先经过 nginx 检查，不通过则不改动。</span></div>
    </>
  );
}

function Rules({ g, busy, save }: { g: Global; busy: boolean; save: (g: Global) => Promise<boolean> }) {
  const [v, setV] = useState(g);
  return (
    <>
      <div className="divide-y divide-dark-700 border border-dark-600 rounded-lg">
        {RULES.map(([k, label, what]) => (
          <div key={k} className="flex items-center justify-between gap-6 px-4 py-3">
            <div><div className="text-dark-50">{label}</div><div className="text-sm text-dark-300 mt-0.5">{what}</div></div>
            <div className="shrink-0"><Toggle checked={v[k]} onChange={(x) => setV({ ...v, [k]: x })} label={v[k] ? "开启" : "关闭"} /></div>
          </div>
        ))}
        <div className="flex items-center justify-between gap-6 px-4 py-3">
          <div><div className="text-dark-50">攻击告警</div><div className="text-sm text-dark-300 mt-0.5">10 分钟内的拦截次数达到这个数时，按「告警」里设置的渠道通知，平息后自动解除；每 5 分钟检查一次，0 = 不告警</div></div>
          <input type="number" min={0} max={20000} aria-label="10 分钟内的拦截次数" className={inputCls.replace("w-full ", "") + " w-28 shrink-0"} value={v.alert_hits} onChange={(e) => setV({ ...v, alert_hits: Math.max(0, Math.floor(+e.target.value) || 0) })} />
        </div>
      </div>
      <div className="flex items-center gap-3"><Btn disabled={busy} onClick={() => void save(v)}>保存</Btn></div>
      <ul className="text-sm text-dark-300 list-disc pl-5 space-y-1">
        <li>只检查网址、User-Agent 和 IP，不检查 POST 提交的内容；它能挡住常见的扫描和试探，不能代替修补程序漏洞。</li>
        <li>有正常访问被误拦时，在「拦截记录」里看是哪条规则，再把那个路径加进「黑白名单 → URL 白名单」。</li>
        <li>「禁止执行 PHP 的目录」是各网站的安全设置，关闭防火墙总开关后仍然有效。</li>
      </ul>
    </>
  );
}
