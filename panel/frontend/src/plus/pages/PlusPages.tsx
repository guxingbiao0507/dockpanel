import { useRef, useState } from "react";
import { api } from "../../api";
import { longJob } from "../requests";
import ConfirmDialog from "../../components/ConfirmDialog";
import { useServer } from "../../context/ServerContext";
import CfDialog from "../CfDialog";
import { Badge, Btn, Card, Field, Notice, Page, Toggle, errText, inputCls, monoCls, useLoad } from "../ui";
import ParsedInput from "../ParsedInput";
import { LINES } from "../listText";

interface Project { id: string; name: string; domains: string[]; spa: boolean; ssl_cert: string; ssl_key: string; force_https: boolean; git_url: string; git_branch: string; build_command: string; output_dir: string; node_image: string }
interface Deployment { n: number; at_ms: number; source: string; files: number; bytes: number; note: string }
interface View { project: Project; current: number | null; deployments: Deployment[] }

const blank = (): Project => ({ id: "", name: "", domains: [], spa: false, ssl_cert: "", ssl_key: "", force_https: false, git_url: "", git_branch: "", build_command: "", output_dir: "", node_image: "" });
const when = (ms: number) => new Date(ms).toLocaleString("zh-CN", { hour12: false });
const size = (n: number) => (n > 1 << 20 ? (n / (1 << 20)).toFixed(1) + " MB" : (n / 1024).toFixed(0) + " KB");

function toBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).split(",")[1] ?? "");
    r.onerror = () => reject(new Error("读取文件失败"));
    r.readAsDataURL(file);
  });
}

export default function PlusPages() {
  const { activeServerId } = useServer();
  const list = useLoad(() => api.get<{ projects: View[] }>("/plus/pages"), [activeServerId]);
  const [edit, setEdit] = useState<Project | null>(null);
  const [error, setError] = useState("");
  const [msg, setMsg] = useState("");
  const [warn, setWarn] = useState("");
  const [busy, setBusy] = useState("");
  const [removing, setRemoving] = useState<Project | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [cf, setCf] = useState<Project | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const [uploadFor, setUploadFor] = useState<string>("");

  const act = async (key: string, fn: () => Promise<unknown>, done: string) => {
    setBusy(key); setError(""); setMsg(""); setWarn("");
    try { const r = await fn(); setMsg(done); setWarn((r as { warning?: string | null } | null)?.warning ?? ""); await list.reload(); return true; } catch (e) { setError(errText(e)); return false; } finally { setBusy(""); }
  };
  const save = async () => {
    if (!edit) return;
    if (await act("save", () => (edit.id ? api.put(`/plus/pages/${edit.id}`, edit) : api.post("/plus/pages", edit)), "项目已保存。")) setEdit(null);
  };
  const onFile = async (f: File | undefined) => {
    if (!f || !uploadFor) return;
    if (f.size > 96 * 1024 * 1024) { setError("zip 超过 96MB 上限，请改用 Git 方式发布。"); return; }
    await act("deploy" + uploadFor, async () => longJob(api.post(`/plus/pages/${uploadFor}/deploy`, { zip_b64: await toBase64(f), note: f.name })), "发布成功，已上线。");
    if (fileRef.current) fileRef.current.value = "";
  };

  return (
    <Page title="Pages 静态发布" subtitle="上传 zip 或从 Git 仓库构建，一键发布静态网站。每次发布都会保留，可随时回滚；支持 _redirects 和 _headers 文件。"
      actions={<Btn onClick={() => { setEdit(blank()); setMsg(""); }}>新建项目</Btn>}>
      {(error || list.error) && <Notice kind="error">{error || list.error}</Notice>}
      {msg && <Notice kind="ok">{msg}</Notice>}
      {warn && <Notice kind="info">{warn}</Notice>}
      <input ref={fileRef} type="file" accept=".zip,application/zip" className="hidden" onChange={(e) => void onFile(e.target.files?.[0])} />

      {edit && (
        <Card dialog={() => setEdit(null)} title={edit.id ? "编辑项目" : "新建项目"} actions={<><Btn kind="ghost" onClick={() => setEdit(null)}>取消</Btn><Btn onClick={save} disabled={busy === "save"}>保存</Btn></>}>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <Field label="项目名称"><input className={inputCls} value={edit.name} onChange={(e) => setEdit({ ...edit, name: e.target.value })} /></Field>
            <Field label="域名" hint="每行一个"><ParsedInput className={monoCls} rows={2} shape={LINES} value={edit.domains} onChange={(v) => setEdit({ ...edit, domains: v })} /></Field>
            <Field label="Git 仓库地址（可选）" hint="填写后可以直接从仓库拉取并发布"><input className={monoCls} value={edit.git_url} onChange={(e) => setEdit({ ...edit, git_url: e.target.value.trim() })} placeholder="https://github.com/you/site.git" /></Field>
            <Field label="分支" hint="留空使用默认分支"><input className={monoCls} value={edit.git_branch} onChange={(e) => setEdit({ ...edit, git_branch: e.target.value.trim() })} /></Field>
            <Field label="构建命令（可选）" hint="在 Node 容器里执行，例如 npm ci && npm run build"><input className={monoCls} value={edit.build_command} onChange={(e) => setEdit({ ...edit, build_command: e.target.value })} /></Field>
            <Field label="输出目录" hint="例如 dist；留空表示根目录"><input className={monoCls} value={edit.output_dir} onChange={(e) => setEdit({ ...edit, output_dir: e.target.value.trim() })} /></Field>
            <Field label="证书（PEM，可选）"><textarea className={monoCls} rows={3} spellCheck={false} value={edit.ssl_cert} onChange={(e) => setEdit({ ...edit, ssl_cert: e.target.value })} /></Field>
            <Field label="私钥（PEM）"><textarea className={monoCls} rows={3} spellCheck={false} value={edit.ssl_key} onChange={(e) => setEdit({ ...edit, ssl_key: e.target.value })} /></Field>
          </div>
          <div className="flex gap-6">
            <Toggle checked={edit.spa} onChange={(v) => setEdit({ ...edit, spa: v })} label="单页应用（找不到文件时返回 index.html）" />
            <Toggle checked={edit.force_https} onChange={(v) => setEdit({ ...edit, force_https: v })} label="强制跳转到 HTTPS" />
          </div>
        </Card>
      )}

      {(list.data?.projects ?? []).map(({ project: p, current, deployments }) => (
        <Card key={p.id} title={p.name} hint={p.domains.join("　")}
          actions={<>
            <Btn kind="ghost" disabled={!!busy} onClick={() => { setUploadFor(p.id); setTimeout(() => fileRef.current?.click(), 0); }}>{busy === "deploy" + p.id ? "发布中…" : "上传 zip 发布"}</Btn>
            {p.git_url && <Btn disabled={!!busy} onClick={() => act("git" + p.id, () => longJob(api.post(`/plus/pages/${p.id}/deploy`, {})), "已从仓库发布并上线。")}>{busy === "git" + p.id ? "构建中…" : "从 Git 发布"}</Btn>}
            {!!current && <Btn kind="ghost" onClick={() => setCf(p)}>发布到 Cloudflare</Btn>}
            <Btn kind="ghost" onClick={() => { setEdit(p); setMsg(""); }}>设置</Btn>
            <Btn kind="danger" onClick={() => setRemoving(p)}>删除</Btn>
          </>}>
          <div className="text-sm text-dark-200">
            当前线上版本：{current ? <Badge tone="ok">#{current}</Badge> : <Badge tone="mute">尚未发布</Badge>}
            <button className="ml-3 text-rust-400 hover:underline" onClick={() => setOpen(open === p.id ? null : p.id)}>{open === p.id ? "收起发布记录" : `发布记录（${deployments.length}）`}</button>
          </div>
          {open === p.id && (
            <table className="w-full min-w-[36rem] text-sm [&_th]:pr-4 [&_td]:pr-4 [&_th:last-child]:pr-0 [&_td:last-child]:pr-0">
              <thead><tr className="text-left text-dark-300 border-b border-dark-600"><th className="py-2">版本</th><th>时间</th><th>来源</th><th>大小</th><th className="text-right">操作</th></tr></thead>
              <tbody>{deployments.map((d) => (
                <tr key={d.n} className="border-b border-dark-700" data-no-i18n>
                  <td className="py-2 text-dark-50">#{d.n} {d.n === current && <Badge tone="ok">线上</Badge>}</td>
                  <td className="text-dark-200">{when(d.at_ms)}</td><td className="text-dark-200">{d.source}{d.note ? ` · ${d.note}` : ""}</td>
                  <td className="text-dark-200">{d.files} 个文件 · {size(d.bytes)}</td>
                  <td className="text-right">{d.n !== current && <button className="text-rust-400 hover:underline" onClick={() => act("rb", () => api.post(`/plus/pages/${p.id}/rollback/${d.n}`), `已切换到 #${d.n}。`)}>切换到此版本</button>}</td>
                </tr>))}</tbody>
            </table>
          )}
        </Card>
      ))}
      {list.data?.projects.length === 0 && !edit && <Card><p className="text-dark-300 text-sm text-center py-4">还没有项目。点上面的「新建项目」开始。</p></Card>}
      {cf && <CfDialog kind="pages" target={cf.id} title={cf.name} onClose={() => setCf(null)} />}
      {removing && <ConfirmDialog label={`删除项目「${removing.name}」？它的所有发布版本都会被删除。`} confirmLabel="删除" onCancel={() => setRemoving(null)}
        onConfirm={() => { const p = removing; setRemoving(null); void act("rm", () => api.delete(`/plus/pages/${p.id}`), "项目已删除。"); }} />}
    </Page>
  );
}
