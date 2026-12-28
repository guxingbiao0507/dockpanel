import { useState } from "react";
import { api } from "../../api";
import { longJob } from "../requests";
import ConfirmDialog from "../../components/ConfirmDialog";
import { useServer } from "../../context/ServerContext";
import CfDialog from "../CfDialog";
import { Badge, Btn, Card, Field, Notice, Page, Toggle, errText, inputCls, monoCls, useLoad } from "../ui";
import ParsedInput from "../ParsedInput";
import { LINES, WORDS, badVars, parseVars, toWords, type Shape } from "../listText";

interface Worker {
  name: string; domains: string[]; code: string; lang: "js" | "ts"; enabled: boolean; compatibility_date: string; compatibility_flags: string[];
  vars: Record<string, string>; kv: string[]; d1: string[]; r2: string[]; durable_objects: { name: string; class_name: string }[]; crons: string[]; classic_weekdays: boolean;
  ssl_cert: string; ssl_key: string; force_https: boolean;
}
interface Row { worker: Worker; version: number | null; versions: number[]; state: string | null; error: string | null; serving: boolean | null }
interface Data { runtime: { image: boolean; container: string; ready: boolean; outdated?: boolean; versions?: Record<string, string> }; workers: Row[] }
interface LogLine { ts: string; level: string; msg: string }

const SAMPLE = `export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    return Response.json({ hello: "world", path: url.pathname });
  },

  // 定时触发（在下方填写 cron 表达式后生效）
  async scheduled(event, env, ctx) {
    console.log("cron", event.cron);
  },
};
`;
const blank = (): Worker => ({ name: "", domains: [], code: SAMPLE, lang: "js", enabled: true, compatibility_date: "2026-01-01", compatibility_flags: ["nodejs_compat"], vars: {}, kv: [], d1: [], r2: [], durable_objects: [], crons: [], classic_weekdays: false, ssl_cert: "", ssl_key: "", force_https: false });
const OBJECTS: Shape<Worker["durable_objects"]> = {
  format: (v) => v.map((d) => (d.class_name ? `${d.name}:${d.class_name}` : d.name)).join(" "),
  parse: (s) => toWords(s).map((x) => ({ name: x.split(":")[0], class_name: x.split(":")[1] ?? "" })),
};
const varsText = (v: Record<string, string>) => Object.entries(v).map(([k, x]) => `${k}=${x}`).join("\n");

export default function PlusWorkers() {
  const { activeServerId } = useServer();
  const list = useLoad(() => api.get<Data>("/plus/workers"), [activeServerId]);
  const [edit, setEdit] = useState<{ w: Worker; isNew: boolean; vars: string } | null>(null);
  const [error, setError] = useState("");
  const [msg, setMsg] = useState("");
  const [busy, setBusy] = useState("");
  const [removing, setRemoving] = useState<Worker | null>(null);
  const [logs, setLogs] = useState<{ name: string; lines: LogLine[] } | null>(null);
  const [cf, setCf] = useState<Worker | null>(null);
  const rt = list.data?.runtime;

  const act = async (key: string, fn: () => Promise<unknown>, done: string) => {
    setBusy(key); setError(""); setMsg("");
    try { await fn(); setMsg(done); await list.reload(); return true; } catch (e) { setError(errText(e)); return false; } finally { setBusy(""); }
  };
  const set = (patch: Partial<Worker>) => edit && setEdit({ ...edit, w: { ...edit.w, ...patch } });
  const save = async () => {
    if (!edit) return;
    const bad = badVars(edit.vars);
    if (bad.length) { setError(`环境变量第 ${bad.join("、")} 行没有写成 KEY=value，请改好再保存。`); return; }
    const w = { ...edit.w, vars: parseVars(edit.vars) };
    if (!/^[a-z0-9][a-z0-9-]{0,38}[a-z0-9]$|^[a-z0-9]$/.test(w.name)) { setError("名称只能用小写字母、数字和连字符。"); return; }
    if (await act("save", () => longJob(api.put(`/plus/workers/${w.name}${edit.isNew ? "?new=1" : ""}`, w)), "已部署并上线。")) setEdit(null);
  };
  const showLogs = (name: string) => api.get<{ lines: LogLine[] }>(`/plus/workers/${name}/logs`).then((r) => setLogs({ name, lines: r.lines })).catch((e) => setError(errText(e)));

  return (
    <Page title="Workers 脚本" subtitle="在自己的服务器上运行 Cloudflare Workers 格式的脚本：支持 KV、D1、R2、Durable Objects、定时触发。同一份代码也可以一键发布到 Cloudflare。"
      actions={rt?.ready ? <Btn onClick={() => { setEdit({ w: blank(), isNew: true, vars: "" }); setMsg(""); }}>新建 Worker</Btn> : undefined}>
      {(error || list.error) && <Notice kind="error">{error || list.error}</Notice>}
      {msg && <Notice kind="ok">{msg}</Notice>}

      {rt && !rt.ready && (
        <Card title="Workers 运行时" hint="脚本由一个独立容器运行（基于 Cloudflare 开源的 workerd）。首次安装需要构建镜像，通常要几分钟，占用约 700MB 磁盘。">
          <div className="flex items-center gap-4">
            <Badge tone={rt.container === "running" ? "warn" : "mute"}>{rt.container === "running" ? "启动中" : rt.image ? "未运行" : "未安装"}</Badge>
            <Btn disabled={busy === "rt"} onClick={() => act("rt", () => longJob(api.post("/plus/workers-runtime/install")), "运行时已就绪。")}>{busy === "rt" ? "安装中，可能要十几分钟…" : rt.image ? "启动运行时" : "安装运行时"}</Btn>
          </div>
        </Card>
      )}

      {rt?.ready && rt.outdated && (
        <Notice kind="info">Workers 运行时还是旧版本。面板启动后会自动更新它；一直没有更新的话可以手动来，期间脚本会中断几秒。
          <span className="ml-3"><Btn disabled={busy === "rt"} onClick={() => act("rt", () => longJob(api.post("/plus/workers-runtime/install")), "运行时已更新。")}>{busy === "rt" ? "更新中…" : "更新运行时"}</Btn></span></Notice>
      )}

      {edit && (
        <Card dialog={() => setEdit(null)} title={edit.isNew ? "新建 Worker" : `编辑 · ${edit.w.name}`} actions={<><Btn kind="ghost" onClick={() => setEdit(null)}>取消</Btn><Btn onClick={save} disabled={busy === "save"}>{busy === "save" ? "部署中…" : "保存并部署"}</Btn></>}>
          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            <Field label="名称" hint="小写字母、数字、连字符；创建后不能改"><input className={monoCls} disabled={!edit.isNew} value={edit.w.name} onChange={(e) => set({ name: e.target.value.trim().toLowerCase() })} /></Field>
            <Field label="绑定域名" hint="每行一个；只做定时任务可以留空"><ParsedInput className={monoCls} rows={2} shape={LINES} value={edit.w.domains} onChange={(v) => set({ domains: v })} /></Field>
            <Field label="语言"><select className={inputCls} value={edit.w.lang} onChange={(e) => set({ lang: e.target.value as "js" | "ts" })}><option value="js">JavaScript</option><option value="ts">TypeScript</option></select></Field>
          </div>
          <Field label="脚本" hint="单个文件的 ES 模块，export default { fetch, scheduled }。暂不支持 npm 依赖。">
            <textarea className={monoCls + " leading-5"} rows={18} spellCheck={false} value={edit.w.code} onChange={(e) => set({ code: e.target.value })} data-no-i18n />
          </Field>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <Field label="环境变量 / 密钥" hint="每行一个 KEY=value，在脚本里用 env.KEY 读取"><textarea className={monoCls} rows={3} spellCheck={false} value={edit.vars} onChange={(e) => setEdit({ ...edit, vars: e.target.value })} /></Field>
            <Field label="定时触发（cron，UTC）" hint={edit.w.classic_weekdays ? "每行一个。星期沿用旧算法：1 是周一，0 和 7 是周日" : "每行一个，例如 */5 * * * *。星期和 Cloudflare 一致：1 是周日、2 是周一、7 是周六，也可以写 MON"}><ParsedInput className={monoCls} rows={3} shape={LINES} value={edit.w.crons} onChange={(v) => set({ crons: v })} /></Field>
            <Field label="KV 绑定名" hint="空格分隔，例如 CACHE"><ParsedInput className={monoCls} shape={WORDS} value={edit.w.kv} onChange={(v) => set({ kv: v })} /></Field>
            <Field label="D1 数据库绑定名" hint="例如 DB"><ParsedInput className={monoCls} shape={WORDS} value={edit.w.d1} onChange={(v) => set({ d1: v })} /></Field>
            <Field label="R2 存储桶绑定名" hint="例如 BUCKET"><ParsedInput className={monoCls} shape={WORDS} value={edit.w.r2} onChange={(v) => set({ r2: v })} /></Field>
            <Field label="Durable Objects" hint="绑定名:类名，空格分隔，例如 COUNTER:Counter"><ParsedInput className={monoCls} shape={OBJECTS} value={edit.w.durable_objects} onChange={(v) => set({ durable_objects: v })} /></Field>
            <Field label="证书（PEM，可选）"><textarea className={monoCls} rows={3} spellCheck={false} value={edit.w.ssl_cert} onChange={(e) => set({ ssl_cert: e.target.value })} /></Field>
            <Field label="私钥（PEM）"><textarea className={monoCls} rows={3} spellCheck={false} value={edit.w.ssl_key} onChange={(e) => set({ ssl_key: e.target.value })} /></Field>
          </div>
          <div className="flex gap-6">
            <Toggle checked={edit.w.enabled} onChange={(v) => set({ enabled: v })} label="启用" />
            <Toggle checked={edit.w.force_https} onChange={(v) => set({ force_https: v })} label="强制跳转到 HTTPS" />
            {!edit.isNew && list.data?.workers.some((r) => r.worker.name === edit.w.name && r.worker.classic_weekdays) && <Toggle checked={edit.w.classic_weekdays} onChange={(v) => set({ classic_weekdays: v })} label="沿用旧的星期算法（1 是周一）" />}
          </div>
        </Card>
      )}

      {rt?.ready && (
        <Card>
          <table className="w-full min-w-[36rem] text-sm [&_th]:pr-4 [&_td]:pr-4 [&_th:last-child]:pr-0 [&_td:last-child]:pr-0">
            <thead><tr className="text-left text-dark-300 border-b border-dark-600"><th className="py-2">名称</th><th>域名</th><th>状态</th><th>版本</th><th className="text-right">操作</th></tr></thead>
            <tbody>
              {(list.data?.workers ?? []).map(({ worker: w, version, versions, state, error: werr }) => (
                <tr key={w.name} className="border-b border-dark-700 align-top">
                  <td className="py-3 text-dark-50 font-mono" data-no-i18n>{w.name}</td>
                  <td className="font-mono text-xs text-dark-200 whitespace-pre" data-no-i18n>{w.domains.join("\n") || "—"}</td>
                  <td>{state === "running" ? <Badge tone="ok">运行中</Badge> : state === "disabled" ? <Badge tone="mute">已停用</Badge> : state === "error" ? <span title={werr ?? ""}><Badge tone="bad">出错</Badge></span> : <Badge tone="warn">{state || "未加载"}</Badge>}
                    {w.crons.length > 0 && <span className="ml-2 text-xs text-dark-400" data-no-i18n>{w.crons.join(" | ")}</span>}</td>
                  <td className="text-dark-200" data-no-i18n>#{version ?? "—"}
                    {versions.length > 1 && <select className="ml-2 bg-dark-900 border border-dark-600 rounded text-xs px-1 py-0.5" value="" onChange={(e) => e.target.value && act("rb", () => longJob(api.post(`/plus/workers/${w.name}/rollback/${e.target.value}`)), `已用 #${e.target.value} 的代码重新部署。`)}>
                      <option value="">回滚到…</option>{versions.filter((v) => v !== version).reverse().map((v) => <option key={v} value={v}>#{v}</option>)}</select>}</td>
                  <td className="text-right space-x-3 whitespace-nowrap">
                    <button className="text-rust-400 hover:underline" onClick={() => { setEdit({ w, isNew: false, vars: varsText(w.vars) }); setMsg(""); }}>编辑</button>
                    <button className="text-rust-400 hover:underline" onClick={() => void showLogs(w.name)}>日志</button>
                    {w.crons.length > 0 && <button className="text-rust-400 hover:underline" disabled={!!busy} onClick={() => act("cron", () => api.post(`/plus/workers/${w.name}/trigger`, {}), "已触发一次定时任务。")}>立即触发</button>}
                    <button className="text-rust-400 hover:underline" onClick={() => setCf(w)}>发布到 Cloudflare</button>
                    <button className="text-danger-400 hover:underline" onClick={() => setRemoving(w)}>删除</button>
                  </td>
                </tr>
              ))}
              {list.data?.workers.length === 0 && <tr><td colSpan={5} className="py-6 text-center text-dark-300">还没有 Worker</td></tr>}
            </tbody>
          </table>
          <button className="text-xs text-dark-400 hover:text-dark-200" onClick={() => void showLogs("_runtime")}>查看运行时日志</button>
        </Card>
      )}

      {cf && <CfDialog kind="workers" target={cf.name} title={cf.name} onClose={() => setCf(null)} />}
      {logs && <Card dialog={() => setLogs(null)} title={`日志 · ${logs.name === "_runtime" ? "运行时" : logs.name}`} actions={<><Btn kind="ghost" onClick={() => void showLogs(logs.name)}>刷新</Btn><Btn kind="ghost" onClick={() => setLogs(null)}>关闭</Btn></>}>
        <pre className="bg-dark-900 border border-dark-600 rounded-lg p-3 text-xs text-dark-100 font-mono max-h-96 overflow-auto whitespace-pre-wrap" data-no-i18n>
          {logs.lines.length ? logs.lines.map((l) => `${l.ts} [${l.level}] ${l.msg}`).join("\n") : "（暂无日志）"}</pre>
      </Card>}
      {removing && <ConfirmDialog label={`删除 Worker「${removing.name}」？它的代码、KV / D1 / R2 数据和日志都会被删除。`} confirmLabel="删除" onCancel={() => setRemoving(null)}
        onConfirm={() => { const w = removing; setRemoving(null); void act("rm", () => api.delete(`/plus/workers/${w.name}`), "已删除。"); }} />}
    </Page>
  );
}
