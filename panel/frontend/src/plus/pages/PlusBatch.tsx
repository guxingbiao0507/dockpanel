// 批量执行：同一条命令、同一个文件，一次发到多台节点。每台节点的结果都留着，谁在什么时候往哪些节点发了什么也留着。
import { useState } from "react";
import { api } from "../../api";
import { Btn, Card, Field, Notice, Page, Toggle, errText, inputCls, monoCls, useLoad } from "../ui";
import { NodePicker, RunStatus, RunView, readBase64, table, td, th, when, type Node, type RunRow } from "../batch";

interface Template { id: string; name: string; script: string }
const FILE_MAX = 1024 * 1024;

export default function PlusBatch() {
  const nodes = useLoad(() => api.get<{ nodes: Node[] }>("/plus/batch/nodes"), []);
  const runs = useLoad(() => api.get<{ runs: RunRow[] }>("/plus/batch/runs"), []);
  const templates = useLoad(() => api.get<{ templates: Template[] }>("/plus/batch/templates"), []);
  const [tab, setTab] = useState<"command" | "file">("command");
  const [picked, setPicked] = useState<string[]>([]);
  const [title, setTitle] = useState("");
  const [script, setScript] = useState("");
  const [serial, setSerial] = useState(false);
  const [stop, setStop] = useState(true);
  const [secs, setSecs] = useState("60");
  const [file, setFile] = useState<File | null>(null);
  const [path, setPath] = useState("");
  const [mode, setMode] = useState("644");
  const [owner, setOwner] = useState("");
  const [showing, setShowing] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [msg, setMsg] = useState("");
  const [busy, setBusy] = useState(false);

  const act = async (fn: () => Promise<void>) => {
    setBusy(true); setError(""); setMsg("");
    try { await fn(); } catch (e) { setError(errText(e)); } finally { setBusy(false); }
  };
  const names = () => (nodes.data?.nodes ?? []).filter((n) => picked.includes(n.id)).map((n) => n.name).join("、");
  const send = () => act(async () => {
    if (tab === "command") {
      if (!window.confirm(`在这 ${picked.length} 台节点上以 root 执行这段命令？\n\n${names()}`)) return;
      const r = await api.post<{ id: string }>("/plus/batch/runs", { kind: "command", title: title.trim(), script, servers: picked, mode: serial ? "serial" : "parallel", stop_on_fail: stop, timeout_secs: parseInt(secs, 10) || 60 });
      setShowing(r.id);
    } else {
      if (!file) return;
      if (file.size > FILE_MAX) throw new Error("文件超过 1 MB。大文件请放到节点能下载的地方，用批量命令让节点自己取。");
      if (!window.confirm(`把 ${file.name} 放到这 ${picked.length} 台节点的 ${path.trim()}？已有的同名文件会被覆盖。\n\n${names()}`)) return;
      const r = await api.post<{ id: string }>("/plus/batch/runs", { kind: "file", title: title.trim(), servers: picked, mode: serial ? "serial" : "parallel", stop_on_fail: stop, file: { path: path.trim(), content: await readBase64(file), mode: mode.trim(), owner: owner.trim() } });
      setShowing(r.id);
    }
    await runs.reload();
  });
  const retry = (id: string) => act(async () => {
    const r = await api.post<{ id: string }>(`/plus/batch/runs/${id}/retry`, {});
    setShowing(r.id);
    await runs.reload();
  });
  const saveTemplate = () => act(async () => {
    const name = window.prompt("模板的名字（同名的会被这段命令替换）：", title.trim());
    if (!name || !name.trim()) return;
    await api.post("/plus/batch/templates", { name: name.trim(), script });
    await templates.reload();
    setMsg(`已存为模板「${name.trim()}」。`);
  });
  const all = nodes.data?.nodes ?? [];
  const ready = picked.length > 0 && (tab === "command" ? script.trim().length > 0 : !!file && path.trim().startsWith("/"));

  return (
    <Page title="批量执行" subtitle="同一条命令、同一个文件，一次发到多台节点；每台的结果都留着。">
      {(error || nodes.error) && <Notice kind="error">{error || nodes.error}</Notice>}
      {msg && <Notice kind="ok">{msg}</Notice>}

      {showing && (
        <Card title="执行结果" actions={<Btn kind="ghost" onClick={() => setShowing(null)}>收起</Btn>}>
          <RunView id={showing} onDone={() => { void runs.reload(); }} onRetry={(id) => { void retry(id); }} />
        </Card>
      )}

      <Card title="发到哪些节点">
        <NodePicker nodes={all} value={picked} onChange={setPicked} />
      </Card>

      <Card title="做什么" actions={<Btn disabled={busy || !ready} onClick={() => { void send(); }}>{busy ? "提交中…" : tab === "command" ? `在 ${picked.length} 台上执行` : `分发到 ${picked.length} 台`}</Btn>}>
        <div className="flex gap-2 mb-4">
          <Btn kind={tab === "command" ? "primary" : "ghost"} onClick={() => setTab("command")}>执行命令</Btn>
          <Btn kind={tab === "file" ? "primary" : "ghost"} onClick={() => setTab("file")}>分发文件</Btn>
        </div>
        <div className="space-y-4">
          <Field label="标题" hint="可以不填，记录里会用命令的第一行或目标路径。"><input className={inputCls} style={{ maxWidth: 420 }} value={title} onChange={(e) => setTitle(e.target.value)} placeholder="例如：重载全部 web 节点的 nginx" /></Field>
          {tab === "command" ? (
            <>
              <Field label="命令" hint="用 bash 以 root 身份执行，可以写多行。每台节点上可以用 $BATCH_NODE 取到节点名。命令和输出会留在记录里，不要把密码写在命令里。">
                <textarea className={monoCls} rows={7} value={script} onChange={(e) => setScript(e.target.value)} placeholder={"nginx -t && systemctl reload nginx"} />
              </Field>
              <div className="flex flex-wrap items-center gap-2 text-sm">
                <span className="text-dark-200">模板：</span>
                <select className={inputCls} style={{ width: 240 }} value="" onChange={(e) => { const t = (templates.data?.templates ?? []).find((x) => x.id === e.target.value); if (t) { setScript(t.script); if (!title.trim()) setTitle(t.name); } }}>
                  <option value="">{(templates.data?.templates ?? []).length ? "选一个填进上面…" : "还没有模板"}</option>
                  {(templates.data?.templates ?? []).map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
                </select>
                <Btn kind="ghost" disabled={busy || !script.trim()} onClick={() => { void saveTemplate(); }}>把上面的命令存为模板</Btn>
                {(templates.data?.templates ?? []).length > 0 && <Btn kind="ghost" disabled={busy} onClick={() => {
                  const name = window.prompt(`要删除哪个模板？输入名字：\n${(templates.data?.templates ?? []).map((t) => t.name).join("\n")}`);
                  const t = (templates.data?.templates ?? []).find((x) => x.name === (name || "").trim());
                  if (t) void act(async () => { await api.delete(`/plus/batch/templates/${t.id}`); await templates.reload(); setMsg(`模板「${t.name}」已删除。`); });
                }}>删除模板</Btn>}
              </div>
              <Field label="每台最长执行" hint="到时间还没结束的会被终止，连同它启动的进程。5 到 1800 秒；更久的活放到计划任务里。">
                <span className="flex items-center gap-2"><input className={inputCls} style={{ width: 120 }} value={secs} onChange={(e) => setSecs(e.target.value.replace(/\D/g, ""))} /><span className="text-sm text-dark-300">秒</span></span>
              </Field>
            </>
          ) : (
            <>
              <Field label="文件" hint="最大 1 MB，适合配置文件、脚本、证书这类。文件内容不留在面板里，记录里只有大小和 SHA-256。">
                <input type="file" onChange={(e) => { const f = e.target.files?.[0] ?? null; setFile(f); if (f && !path.trim()) setPath(`/tmp/${f.name}`); }} />
                {file && <span className="block text-sm text-dark-300 mt-1">{file.name}，{file.size} 字节{file.size > FILE_MAX ? "（超过 1 MB，发不了）" : ""}</span>}
              </Field>
              <Field label="放到节点的哪里" hint="完整路径，目录不存在会建好。已有同名文件会被整个替换。登录和提权相关的文件（passwd、sudoers、sshd_config、authorized_keys 等）不能这样写。">
                <input className={monoCls} value={path} onChange={(e) => setPath(e.target.value)} placeholder="/etc/nginx/conf.d/upstream.conf" />
              </Field>
              <div className="flex flex-wrap gap-4">
                <div style={{ width: 160 }}><Field label="权限" hint="三位八进制"><input className={monoCls} value={mode} onChange={(e) => setMode(e.target.value.replace(/[^0-7]/g, "").slice(0, 3))} placeholder="644" /></Field></div>
                <div style={{ width: 240 }}><Field label="属主" hint="不填是 root；可写 用户 或 用户:组"><input className={monoCls} value={owner} onChange={(e) => setOwner(e.target.value)} placeholder="www:www" /></Field></div>
              </div>
            </>
          )}
          <div className="flex flex-wrap items-center gap-6">
            <Toggle checked={serial} onChange={setSerial} label="逐台执行（不勾是同时执行，一次最多 10 台）" />
            {serial && <Toggle checked={stop} onChange={setStop} label="有一台失败就停下，后面的不执行" />}
          </div>
        </div>
      </Card>

      <Card title="最近的批量任务" hint="保留最近 300 次，这里显示最新的 50 次。" actions={<Btn kind="ghost" onClick={() => { void runs.reload(); }}>刷新</Btn>}>
        {(runs.data?.runs ?? []).length === 0 ? <div className="text-sm text-dark-300">还没有执行过。</div> : (
          <div className="overflow-x-auto"><table className={table}>
            <thead><tr><th className={th}>时间</th><th className={th}>谁</th><th className={th}>类型</th><th className={th}>标题</th><th className={th}>节点</th><th className={th}>结果</th><th className={th}></th></tr></thead>
            <tbody>{(runs.data?.runs ?? []).map((r) => (
              <tr key={r.id}>
                <td className={`${td} whitespace-nowrap`}>{when(r.created_at)}</td>
                <td className={td}>{r.by}</td>
                <td className={`${td} whitespace-nowrap`}>{r.kind === "file" ? "文件" : "命令"}</td>
                <td className={td}>{r.title}</td>
                <td className={`${td} whitespace-nowrap`}>{r.ok} / {r.nodes} 成功</td>
                <td className={td}><RunStatus status={r.status} /></td>
                <td className={td} style={{ textAlign: "right" }}><Btn kind="ghost" onClick={() => { setShowing(r.id); window.scrollTo({ top: 0, behavior: "smooth" }); }}>查看</Btn></td>
              </tr>
            ))}</tbody>
          </table></div>
        )}
      </Card>
    </Page>
  );
}
