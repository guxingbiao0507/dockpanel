import { useEffect, useState } from "react";
import { api } from "../../api";
import ConfirmDialog from "../../components/ConfirmDialog";
import { useServer } from "../../context/ServerContext";
import { Badge, Btn, Card, Field, Notice, Page, Toggle, errText, inputCls, monoCls, useLoad } from "../ui";

interface Job { id: string; name: string; schedule: string; kind: string; script: string; url: string; user: string; timeout_secs: number; enabled: boolean; keep_runs: number }
interface Run { start_ms: number; duration_ms: number; exit_code: number; status: string; log: string; tail: string }
interface Row { job: Job; next: string; running: boolean; last: Run | null }

const blank = (): Job => ({ id: "", name: "", schedule: "0 3 * * *", kind: "shell", script: "", url: "", user: "root", timeout_secs: 3600, enabled: true, keep_runs: 30 });
const QUICK: [string, string][] = [["每 5 分钟", "*/5 * * * *"], ["每小时", "0 * * * *"], ["每天 3 点", "0 3 * * *"], ["每周一 4 点", "0 4 * * 1"], ["每月 1 号 2 点", "0 2 1 * *"]];
const when = (ms: number) => new Date(ms).toLocaleString("zh-CN", { hour12: false });
const tone = (s: string) => (s === "ok" ? "ok" : s === "timeout" ? "warn" : "bad");
const word = (s: string) => (s === "ok" ? "成功" : s === "timeout" ? "超时" : "失败");

export default function PlusCron() {
  const { activeServerId } = useServer();
  const list = useLoad(() => api.get<{ jobs: Row[] }>("/plus/cron"), [activeServerId]);
  const [edit, setEdit] = useState<Job | null>(null);
  const [next, setNext] = useState<string[]>([]);
  const [checkErr, setCheckErr] = useState("");
  const [error, setError] = useState("");
  const [msg, setMsg] = useState("");
  const [removing, setRemoving] = useState<Job | null>(null);
  const [hist, setHist] = useState<{ job: Job; runs: Run[]; log?: { file: string; text: string } } | null>(null);

  // A run started here (or by the timer) finishes on its own: keep asking until it has.
  const running = list.data?.jobs.some((j) => j.running);
  useEffect(() => {
    if (!running) return;
    const t = setInterval(() => { void list.reload(); }, 2000);
    return () => clearInterval(t);
  }, [running]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!edit) return;
    const t = setTimeout(() => {
      api.post<{ next: string[] }>("/plus/cron/check", { schedule: edit.schedule })
        .then((r) => { setNext(r.next); setCheckErr(""); })
        .catch((e) => { setNext([]); setCheckErr(errText(e)); });
    }, 300);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [edit?.schedule]);

  const act = async (fn: () => Promise<unknown>, done: string) => {
    setError(""); setMsg("");
    try { await fn(); setMsg(done); await list.reload(); return true; } catch (e) { setError(errText(e)); return false; }
  };
  const save = async () => {
    if (!edit) return;
    const ok = await act(() => (edit.id ? api.put(`/plus/cron/${edit.id}`, edit) : api.post("/plus/cron", edit)), "任务已保存。");
    if (ok) setEdit(null);
  };
  const openHist = (job: Job) => api.get<{ runs: Run[] }>(`/plus/cron/${job.id}/history`).then((r) => setHist({ job, runs: r.runs })).catch((e) => setError(errText(e)));
  const openLog = (file: string) => hist && api.get<{ text: string }>(`/plus/cron/${hist.job.id}/log?file=${encodeURIComponent(file)}`).then((r) => setHist({ ...hist, log: { file, text: r.text } })).catch((e) => setError(errText(e)));
  // 没能运行起来的那次没有日志文件，原因就在记录里
  const openRun = (r: Run) => (r.log ? openLog(r.log) : hist && setHist({ ...hist, log: { file: "", text: r.tail } }));

  return (
    <Page title="计划任务" subtitle="服务器级的定时任务：以 root 或指定用户运行脚本、定时访问 URL。每次执行都有日志、超时保护，失败状态一目了然。"
      actions={<Btn onClick={() => { setEdit(blank()); setMsg(""); }}>添加任务</Btn>}>
      {(error || list.error) && <Notice kind="error">{error || list.error}</Notice>}
      {msg && <Notice kind="ok">{msg}</Notice>}

      {edit && (
        <Card dialog={() => setEdit(null)} title={edit.id ? "编辑任务" : "添加任务"} actions={<><Btn kind="ghost" onClick={() => setEdit(null)}>取消</Btn><Btn onClick={save}>保存</Btn></>}>
          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            <Field label="任务名称"><input className={inputCls} value={edit.name} onChange={(e) => setEdit({ ...edit, name: e.target.value })} /></Field>
            <Field label="任务类型">
              <select className={inputCls} value={edit.kind} onChange={(e) => setEdit({ ...edit, kind: e.target.value })}>
                <option value="shell">Shell 脚本</option><option value="url">访问 URL</option>
              </select>
            </Field>
            <Field label="运行用户"><input className={monoCls} value={edit.user} disabled={edit.kind === "url"} onChange={(e) => setEdit({ ...edit, user: e.target.value })} /></Field>
            <Field label="执行周期" hint="分 时 日 月 周">
              <input className={monoCls} value={edit.schedule} onChange={(e) => setEdit({ ...edit, schedule: e.target.value })} />
            </Field>
            <Field label="超时（秒）"><input type="number" min={5} className={inputCls} value={edit.timeout_secs} onChange={(e) => setEdit({ ...edit, timeout_secs: +e.target.value || 3600 })} /></Field>
            <Field label="保留日志份数"><input type="number" min={1} className={inputCls} value={edit.keep_runs} onChange={(e) => setEdit({ ...edit, keep_runs: +e.target.value || 30 })} /></Field>
          </div>
          <div className="flex flex-wrap items-center gap-2 text-xs">
            {QUICK.map(([label, expr]) => <button key={expr} className="px-2 py-1 rounded border border-dark-600 text-dark-100 hover:bg-dark-700" onClick={() => setEdit({ ...edit, schedule: expr })}>{label}</button>)}
            {checkErr ? <span className="text-danger-400">{checkErr}</span> : next.length > 0 && <span className="text-dark-300" data-no-i18n>接下来：{next.join("　")}</span>}
          </div>
          {edit.kind === "shell"
            ? <Field label="脚本内容"><textarea className={monoCls} rows={10} spellCheck={false} value={edit.script} onChange={(e) => setEdit({ ...edit, script: e.target.value })} placeholder={"#!/bin/bash\n"} /></Field>
            : <Field label="访问地址"><input className={monoCls} value={edit.url} onChange={(e) => setEdit({ ...edit, url: e.target.value })} placeholder="https://example.com/cron.php" /></Field>}
          <Toggle checked={edit.enabled} onChange={(v) => setEdit({ ...edit, enabled: v })} label="启用" />
        </Card>
      )}

      <Card>
        <table className="w-full min-w-[36rem] text-sm [&_th]:pr-4 [&_td]:pr-4 [&_th:last-child]:pr-0 [&_td:last-child]:pr-0">
          <thead><tr className="text-left text-dark-300 border-b border-dark-600"><th className="py-2">任务</th><th>周期</th><th>下次执行</th><th>上次结果</th><th className="text-right">操作</th></tr></thead>
          <tbody>
            {(list.data?.jobs ?? []).map(({ job, next: n, running, last }) => (
              <tr key={job.id} className="border-b border-dark-700">
                <td className="py-3"><div className="text-dark-50">{job.name}</div><div className="text-dark-400 text-xs">{job.kind === "url" ? "访问 URL" : `Shell · ${job.user}`}</div></td>
                <td className="font-mono text-dark-100 whitespace-nowrap" data-no-i18n>{job.schedule}</td>
                <td className="text-dark-200 text-xs" data-no-i18n>{job.enabled ? n || "—" : <Badge tone="mute">已停用</Badge>}</td>
                <td>{running ? <Badge tone="warn">执行中</Badge> : last ? <span title={last.tail}><Badge tone={tone(last.status)}>{word(last.status)}</Badge> <span className="text-dark-400 text-xs" data-no-i18n>{when(last.start_ms)} · {(last.duration_ms / 1000).toFixed(1)}s</span></span> : <span className="text-dark-400">尚未执行</span>}</td>
                <td className="text-right space-x-3 whitespace-nowrap">
                  <button className="text-rust-400 hover:underline" onClick={() => act(() => api.post(`/plus/cron/${job.id}/run`), "已开始执行。")}>执行</button>
                  <button className="text-rust-400 hover:underline" onClick={() => openHist(job)}>日志</button>
                  <button className="text-rust-400 hover:underline" onClick={() => { setEdit(job); setMsg(""); }}>编辑</button>
                  <button className="text-danger-400 hover:underline" onClick={() => setRemoving(job)}>删除</button>
                </td>
              </tr>
            ))}
            {list.data?.jobs.length === 0 && <tr><td colSpan={5} className="py-6 text-center text-dark-300">还没有计划任务</td></tr>}
          </tbody>
        </table>
      </Card>

      {hist && (
        <Card dialog={() => setHist(null)} title={`执行记录 · ${hist.job.name}`} actions={<Btn kind="ghost" onClick={() => setHist(null)}>关闭</Btn>}>
          {hist.runs.length === 0 && <p className="text-dark-300 text-sm">还没有执行记录。</p>}
          <div className="flex flex-wrap gap-2">
            {hist.runs.map((r) => (
              <button key={r.start_ms} onClick={() => openRun(r)} className={`px-2 py-1 rounded border text-xs ${hist.log?.file === r.log ? "border-rust-500" : "border-dark-600"} hover:bg-dark-700`} data-no-i18n>
                <Badge tone={tone(r.status)}>{word(r.status)}</Badge> <span className="text-dark-100">{when(r.start_ms)}</span> <span className="text-dark-400">退出码 {r.exit_code}</span>
              </button>
            ))}
          </div>
          {hist.log && <pre className="bg-dark-900 border border-dark-600 rounded-lg p-4 text-xs text-dark-100 overflow-auto max-h-96">{hist.log.text || "（无输出）"}</pre>}
        </Card>
      )}
      {removing && <ConfirmDialog label={`删除任务「${removing.name}」？它的执行日志也会一并删除。`} confirmLabel="删除" onCancel={() => setRemoving(null)}
        onConfirm={() => { const j = removing; setRemoving(null); void act(() => api.delete(`/plus/cron/${j.id}`), "任务已删除。"); }} />}
    </Page>
  );
}
