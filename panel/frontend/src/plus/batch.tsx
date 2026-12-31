// 批量执行和应用发布共用的部分：挑节点、一次执行在各节点上的结果。
import { useEffect, useState } from "react";
import { api } from "../api";
import { Badge, Btn, errText } from "./ui";

export interface Node { id: string; name: string; is_local: boolean; status: string }
export interface Result { seq: number; server_id: string; name: string; status: string; exit_code: number | null; output: string; ms: number; finished_at: string | null }
export interface Run {
  id: string; by: string; kind: string; title: string; script: string; file_path: string; file_size: number; file_sha256: string;
  mode: string; stop_on_fail: boolean; timeout_secs: number; status: string; created_at: string; finished_at: string | null; results: Result[];
}
export interface RunRow { id: string; by: string; kind: string; title: string; mode: string; status: string; created_at: string; finished_at: string | null; nodes: number; ok: number }

export const when = (iso: string | null) => (iso ? new Date(iso).toLocaleString("zh-CN", { hour12: false }) : "-");
export const table = "w-full text-sm";
export const th = "text-left font-medium px-3 py-2 border-b border-dark-600 text-dark-200 whitespace-nowrap";
export const td = "px-3 py-2 border-b border-dark-700 align-top";
export const pre = "text-xs font-mono p-3 rounded bg-dark-900/40 border border-dark-600 overflow-x-auto whitespace-pre-wrap break-all";

type Tone = "ok" | "bad" | "warn" | "mute";
const NODE: Record<string, [string, Tone]> = {
  pending: ["等待", "mute"], running: ["执行中", "warn"], ok: ["成功", "ok"], fail: ["失败", "bad"], timeout: ["超时", "bad"],
  unreachable: ["连不上", "bad"], skipped: ["没有执行", "mute"], stopped: ["已停止", "warn"], interrupted: ["被打断", "warn"],
};
const RUN: Record<string, [string, Tone]> = { running: ["执行中", "warn"], ok: ["全部成功", "ok"], partial: ["部分失败", "warn"], fail: ["失败", "bad"], stopped: ["已停止", "warn"], interrupted: ["被打断", "warn"] };
export function NodeStatus({ status }: { status: string }) { const [text, tone] = NODE[status] ?? [status, "mute"]; return <Badge tone={tone}>{text}</Badge>; }
export function RunStatus({ status }: { status: string }) { const [text, tone] = RUN[status] ?? [status, "mute"]; return <Badge tone={tone}>{text}</Badge>; }

/** 勾选节点。order 给了的话只列这些节点（应用自己的节点）。 */
export function NodePicker({ nodes, value, onChange, only }: { nodes: Node[]; value: string[]; onChange: (ids: string[]) => void; only?: string[] }) {
  const list = only ? nodes.filter((n) => only.includes(n.id)) : nodes;
  const toggle = (id: string) => onChange(value.includes(id) ? value.filter((x) => x !== id) : [...value, id]);
  return (
    <div>
      <div className="flex flex-wrap gap-2 mb-2 text-sm">
        <button type="button" className="underline text-dark-200" onClick={() => onChange(list.map((n) => n.id))}>全选</button>
        <button type="button" className="underline text-dark-200" onClick={() => onChange(list.filter((n) => n.status === "online").map((n) => n.id))}>只选在线的</button>
        <button type="button" className="underline text-dark-200" onClick={() => onChange([])}>清空</button>
        <span className="text-dark-300">已选 {value.filter((v) => list.some((n) => n.id === v)).length} / {list.length} 台</span>
      </div>
      <div className="flex flex-wrap gap-x-5 gap-y-2">
        {list.map((n) => (
          <label key={n.id} className="flex items-center gap-1.5 text-sm cursor-pointer">
            <input type="checkbox" checked={value.includes(n.id)} onChange={() => toggle(n.id)} />
            <span>{n.name}</span>
            {n.is_local && <Badge tone="mute">本机</Badge>}
            {n.status !== "online" && <Badge tone="warn">离线</Badge>}
          </label>
        ))}
        {list.length === 0 && <span className="text-sm text-dark-300">没有节点。</span>}
      </div>
    </div>
  );
}

/** 一次执行：每台节点一行，执行中每两秒刷新一次；已经结束的节点，输出只取一次。 */
export function RunView({ id, onDone, onRetry }: { id: string; onDone?: () => void; onRetry?: (id: string) => void }) {
  const [run, setRun] = useState<Run | null>(null);
  const [error, setError] = useState("");
  const [open, setOpen] = useState<string[]>([]);
  const [stopping, setStopping] = useState(false);
  useEffect(() => {
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const outputs = new Map<number, string>();
    const load = async () => {
      try {
        const have = [...outputs.keys()].join(",");
        const r = await api.get<Omit<Run, "results"> & { results: (Omit<Result, "output"> & { output: string | null })[] }>(`/plus/batch/runs/${id}${have ? `?have=${have}` : ""}`);
        if (!live) return;
        const results = r.results.map((x) => {
          const output = x.output ?? outputs.get(x.seq) ?? "";
          if (x.finished_at) outputs.set(x.seq, output);
          return { ...x, output };
        });
        setRun({ ...r, results }); setError("");
        if (r.finished_at) { onDone?.(); return; }
      } catch (e) { if (live) setError(errText(e)); }
      if (live) timer = setTimeout(() => { void load(); }, 2000);
    };
    setRun(null); setOpen([]); setStopping(false);
    void load();
    return () => { live = false; if (timer) clearTimeout(timer); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);
  if (error && !run) return <div className="text-sm text-danger-400">{error}</div>;
  if (!run) return <div className="text-sm text-dark-300">读取中…</div>;
  const stop = async () => {
    if (!window.confirm("停止这一批？正在执行的命令会被终止，还没轮到的节点不再执行。已经做完的改动不会撤销。")) return;
    setStopping(true);
    try { await api.post(`/plus/batch/runs/${id}/stop`, {}); setError(""); } catch (e) { setStopping(false); setError(errText(e)); }
  };
  const failed = run.results.filter((r) => r.status !== "ok").length;
  return (
    <div>
      <div className="flex flex-wrap items-center gap-3 text-sm mb-3">
        <RunStatus status={run.status} />
        <span>{run.title}</span>
        <span className="text-dark-300">{run.by || "推送触发"} · {when(run.created_at)} · {run.mode === "serial" ? `逐台执行${run.stop_on_fail ? "，失败就停" : ""}` : "同时执行"}</span>
        {!run.finished_at && <Btn kind="danger" disabled={stopping} onClick={() => { void stop(); }}>{stopping ? "正在停止…" : "停止"}</Btn>}
        {onRetry && run.kind === "command" && run.finished_at && failed > 0 && <Btn kind="ghost" onClick={() => onRetry(run.id)}>在失败的 {failed} 台上重试</Btn>}
      </div>
      {error && <div className="text-sm text-danger-400 mb-3">{error}</div>}
      {run.kind === "command" ? <pre className={`${pre} mb-3`} style={{ maxHeight: 160 }}>{run.script}</pre>
        : <div className="text-sm text-dark-200 mb-3">文件放到 <code>{run.file_path}</code>，{run.file_size} 字节，SHA-256 <code className="break-all">{run.file_sha256}</code></div>}
      <div className="overflow-x-auto"><table className={table} style={{ minWidth: 760 }}>
        <thead><tr><th className={th}>节点</th><th className={th}>结果</th><th className={th}>退出码</th><th className={th}>用时</th><th className={th} style={{ width: "55%" }}>输出</th></tr></thead>
        <tbody>{run.results.map((r) => {
          const lines = r.output.split("\n");
          const long = lines.length > 6 || r.output.length > 600;
          const shown = open.includes(r.server_id) || !long ? r.output : `${lines.slice(-6).join("\n").slice(-600)}`;
          return (
            <tr key={r.server_id}>
              <td className={`${td} whitespace-nowrap`}>{r.name}</td>
              <td className={td}><NodeStatus status={r.status} /></td>
              <td className={td}>{r.exit_code ?? "-"}</td>
              <td className={`${td} whitespace-nowrap`}>{r.finished_at ? (r.ms >= 1000 ? `${(r.ms / 1000).toFixed(1)} 秒` : `${r.ms} 毫秒`) : "-"}</td>
              <td className={td}>
                {r.output ? <pre className={pre} style={{ maxHeight: open.includes(r.server_id) ? 480 : undefined, overflowY: "auto" }}>{shown}</pre> : <span className="text-dark-300">{r.finished_at ? "没有输出" : ""}</span>}
                {long && <button type="button" className="underline text-xs text-dark-200 mt-1" onClick={() => setOpen(open.includes(r.server_id) ? open.filter((x) => x !== r.server_id) : [...open, r.server_id])}>{open.includes(r.server_id) ? "只看结尾" : "看全部（节点最多传回 2 万字）"}</button>}
              </td>
            </tr>
          );
        })}</tbody>
      </table></div>
    </div>
  );
}

/** 把选中的文件读成 base64（面板和节点之间用 JSON 传）。 */
export function readBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error("读不了这个文件"));
    reader.onload = () => { const s = String(reader.result); resolve(s.slice(s.indexOf(",") + 1)); };
    reader.readAsDataURL(file);
  });
}
