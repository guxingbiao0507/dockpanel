import { useId, useState, type ReactNode } from "react";
import { BtPage, BtTabs } from "./bt/kit";
import { getUiMode } from "./bt/mode";
import { Link } from "react-router-dom";
import { Notice, Page, inputCls } from "./ui";

/** 「Nginx 防火墙」和「网站监控报表」共用的零件：带页签的页面、日期选择、曲线、排行表。 */

export interface Tab { key: string; label: string }

export function TabPage({ title, tabs, tab, onTab, children }: { title: string; tabs: Tab[]; tab: string; onTab: (k: string) => void; children: ReactNode }) {
  if (getUiMode() === "bt") {
    return (
      <BtPage>
        <h1 className="sr-only">{title}</h1>
        <BtTabs tabs={tabs} active={tab} onChange={onTab} />
        <div className="bt-card bt-card-body bt-plus space-y-4">{children}</div>
      </BtPage>
    );
  }
  return (
    <Page title={title}>
      <div className="flex flex-wrap gap-2" role="tablist">
        {tabs.map((x) => (
          <button key={x.key} type="button" role="tab" aria-selected={x.key === tab} onClick={() => onTab(x.key)}
            className={`px-4 py-2 rounded-lg text-sm ${x.key === tab ? "bg-dark-700 text-dark-50" : "text-dark-300 hover:text-dark-100"}`}>{x.label}</button>
        ))}
      </div>
      {children}
    </Page>
  );
}

/** 日期用服务器的「今天」：日志是按服务器时间记的，和浏览器可能不在一天。 */
export interface Span { preset: string; from: string; to: string }
export const TODAY: Span = { preset: "days=1", from: "", to: "" };
export const spanQuery = (s: Span) => (s.preset ? s.preset : `from=${s.from}&to=${s.to}`);

const PRESETS: [string, string][] = [["days=1", "今日"], ["days=1&back=1", "昨日"], ["days=7", "近 7 天"], ["days=30", "近 30 天"]];

export function SpanPicker({ value, onChange }: { value: Span; onChange: (s: Span) => void }) {
  const [from, setFrom] = useState(value.from);
  const [to, setTo] = useState(value.to);
  const pick = (a: string, b: string) => { setFrom(a); setTo(b); if (a && b && a <= b) onChange({ preset: "", from: a, to: b }); };
  const date = inputCls.replace("w-full ", "") + " w-36";
  return (
    <div className="flex flex-wrap items-center gap-2">
      <div className="inline-flex rounded-lg border border-dark-600 overflow-hidden">
        {PRESETS.map(([k, label]) => (
          <button key={k} type="button" aria-pressed={value.preset === k} onClick={() => { setFrom(""); setTo(""); onChange({ preset: k, from: "", to: "" }); }}
            className={`px-3 py-1.5 text-sm ${value.preset === k ? "bg-rust-500 text-dark-950" : "text-dark-200 hover:bg-dark-700"}`}>{label}</button>
        ))}
      </div>
      <input type="date" aria-label="开始日期" className={date} value={from} onChange={(e) => pick(e.target.value, to)} />
      <span className="text-dark-300">至</span>
      <input type="date" aria-label="结束日期" className={date} value={to} onChange={(e) => pick(from, e.target.value)} />
    </div>
  );
}

export const num = (n: number | undefined) => (n ?? 0).toLocaleString("en-US");
export function bytes(n: number | undefined): string {
  let v = n ?? 0;
  for (const u of ["B", "KB", "MB", "GB", "TB"]) {
    if (v < 1024 || u === "TB") return `${u === "B" ? v : v.toFixed(2)} ${u}`;
    v /= 1024;
  }
  return "";
}

/** 一排数字。old 是上一个同样长的时间段。 */
export function Stats({ items }: { items: { label: string; value: string; old?: string; hint?: string }[] }) {
  return (
    <div className="grid gap-4 border border-dark-600 rounded-lg p-4" style={{ gridTemplateColumns: "repeat(auto-fit, minmax(110px, 1fr))" }}>
      {items.map((i) => (
        <div key={i.label} title={i.hint}>
          <div className="text-sm text-dark-300">{i.label}</div>
          <div className="text-xl font-semibold text-dark-50 mt-1">{i.value}</div>
          {i.old !== undefined && <div className="text-xs text-dark-300 mt-0.5">上一时段 {i.old}</div>}
        </div>
      ))}
    </div>
  );
}

/** values 可以比横轴短：还没到的钟点不画，免得看成 0 */
export interface Line { name: string; values: number[]; dashed?: boolean }

const W = 860, H = 240, L = 56, R = 14, T = 12, B = 26;
// 第二条是用来对比的：中性灰加虚线，主题色是什么都不会撞
const COLORS = ["var(--color-rust-500)", "var(--color-dark-400)"];

/** 曲线：一到两条线共用一个坐标轴，鼠标移上去显示那一刻的数值。 */
export function Trend({ label, x, lines, format = num }: { label: string; x: string[]; lines: Line[]; format?: (n: number) => string }) {
  const [at, setAt] = useState<number | null>(null);
  const clip = useId();
  const n = x.length;
  const top = nice(Math.max(1, ...lines.flatMap((l) => l.values)));
  const px = (i: number) => (n < 2 ? (L + W - R) / 2 : L + (i / (n - 1)) * (W - L - R));
  const py = (v: number) => T + (1 - v / top) * (H - T - B);
  const step = Math.max(1, Math.ceil(n / 8));
  const path = (v: number[]) => v.map((y, i) => `${i ? "L" : "M"}${px(i).toFixed(1)},${py(y).toFixed(1)}`).join(" ");
  return (
    <figure className="min-w-0">
      <figcaption className="flex flex-wrap items-center gap-x-4 gap-y-1 text-sm mb-1 min-h-6">
        <span className="font-semibold text-dark-50">{label}</span>
        {lines.map((l, k) => (
          <span key={l.name} className="inline-flex items-center gap-1.5 text-dark-200">
            <svg width="18" height="6" aria-hidden="true"><line x1="0" x2="18" y1="3" y2="3" stroke={COLORS[k]} strokeWidth="2" strokeDasharray={l.dashed ? "4 3" : undefined} /></svg>
            {lines.length > 1 && l.name}{at !== null && <b className="text-dark-50">{l.values[at] === undefined ? "—" : format(l.values[at])}</b>}
          </span>
        ))}
        {at !== null && <span className="ml-auto text-dark-300">{x[at]}</span>}
      </figcaption>
      <svg viewBox={`0 0 ${W} ${H}`} className="w-full block" role="img" aria-label={`${label}：${lines.map((l) => `${l.name}合计 ${format(l.values.reduce((a, b) => a + b, 0))}`).join("，")}`}
        onMouseLeave={() => setAt(null)}
        onMouseMove={(e) => {
          const b = e.currentTarget.getBoundingClientRect();
          setAt(n < 2 ? 0 : Math.max(0, Math.min(n - 1, Math.round(((((e.clientX - b.left) / b.width) * W - L) / (W - L - R)) * (n - 1)))));
        }}>
        <clipPath id={clip}><rect x={L} y={T - 3} width={W - L - R + 3} height={H - T - B + 5} /></clipPath>
        {[0, 0.25, 0.5, 0.75, 1].map((f) => (
          <g key={f}>
            <line x1={L} x2={W - R} y1={py(top * f)} y2={py(top * f)} stroke="var(--color-dark-700)" />
            <text x={L - 6} y={py(top * f) + 4} textAnchor="end" fontSize="11" fill="var(--color-dark-400)">{format(top * f)}</text>
          </g>
        ))}
        {x.map((t, i) => i % step === 0 && <text key={i} x={px(i)} y={H - 8} textAnchor="middle" fontSize="11" fill="var(--color-dark-400)">{t.length === 10 ? t.slice(5) : t}</text>)}
        <g clipPath={`url(#${clip})`}>
          {[...lines].reverse().map((l) => {
            const k = lines.indexOf(l);
            return <path key={l.name} d={path(l.values)} fill="none" stroke={COLORS[k]} strokeWidth="2" strokeLinejoin="round" strokeDasharray={l.dashed ? "5 4" : undefined} />;
          })}
          {n === 1 && lines.map((l, k) => <circle key={l.name} cx={px(0)} cy={py(l.values[0] ?? 0)} r="4" fill={COLORS[k]} />)}
        </g>
        {at !== null && <line x1={px(at)} x2={px(at)} y1={T} y2={H - B} stroke="var(--color-dark-500)" strokeDasharray="3 3" />}
        {at !== null && lines.map((l, k) => l.values[at] !== undefined && <circle key={l.name} cx={px(at)} cy={py(l.values[at])} r="4" fill={COLORS[k]} stroke="var(--color-dark-800)" strokeWidth="2" />)}
      </svg>
    </figure>
  );
}

/** 能被 4 等分成整齐刻度的上限 */
function nice(v: number): number {
  const p = 10 ** Math.floor(Math.log10(v));
  const m = [1, 2, 4, 8, 10].find((k) => k * p >= v)!;
  return Math.max(4, m * p);
}

/** 排行：名称、数量、占比条。 */
export function Rank({ title, rows, empty, name = (s) => s, action }: { title: string; rows: { name: string; count: number }[]; empty: string; name?: (s: string) => string; action?: (name: string) => ReactNode }) {
  const all = rows.reduce((a, r) => a + r.count, 0) || 1;
  return (
    <section className="min-w-0">
      <h2 className="text-dark-50 font-semibold mb-2">{title}</h2>
      {rows.length === 0 ? <p className="text-sm text-dark-300 py-4">{empty}</p> : (
        <table className="w-full text-sm">
          <tbody>
            {rows.map((r) => (
              <tr key={r.name} className="border-b border-dark-700">
                <td className="py-1.5 pr-3 text-dark-100 break-all">{name(r.name)}</td>
                <td className="py-1.5 w-28"><div className="h-2 rounded bg-dark-700"><div className="h-2 rounded bg-rust-500" style={{ width: `${Math.max(1, (r.count / all) * 100)}%` }} /></div></td>
                <td className="py-1.5 pl-3 text-right text-dark-100 whitespace-nowrap">{num(r.count)}<span className="text-dark-300 ml-2">{((r.count / all) * 100).toFixed(1)}%</span></td>
                {action && <td className="py-1.5 pl-3 text-right whitespace-nowrap">{action(r.name)}</td>}
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}

/** 还没有归属地库时，说明去哪里下载 */
export function NoGeo() {
  return <Notice kind="info">还没有下载 IP 归属地库，看不到访客来自哪里。<Link className={linkCls} to="/plus/waf?tab=region">去下载</Link></Notice>;
}

export const thRow = "text-left text-dark-300 border-b border-dark-600 [&>th]:py-2 [&>th]:pr-4 [&>th]:whitespace-nowrap";
export const tdRow = "border-b border-dark-700 [&>td]:py-2 [&>td]:pr-4 text-dark-100";
export const linkCls = "text-rust-400 hover:underline disabled:opacity-50";

/** 封禁一个 IP 之后怎么说：只有开了防火墙的网站才会拦。 */
export function banResult(ip: string, r: { covered: string[]; uncovered: string[] }): string {
  const no = r.uncovered.length ? `另有 ${r.uncovered.length} 个网站没有开启防火墙，对它们不起作用：${r.uncovered.slice(0, 5).join("、")}${r.uncovered.length > 5 ? " 等" : ""}。` : "";
  return r.covered.length ? `已封禁 ${ip}，对 ${r.covered.length} 个开启防火墙的网站立即生效。${no}` : `已把 ${ip} 加入黑名单，但现在没有网站开启防火墙，暂时不会拦截。请在「Nginx 防火墙 → 网站防护」里开启。`;
}
