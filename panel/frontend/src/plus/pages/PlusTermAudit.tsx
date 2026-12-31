// 终端审计：谁在什么时候、从哪里、连了哪台节点的 root 终端，敲了哪些命令，屏幕上出现过什么（可回放）。
// 节点终端都经面板中转，记录和录像存在面板这台机器上；网站终端由节点代理自己录，只有本机有。
import { useState } from "react";
import { api } from "../../api";
import { useServer } from "../../context/ServerContext";
import CastPlayer from "../CastPlayer";
import { Badge, Btn, Card, Field, Notice, Page, errText, inputCls, useLoad } from "../ui";

interface Session {
  id: string; email: string; server_id: string | null; server_name: string; client_ip: string;
  started_at: string; ended_at: string | null; ended_by: string; bytes_out: number; commands: number; recorded: boolean; cast_bytes: number;
}
interface Command { at_ms: number; line: string }
interface Recording { file: string; size: number; title: string | null; timestamp: number | null }
interface Settings { keep_days: number; max_mb: number; recording: boolean; used_bytes: number; sessions: number; dir: string }

const PAGE = 50;
const table = "w-full min-w-[52rem] text-sm [&_th]:pr-4 [&_td]:pr-4 [&_th:last-child]:pr-0 [&_td:last-child]:pr-0";
const when = (iso: string | number) => new Date(typeof iso === "number" ? iso * 1000 : iso).toLocaleString("zh-CN", { hour12: false });
const size = (n: number) => (n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : n >= 1024 ? `${(n / 1024).toFixed(0)} KB` : `${n} B`);
const offset = (ms: number) => { const s = Math.floor(ms / 1000); return `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`; };

function lasted(s: Session): string {
  if (!s.ended_at) return "进行中";
  const secs = Math.max(0, Math.round((new Date(s.ended_at).getTime() - new Date(s.started_at).getTime()) / 1000));
  return secs >= 3600 ? `${Math.floor(secs / 3600)} 小时 ${Math.floor((secs % 3600) / 60)} 分` : secs >= 60 ? `${Math.floor(secs / 60)} 分 ${secs % 60} 秒` : `${secs} 秒`;
}

const ENDED: Record<string, string> = { user: "用户关闭", node: "节点结束（exit 或断开）", timeout: "空闲 30 分钟或满 8 小时", recording: "录像写满或写不进去", direct: "原版界面直连", lockdown: "管理员停用了终端", panel_restart: "面板重启" };

export default function PlusTermAudit() {
  const { servers } = useServer();
  const [tab, setTab] = useState<"sessions" | "sites" | "settings">("sessions");
  const [server, setServer] = useState("");
  const [typing, setTyping] = useState("");
  const [q, setQ] = useState("");
  const [page, setPage] = useState(0);
  const list = useLoad(() => api.get<{ sessions: Session[]; total: number }>(`/plus/terminal/sessions?limit=${PAGE}&offset=${page * PAGE}${server ? `&server=${server}` : ""}${q ? `&q=${encodeURIComponent(q)}` : ""}`), [server, q, page]);
  const sites = useLoad(() => (tab === "sites" ? api.get<{ recordings: Recording[] }>("/plus/terminal/recordings") : Promise.resolve({ recordings: [] })), [tab]);
  const settings = useLoad(() => api.get<Settings>("/plus/terminal/settings"), []);
  const [commands, setCommands] = useState<{ s: Session; list: Command[] } | null>(null);
  const [playing, setPlaying] = useState<{ title: string; url: string; name: string } | null>(null);
  const [form, setForm] = useState<{ keep_days: number; max_mb: number } | null>(null);
  const [error, setError] = useState("");
  const [msg, setMsg] = useState("");
  const [busy, setBusy] = useState(false);

  const showCommands = (s: Session) => api.get<{ commands: Command[] }>(`/plus/terminal/sessions/${s.id}/commands`).then((d) => { setError(""); setCommands({ s, list: d.commands }); }).catch((e) => setError(errText(e)));
  const play = (s: Session) => setPlaying({ title: `${s.email} @ ${s.server_name} · ${when(s.started_at)}`, url: `/api/plus/terminal/sessions/${s.id}/cast`, name: `${s.server_name}-${s.started_at.slice(0, 19).replace(/[:T]/g, "")}.cast` });
  const save = async () => {
    if (!form) return;
    setBusy(true); setError(""); setMsg("");
    try {
      // 调小容量会删录像：先问清楚要删多少，说给人听，确认了才保存
      if (st && form.max_mb < st.max_mb) {
        const p = await api.get<{ would_drop: number; protect_days: number }>(`/plus/terminal/settings?max_mb=${form.max_mb}`);
        if (p.would_drop > 0 && !window.confirm(`把容量上限调到 ${form.max_mb} MB 后，最旧的 ${p.would_drop} 段录像会在一小时内被删除（会话记录和命令保留，最近 ${p.protect_days} 天的录像不会因为容量被删）。确定吗？`)) { setBusy(false); return; }
      }
      await api.put("/plus/terminal/settings", form); setMsg("已保存。"); setForm(null); await settings.reload(); } catch (e) { setError(errText(e)); } finally { setBusy(false); }
  };
  const pages = Math.max(1, Math.ceil((list.data?.total ?? 0) / PAGE));
  const st = settings.data;
  const tabBtn = (key: typeof tab, label: string) => <Btn kind={tab === key ? "primary" : "ghost"} onClick={() => setTab(key)}>{label}</Btn>;

  return (
    <Page title="终端审计" subtitle="节点终端经面板中转，每次会话的时间、账号、来源 IP、命令和屏幕录像都留在面板上。命令是按键还原出来的近似结果（Tab 补全、历史命令会注明），以录像为准；没有回显的输入（例如密码）不保存。"
      actions={<>{tabBtn("sessions", "节点终端")}{tabBtn("sites", "直连终端录像")}{tabBtn("settings", "保留设置")}</>}>
      {(error || list.error || settings.error) && <Notice kind="error">{error || list.error || settings.error}</Notice>}
      {msg && <Notice kind="ok">{msg}</Notice>}
      {st && !st.recording && <Notice kind="info">会话录像目前是关闭的（「安全」页的会话录像开关）：只记录谁在什么时候连过、敲了哪些命令，屏幕内容不保存，无法回放。</Notice>}

      {tab === "sessions" && (
        <Card>
          <form className="flex flex-wrap items-center gap-2" onSubmit={(e) => { e.preventDefault(); setPage(0); setQ(typing.trim()); }}>
            <select className={inputCls + " !w-auto"} value={server} aria-label="节点" onChange={(e) => { setPage(0); setServer(e.target.value); }}>
              <option value="">全部节点</option>
              {servers.map((s) => <option key={s.id} value={s.id}>{s.is_local ? `${s.name}（本机）` : s.name}</option>)}
            </select>
            <input className={inputCls + " !w-64"} value={typing} onChange={(e) => setTyping(e.target.value)} placeholder="搜账号、节点、IP 或命令，例如 rm -rf" aria-label="搜索" />
            <Btn type="submit" kind="ghost">搜索</Btn>
            {q && <Btn kind="ghost" onClick={() => { setTyping(""); setQ(""); setPage(0); }}>清除</Btn>}
            <span className="flex-1" />
            <span className="text-sm text-dark-300">共 {list.data?.total ?? 0} 次会话</span>
            <Btn kind="ghost" onClick={() => { void list.reload(); }}>刷新</Btn>
          </form>
          <table className={table}>
            <thead><tr className="text-left text-dark-300 border-b border-dark-600"><th className="py-2">开始时间</th><th>账号</th><th>节点</th><th>来源 IP</th><th>时长</th><th>命令</th><th>结束方式</th><th className="text-right">操作</th></tr></thead>
            <tbody>
              {(list.data?.sessions ?? []).map((s) => (
                <tr key={s.id} className="border-b border-dark-700">
                  <td className="py-3 whitespace-nowrap text-dark-50">{when(s.started_at)}</td>
                  <td data-no-i18n>{s.email}</td>
                  <td data-no-i18n>{s.server_name}</td>
                  <td className="font-mono text-xs" data-no-i18n>{s.client_ip || "-"}</td>
                  <td className="whitespace-nowrap">{s.ended_by === "direct" ? <span title="从原版界面或接口直接连到面板本机的终端，不经面板中转：这里只知道谁在什么时候拿到了入口，时长和命令不在面板上；屏幕录像在「直连终端录像」里。">-</span> : s.ended_at ? lasted(s) : <Badge tone="ok">进行中</Badge>}</td>
                  <td>{s.ended_by === "direct" ? "-" : s.commands}</td>
                  <td className="text-dark-200">{s.ended_at ? ENDED[s.ended_by] || s.ended_by || "-" : "-"}</td>
                  <td className="text-right whitespace-nowrap space-x-3">
                    <button type="button" className="text-rust-400 hover:underline disabled:opacity-40 disabled:no-underline" disabled={s.commands === 0} onClick={() => { void showCommands(s); }}>命令</button>
                    <button type="button" className="text-rust-400 hover:underline disabled:opacity-40 disabled:no-underline" disabled={!s.recorded} title={s.recorded ? `录像 ${size(s.cast_bytes)}` : "没有录像：当时关着会话录像，或已按保留设置清理"} onClick={() => play(s)}>回放</button>
                  </td>
                </tr>
              ))}
              {!list.loading && (list.data?.sessions ?? []).length === 0 && <tr><td colSpan={8} className="py-8 text-center text-dark-300">{q || server ? "没有符合条件的会话" : "还没有会话记录。在「终端」或「节点管理」里打开一台节点的终端，这里就会出现。"}</td></tr>}
            </tbody>
          </table>
          {pages > 1 && (
            <div className="flex items-center justify-end gap-3 text-sm text-dark-200">
              <Btn kind="ghost" disabled={page === 0} onClick={() => setPage(page - 1)}>上一页</Btn>
              <span>第 {page + 1} / {pages} 页</span>
              <Btn kind="ghost" disabled={page + 1 >= pages} onClick={() => setPage(page + 1)}>下一页</Btn>
            </div>
          )}
        </Card>
      )}

      {tab === "sites" && (
        <Card hint="不经面板中转的终端：网站终端（以网站用户身份进入网站目录），以及从原版界面打开的本机 root 终端。它们由浏览器直接连本机的节点代理，录像由节点代理保存在本机。这里列出最近 500 个，文件名里没有账号信息，标题是「账号@网站」。">
          {sites.error && <Notice kind="error">{sites.error}</Notice>}
          <table className={table}>
            <thead><tr className="text-left text-dark-300 border-b border-dark-600"><th className="py-2">开始时间</th><th>账号 @ 对象</th><th>大小</th><th className="text-right">操作</th></tr></thead>
            <tbody>
              {(sites.data?.recordings ?? []).map((r) => (
                <tr key={r.file} className="border-b border-dark-700">
                  <td className="py-3 whitespace-nowrap text-dark-50">{r.timestamp ? when(r.timestamp) : "-"}</td>
                  <td data-no-i18n>{r.title || r.file}</td>
                  <td>{size(r.size)}</td>
                  <td className="text-right"><button type="button" className="text-rust-400 hover:underline" onClick={() => setPlaying({ title: `${r.title || r.file}${r.timestamp ? ` · ${when(r.timestamp)}` : ""}`, url: `/api/plus/terminal/recordings/${r.file}/cast`, name: r.file })}>回放</button></td>
                </tr>
              ))}
              {!sites.loading && (sites.data?.recordings ?? []).length === 0 && <tr><td colSpan={4} className="py-8 text-center text-dark-300">本机上没有节点代理保存的录像</td></tr>}
            </tbody>
          </table>
        </Card>
      )}

      {tab === "settings" && st && (
        <Card title="保留设置" hint={`录像存在面板这台机器的 ${st.dir}，只有 root 能读。现在有 ${st.sessions} 次会话记录，录像共占 ${size(st.used_bytes)}。单次会话的录像最多 50 MB。`}
          actions={form ? <><Btn kind="ghost" onClick={() => setForm(null)}>取消</Btn><Btn disabled={busy} onClick={() => { void save(); }}>保存</Btn></> : <Btn onClick={() => setForm({ keep_days: st.keep_days, max_mb: st.max_mb })}>修改</Btn>}>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <Field label="记录保留天数" hint="过期的会话记录和录像一起删除。0 表示一直保留。">
              <input type="number" min={0} max={3650} className={inputCls} disabled={!form} value={(form ?? st).keep_days} onChange={(e) => form && setForm({ ...form, keep_days: Math.max(0, +e.target.value || 0) })} />
            </Field>
            <Field label="录像总容量上限（MB）" hint="超过后从最旧的录像开始删，会话记录和命令保留。最近 7 天的录像不会因为容量被删。">
              <input type="number" min={100} className={inputCls} disabled={!form} value={(form ?? st).max_mb} onChange={(e) => form && setForm({ ...form, max_mb: Math.max(0, +e.target.value || 0) })} />
            </Field>
          </div>
        </Card>
      )}

      {commands && (
        <Card dialog={() => setCommands(null)} title={`命令：${commands.s.email} @ ${commands.s.server_name}`} actions={<>{commands.s.recorded && <Btn kind="ghost" onClick={() => { const s = commands.s; setCommands(null); play(s); }}>看录像</Btn>}<Btn onClick={() => setCommands(null)}>关闭</Btn></>}>
          <p className="text-sm text-dark-300">{when(commands.s.started_at)} 开始，来自 {commands.s.client_ip || "未知地址"}，{lasted(commands.s)}。左边是开始后的时间。</p>
          <ol className="font-mono text-xs leading-6 max-h-[60vh] overflow-auto bg-dark-900 border border-dark-600 rounded p-3" data-no-i18n>
            {commands.list.map((c, i) => <li key={i} className="flex gap-3"><span className="text-dark-400 shrink-0">{offset(c.at_ms)}</span><span className="text-dark-50 whitespace-pre-wrap break-all">{c.line}</span></li>)}
          </ol>
        </Card>
      )}
      {playing && (
        <Card dialog={() => setPlaying(null)} title={`回放：${playing.title}`} actions={<Btn onClick={() => setPlaying(null)}>关闭</Btn>}>
          <CastPlayer url={playing.url} name={playing.name} />
        </Card>
      )}
    </Page>
  );
}
