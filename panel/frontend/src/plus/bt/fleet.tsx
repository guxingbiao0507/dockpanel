// 所有节点的负载：面板一次问遍每个在线节点（/plus/fleet/load），节点列表和首页共用。
// 节点几秒内没答复时，显示它上一次上报的数字（live 为 false）。
import { useEffect, useState } from "react";
import { api } from "../../api";

export interface NodeLoad {
  id: string;
  name: string;
  is_local: boolean;
  status: string;
  ip_address: string | null;
  live: boolean;
  cpu_cores: number | null;
  cpu_pct: number | null;
  mem_pct: number | null;
  mem_used_mb: number | null;
  mem_total_mb: number | null;
  disk_pct: number | null;
  disk_used_gb: number | null;
  disk_total_gb: number | null;
  /** 节点上每一块磁盘（不只是根分区）；节点代理太旧时没有 */
  disks?: { mount: string; fs: string; total_gb: number; used_gb: number; pct: number }[];
  /** 其中最满的一块 */
  disk_worst?: { mount: string; pct: number };
  uptime_secs: number | null;
  load1?: number;
  load5?: number;
  load15?: number;
  rx_rate?: number;
  tx_rate?: number;
  /** 最近一小时的 CPU，两分钟一格，没有采样的格子是 null */
  spark: (number | null)[];
}

/** 每隔几秒取一次；页面不在前台时不取。只给管理员用（接口只对管理员开放）。 */
export function useFleetLoad(enabled: boolean, everyMs = 10000): { nodes: Record<string, NodeLoad>; list: NodeLoad[]; error: string } {
  const [list, setList] = useState<NodeLoad[]>([]);
  const [error, setError] = useState("");
  useEffect(() => {
    if (!enabled) return;
    let alive = true;
    const tick = () => api.get<{ servers: NodeLoad[] }>("/plus/fleet/load")
      .then((d) => { if (alive) { setList(d.servers); setError(""); } })
      .catch((e) => { if (alive) setError(e instanceof Error ? e.message : String(e)); });
    void tick();
    const timer = window.setInterval(() => { if (!document.hidden) void tick(); }, everyMs);
    return () => { alive = false; window.clearInterval(timer); };
  }, [enabled, everyMs]);
  const nodes: Record<string, NodeLoad> = {};
  for (const n of list) nodes[n.id] = n;
  return { nodes, list, error };
}

/** 负载按核心数折算成百分比，和首页仪表、宝塔的口径一致 */
export const loadPct = (n: NodeLoad | undefined): number | null =>
  n && n.load1 !== undefined ? Math.min(100, (n.load1 / Math.max(1, n.cpu_cores || 1)) * 100) : null;

/** 列表上显示的磁盘：最满的那一块。数据盘往往比根分区先满，只看根分区会漏掉。 */
export function diskOf(n: NodeLoad | undefined): { pct: number | null; mount: string; title: string | undefined } {
  if (!n) return { pct: null, mount: "/", title: undefined };
  const title = n.disks?.length
    ? n.disks.map((d) => `${d.mount}  ${d.pct.toFixed(0)}%  ${d.used_gb.toFixed(0)} / ${d.total_gb.toFixed(0)} GB`).join("\n")
    : n.disk_total_gb ? `/  ${(n.disk_used_gb ?? 0).toFixed(0)} / ${n.disk_total_gb.toFixed(0)} GB` : undefined;
  return n.disk_worst ? { pct: n.disk_worst.pct, mount: n.disk_worst.mount, title } : { pct: n.disk_pct, mount: "/", title };
}

/** 节点是不是吃紧：负载、CPU、内存、任何一块磁盘到 90% */
export const isBusy = (n: NodeLoad): boolean =>
  n.status === "online" && [loadPct(n), n.cpu_pct, n.mem_pct, diskOf(n).pct].some((v) => v !== null && v !== undefined && v >= 90);

export function rate(bytesPerSec: number | undefined): string {
  if (bytesPerSec === undefined) return "-";
  if (bytesPerSec >= 1048576) return `${(bytesPerSec / 1048576).toFixed(1)} MB/s`;
  if (bytesPerSec >= 1024) return `${(bytesPerSec / 1024).toFixed(0)} KB/s`;
  return `${bytesPerSec} B/s`;
}

export const barColor = (p: number) => (p >= 90 ? "#c62828" : p >= 80 ? "#c2710c" : "#1f9d3d");

export function Bar({ pct, text }: { pct: number | null | undefined; text: string }) {
  if (pct === null || pct === undefined) return <span className="text-dark-300">{text}</span>;
  const p = Math.max(0, Math.min(100, pct));
  return (
    <span className="bt-bar" title={`${p.toFixed(0)}%`}>
      <span className="bt-bar-track"><span style={{ width: `${p}%`, background: barColor(p) }} /></span>
      <span>{text}</span>
    </span>
  );
}

/** 一小时 CPU 曲线。纵轴固定 0–100%，几台节点之间可以直接比高低。 */
export function Spark({ values, label }: { values: (number | null)[]; label: string }) {
  const W = 84, H = 22, PAD = 2;
  const known = values.filter((v): v is number => v !== null);
  if (known.length < 2) return <span className="text-dark-300" title={label}>-</span>;
  const x = (i: number) => PAD + (i * (W - PAD * 2)) / Math.max(1, values.length - 1);
  const y = (v: number) => H - PAD - (Math.max(0, Math.min(100, v)) * (H - PAD * 2)) / 100;
  // 中间缺采样的地方断开，不画成一条假的直线
  const runs: string[] = [];
  let run: string[] = [];
  values.forEach((v, i) => {
    if (v === null) { if (run.length > 1) runs.push(run.join(" ")); run = []; }
    else run.push(`${x(i).toFixed(1)},${y(v).toFixed(1)}`);
  });
  if (run.length > 1) runs.push(run.join(" "));
  let last = values.length - 1;
  while (last > 0 && values[last] === null) last--;
  const lastV = values[last] as number;
  const max = Math.max(...known);
  return (
    <svg width={W} height={H} viewBox={`0 0 ${W} ${H}`} role="img" aria-label={`${label}：最高 ${max.toFixed(0)}%，最近 ${lastV.toFixed(0)}%`} className="align-middle">
      <title>{`${label}：最高 ${max.toFixed(0)}%，最近 ${lastV.toFixed(0)}%`}</title>
      <line x1={PAD} x2={W - PAD} y1={H - PAD} y2={H - PAD} stroke="#e6e9ee" strokeWidth="1" />
      {runs.map((points, i) => <polyline key={i} points={points} fill="none" stroke="#4b6584" strokeWidth="1.5" strokeLinejoin="round" strokeLinecap="round" />)}
      <circle cx={x(last)} cy={y(lastV)} r="2.2" fill={barColor(lastV)} stroke="#fff" strokeWidth="1" />
    </svg>
  );
}

/** 数据盘告警线：根分区以外的磁盘用到这个百分比就发告警，降到它以下 5 个点自动结束。 */
export function DiskLine() {
  const [line, setLine] = useState<number | null>(null);
  const [draft, setDraft] = useState("");
  const [note, setNote] = useState("");
  useEffect(() => { api.get<{ disk_full_pct: number }>("/plus/fleet/settings").then((d) => { setLine(d.disk_full_pct); setDraft(String(d.disk_full_pct)); }).catch(() => {}); }, []);
  if (line === null) return null;
  const save = () => api.put<{ disk_full_pct: number }>("/plus/fleet/settings", { disk_full_pct: Number(draft) })
    .then((d) => { setLine(d.disk_full_pct); setDraft(String(d.disk_full_pct)); setNote("已保存"); })
    .catch((e) => setNote(e instanceof Error ? e.message : String(e)));
  return (
    <div className="mt-3 flex flex-wrap items-center gap-2 text-sm text-dark-200">
      <span>数据盘告警线：根分区以外的磁盘用到</span>
      <input type="number" min={50} max={99} value={draft} onChange={(e) => { setDraft(e.target.value); setNote(""); }} className="bt-input" style={{ width: 72 }} aria-label="数据盘告警线（百分比）" />
      <span>% 发告警，降到 {Math.max(1, (Number(draft) || line) - 5)}% 以下自动结束。</span>
      {Number(draft) !== line && <button type="button" className="bt-link" onClick={() => { void save(); }}>保存</button>}
      {note && <span className="text-dark-300">{note}</span>}
    </div>
  );
}
