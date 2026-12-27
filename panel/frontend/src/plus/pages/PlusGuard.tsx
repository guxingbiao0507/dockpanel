import { useState } from "react";
import { api } from "../../api";
import ConfirmDialog from "../../components/ConfirmDialog";
import { useServer } from "../../context/ServerContext";
import { Badge, Btn, Card, Field, Notice, Page, Toggle, errText, inputCls, monoCls, useLoad } from "../ui";
import ParsedInput from "../ParsedInput";
import { LINES } from "../listText";

interface Guard { id: string; name: string; command: string; cwd: string; user: string; env: string[]; enabled: boolean; restart_secs: number; max_restarts: number; memory_mb: number }
interface State { active: string; sub: string; pid: number; restarts: number; since: string; memory_bytes: number; result: string }
interface Row { guard: Guard; state: State }

const blank = (): Guard => ({ id: "", name: "", command: "", cwd: "", user: "root", env: [], enabled: true, restart_secs: 3, max_restarts: 0, memory_mb: 0 });

function stateBadge(g: Guard, s: State) {
  if (!g.enabled) return <Badge tone="mute">已停用</Badge>;
  if (s.active === "active") return <Badge tone="ok">运行中</Badge>;
  if (s.active === "activating") return <Badge tone="warn">反复重启中</Badge>;
  if (s.active === "failed") return <Badge tone="bad">已放弃重启</Badge>;
  return <Badge tone="mute">已停止</Badge>;
}

export default function PlusGuard() {
  const { activeServerId } = useServer();
  const list = useLoad(() => api.get<{ guards: Row[] }>("/plus/guard"), [activeServerId]);
  const [edit, setEdit] = useState<Guard | null>(null);
  const [error, setError] = useState("");
  const [msg, setMsg] = useState("");
  const [busy, setBusy] = useState("");
  const [removing, setRemoving] = useState<Guard | null>(null);
  const [log, setLog] = useState<{ name: string; text: string } | null>(null);

  const act = async (key: string, fn: () => Promise<unknown>, done: string) => {
    setBusy(key); setError(""); setMsg("");
    try { await fn(); setMsg(done); await list.reload(); return true; } catch (e) { setError(errText(e)); return false; } finally { setBusy(""); }
  };

  return (
    <Page title="进程守护" subtitle="让一条命令常驻运行（Java Jar、Node 应用、队列消费者……），退出后自动拉起，开机自启。"
      actions={<Btn onClick={() => { setEdit(blank()); setMsg(""); }}>添加守护进程</Btn>}>
      {(error || list.error) && <Notice kind="error">{error || list.error}</Notice>}
      {msg && <Notice kind="ok">{msg}</Notice>}

      {edit && (
        <Card dialog={() => setEdit(null)} title={edit.id ? "编辑守护进程" : "添加守护进程"} actions={<><Btn kind="ghost" onClick={() => setEdit(null)}>取消</Btn>
          <Btn disabled={busy === "save"} onClick={async () => { if (await act("save", () => (edit.id ? api.put(`/plus/guard/${edit.id}`, edit) : api.post("/plus/guard", edit)), "已保存。")) setEdit(null); }}>保存</Btn></>}>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <Field label="名称"><input className={inputCls} value={edit.name} onChange={(e) => setEdit({ ...edit, name: e.target.value })} /></Field>
            <Field label="运行用户"><input className={monoCls} value={edit.user} onChange={(e) => setEdit({ ...edit, user: e.target.value.trim() })} /></Field>
          </div>
          <Field label="启动命令" hint="需要在前台运行（不要加 & 或 nohup）。例如：java -Xmx512m -jar /www/app/app.jar"><input className={monoCls} value={edit.command} onChange={(e) => setEdit({ ...edit, command: e.target.value })} /></Field>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <Field label="运行目录" hint="留空为根目录"><input className={monoCls} value={edit.cwd} onChange={(e) => setEdit({ ...edit, cwd: e.target.value.trim() })} /></Field>
            <Field label="环境变量" hint="每行一个 KEY=value"><ParsedInput className={monoCls} rows={3} shape={LINES} value={edit.env} onChange={(v) => setEdit({ ...edit, env: v })} /></Field>
            <Field label="退出后几秒重启"><input type="number" min={1} className={inputCls} value={edit.restart_secs} onChange={(e) => setEdit({ ...edit, restart_secs: +e.target.value || 3 })} /></Field>
            <Field label="十分钟内最多重启次数" hint="0 = 一直重试"><input type="number" min={0} className={inputCls} value={edit.max_restarts} onChange={(e) => setEdit({ ...edit, max_restarts: +e.target.value || 0 })} /></Field>
            <Field label="内存上限（MB）" hint="0 = 不限制；超过会被系统结束并重启"><input type="number" min={0} className={inputCls} value={edit.memory_mb} onChange={(e) => setEdit({ ...edit, memory_mb: +e.target.value || 0 })} /></Field>
            <div className="flex items-end pb-2"><Toggle checked={edit.enabled} onChange={(v) => setEdit({ ...edit, enabled: v })} label="启用（开机自启）" /></div>
          </div>
        </Card>
      )}

      <Card>
        <table className="w-full min-w-[36rem] text-sm [&_th]:pr-4 [&_td]:pr-4 [&_th:last-child]:pr-0 [&_td:last-child]:pr-0">
          <thead><tr className="text-left text-dark-300 border-b border-dark-600"><th className="py-2">名称</th><th>命令</th><th>状态</th><th>重启次数</th><th>内存</th><th className="text-right">操作</th></tr></thead>
          <tbody>
            {(list.data?.guards ?? []).map(({ guard: g, state: s }) => (
              <tr key={g.id} className="border-b border-dark-700">
                <td className="py-3 text-dark-50">{g.name}<div className="text-xs text-dark-400" data-no-i18n>{g.user}</div></td>
                <td className="font-mono text-xs text-dark-200 max-w-md truncate" title={g.command} data-no-i18n>{g.command}</td>
                <td>{stateBadge(g, s)}{s.pid > 0 && <span className="ml-2 text-xs text-dark-400" data-no-i18n>PID {s.pid}</span>}</td>
                <td className="text-dark-200" data-no-i18n>{s.restarts}</td>
                <td className="text-dark-200" data-no-i18n>{s.memory_bytes > 0 && s.memory_bytes < 2 ** 60 ? (s.memory_bytes / 1048576).toFixed(0) + " MB" : "—"}</td>
                <td className="text-right space-x-3 whitespace-nowrap">
                  <button className="text-rust-400 hover:underline" disabled={!!busy} onClick={() => act("a" + g.id, () => api.post(`/plus/guard/${g.id}/restart`), "已重启。")}>重启</button>
                  {s.active === "active" || s.active === "activating"
                    ? <button className="text-rust-400 hover:underline" disabled={!!busy} onClick={() => act("a" + g.id, () => api.post(`/plus/guard/${g.id}/stop`), "已停止。")}>停止</button>
                    : <button className="text-rust-400 hover:underline" disabled={!!busy} onClick={() => act("a" + g.id, () => api.post(`/plus/guard/${g.id}/start`), "已启动。")}>启动</button>}
                  <button className="text-rust-400 hover:underline" onClick={() => api.get<{ log: string }>(`/plus/guard/${g.id}/log`).then((r) => setLog({ name: g.name, text: r.log })).catch((e) => setError(errText(e)))}>日志</button>
                  <button className="text-rust-400 hover:underline" onClick={() => { setEdit(g); setMsg(""); }}>编辑</button>
                  <button className="text-danger-400 hover:underline" onClick={() => setRemoving(g)}>删除</button>
                </td>
              </tr>
            ))}
            {list.data?.guards.length === 0 && <tr><td colSpan={6} className="py-6 text-center text-dark-300">还没有守护进程</td></tr>}
          </tbody>
        </table>
      </Card>
      {log && <Card dialog={() => setLog(null)} title={`输出日志 · ${log.name}`} actions={<Btn kind="ghost" onClick={() => setLog(null)}>关闭</Btn>}>
        <pre className="bg-dark-900 border border-dark-600 rounded-lg p-3 text-xs text-dark-100 font-mono max-h-96 overflow-auto whitespace-pre-wrap" data-no-i18n>{log.text || "（暂无输出）"}</pre>
      </Card>}
      {removing && <ConfirmDialog label={`删除守护进程「${removing.name}」？进程会被停止，日志一并删除。`} confirmLabel="删除" onCancel={() => setRemoving(null)}
        onConfirm={() => { const g = removing; setRemoving(null); void act("rm", () => api.delete(`/plus/guard/${g.id}`), "已删除。"); }} />}
    </Page>
  );
}
