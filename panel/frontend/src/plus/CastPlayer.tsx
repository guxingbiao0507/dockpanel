// 回放一段终端录像（asciicast v2：第一行是头，之后每行一个事件 [秒, 类型, 内容]）。
// 「o」是屏幕输出，「r」是窗口改了大小。长时间没有输出的空档压到 2 秒，可以关掉。
import { useEffect, useMemo, useRef, useState } from "react";
import { Terminal as XTerm } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import { Btn, Notice, errText } from "./ui";

interface Event { at: number; kind: string; data: string }
export interface Cast { cols: number; rows: number; title: string; started: number; events: Event[]; bad: number }

/** 把录像文件解析出来；坏掉的行跳过并计数（面板写到一半被重启时，最后一行可能不完整）。 */
export function parseCast(text: string): Cast {
  const lines = text.split("\n").filter((l) => l.trim());
  let head: Record<string, unknown> = {};
  try { head = JSON.parse(lines[0] || "{}"); } catch { /* 没有头就按默认大小放 */ }
  const events: Event[] = [];
  let bad = 0;
  for (const line of lines.slice(1)) {
    try {
      const e = JSON.parse(line);
      if (Array.isArray(e) && typeof e[0] === "number" && typeof e[2] === "string") events.push({ at: e[0], kind: String(e[1]), data: e[2] });
      else bad++;
    } catch { bad++; }
  }
  const num = (v: unknown, d: number, lo: number, hi: number) => (typeof v === "number" && v >= lo && v <= hi ? Math.floor(v) : d);
  return { cols: num(head.width, 80, 20, 500), rows: num(head.height, 24, 5, 200), title: typeof head.title === "string" ? head.title : "", started: num(head.timestamp, 0, 0, 1e11), events, bad };
}

/** 每个事件在回放时间轴上的位置：把超过 cap 秒的空档压成 cap 秒。 */
export function timeline(events: Event[], cap: number | null): number[] {
  const out: number[] = [];
  let shown = 0, prev = 0;
  for (const e of events) {
    const gap = Math.max(0, e.at - prev);
    shown += cap === null ? gap : Math.min(gap, cap);
    prev = e.at;
    out.push(shown);
  }
  return out;
}

const clock = (s: number) => `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(Math.floor(s % 60)).padStart(2, "0")}`;
const SPEEDS = [1, 2, 4, 8];

export default function CastPlayer({ url, name }: { url: string; name: string }) {
  const box = useRef<HTMLDivElement>(null);
  const term = useRef<XTerm | null>(null);
  const [cast, setCast] = useState<Cast | null>(null);
  const [text, setText] = useState("");
  const [error, setError] = useState("");
  const [playing, setPlaying] = useState(false);
  const [speed, setSpeed] = useState(1);
  const [skipIdle, setSkipIdle] = useState(true);
  const [pos, setPos] = useState(0);
  // 回放进度放 ref：定时器里要读到最新的，不能等渲染
  const at = useRef({ index: 0, time: 0 });

  useEffect(() => {
    let gone = false;
    setCast(null);
    setError("");
    fetch(url, { credentials: "same-origin", headers: { "X-Requested-With": "DockPanel" } })
      .then(async (r) => {
        if (!r.ok) throw new Error((await r.json().catch(() => ({})))?.error || `HTTP ${r.status}`);
        return r.text();
      })
      .then((body) => { if (!gone) { setText(body); setCast(parseCast(body)); } })
      .catch((e) => { if (!gone) setError(errText(e)); });
    return () => { gone = true; };
  }, [url]);

  const times = useMemo(() => (cast ? timeline(cast.events, skipIdle ? 2 : null) : []), [cast, skipIdle]);
  const total = times.length ? times[times.length - 1] : 0;

  useEffect(() => {
    if (!cast || !box.current) return;
    const x = new XTerm({ cols: cast.cols, rows: cast.rows, disableStdin: true, cursorBlink: false, fontSize: 13, lineHeight: 1.2, scrollback: 5000, convertEol: false,
      fontFamily: "'JetBrains Mono', ui-monospace, 'Cascadia Code', 'Source Code Pro', Menlo, monospace",
      theme: { background: "#1d2026", foreground: "#d8dce3", cursor: "#3ecf63" } });
    x.open(box.current);
    term.current = x;
    at.current = { index: 0, time: 0 };
    setPos(0);
    setPlaying(cast.events.length > 0);
    return () => { x.dispose(); term.current = null; };
  }, [cast]);

  const apply = (x: XTerm, e: Event) => {
    if (e.kind === "o") x.write(e.data);
    else if (e.kind === "r") {
      const m = /^(\d+)x(\d+)$/.exec(e.data);
      if (m) x.resize(Math.min(500, Math.max(20, +m[1])), Math.min(200, Math.max(5, +m[2])));
    }
  };

  /** 跳到时间轴上的某一刻：清屏后把那之前的内容一口气写出来 */
  const seek = (to: number) => {
    const x = term.current;
    if (!x || !cast) return;
    x.reset();
    x.resize(cast.cols, cast.rows);
    let i = 0;
    while (i < cast.events.length && times[i] <= to) apply(x, cast.events[i++]);
    at.current = { index: i, time: to };
    setPos(to);
  };

  useEffect(() => {
    if (!playing || !cast) return;
    let timer = 0;
    let last = performance.now();
    const step = () => {
      const x = term.current;
      if (!x) return;
      const now = performance.now();
      at.current.time += ((now - last) / 1000) * speed;
      last = now;
      let i = at.current.index;
      while (i < cast.events.length && times[i] <= at.current.time) apply(x, cast.events[i++]);
      at.current.index = i;
      setPos(Math.min(at.current.time, total));
      if (i >= cast.events.length) { setPlaying(false); return; }
      timer = window.setTimeout(step, 40);
    };
    timer = window.setTimeout(step, 0);
    return () => window.clearTimeout(timer);
  }, [playing, speed, cast, times, total]);

  const download = () => {
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([text], { type: "application/x-asciicast" }));
    a.download = name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  };

  if (error) return <Notice kind="error">{error}</Notice>;
  if (!cast) return <p className="text-dark-300">正在读取录像…</p>;
  const ended = at.current.index >= cast.events.length;
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <Btn onClick={() => { if (ended) seek(0); setPlaying(!playing || ended); }} disabled={!cast.events.length}>{playing ? "暂停" : ended ? "重新播放" : "播放"}</Btn>
        <span className="font-mono text-sm text-dark-200 whitespace-nowrap" data-no-i18n>{clock(pos)} / {clock(total)}</span>
        <input type="range" className="flex-1 min-w-[10rem] accent-rust-500" min={0} max={Math.max(total, 0.001)} step="any" value={pos} aria-label="回放进度"
          onChange={(e) => seek(+e.target.value)} />
        <label className="text-sm text-dark-200 whitespace-nowrap">速度 <select className="bt-input !w-auto inline-block px-2 py-1 bg-dark-900 border border-dark-600 rounded" value={speed} onChange={(e) => setSpeed(+e.target.value)}>{SPEEDS.map((v) => <option key={v} value={v}>{v} 倍</option>)}</select></label>
        <label className="flex items-center gap-1 text-sm text-dark-200 whitespace-nowrap cursor-pointer"><input type="checkbox" className="accent-rust-500" checked={skipIdle} onChange={(e) => { setSkipIdle(e.target.checked); at.current = { index: 0, time: 0 }; term.current?.reset(); setPos(0); }} />跳过空闲</label>
        <Btn kind="ghost" onClick={download}>下载 .cast</Btn>
      </div>
      <div className="overflow-auto rounded" style={{ background: "#1d2026", padding: 8, maxHeight: "60vh" }}><div ref={box} data-no-i18n /></div>
      <p className="text-xs text-dark-300">
        {cast.title && <span data-no-i18n>{cast.title} · </span>}窗口 {cast.cols}×{cast.rows} · {cast.events.length} 段输出{cast.bad > 0 && ` · 有 ${cast.bad} 行损坏已跳过`}。录像只有屏幕上显示过的内容；下载的文件可以用 asciinema 播放。
      </p>
    </div>
  );
}
