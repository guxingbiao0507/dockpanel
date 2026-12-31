// 应用发布：一个应用跑在几台节点上，一次发布把同一个版本按顺序（或同时）放到这些节点上。
// 可以先发几台看看再发其余的（灰度），失败的节点可以补发，发错了可以回滚到之前的版本；代码仓库推送时也可以自动发。
import { useState } from "react";
import { api } from "../../api";
import { Badge, Btn, Card, Field, Notice, Page, Toggle, errText, inputCls, monoCls, useLoad } from "../ui";
import { NodePicker, RunStatus, RunView, pre, table, td, th, when, type Node, type RunRow } from "../batch";

interface Last { id: string; kind: string; version: string; status: string; created_at: string }
interface App {
  id: string; name: string; env: string; servers: string[]; script: string; rollback_script: string; mode: string; stop_on_fail: boolean; timeout_secs: number; keep: number;
  hook_ref: string; hook_review: boolean; notify: boolean; hook_hint: string | null; last: Last | null; live: string | null; waiting: number; gone: number;
}
interface Release { id: string; kind: string; version: string; note: string; source: string; by: string; status: string; reviewer: string; reason: string; created_at: string; finished_at: string | null; nodes: number; done: number }
type Form = Omit<App, "id" | "hook_hint" | "last" | "live" | "waiting" | "gone"> & { id: string };

const STATUS: Record<string, [string, "ok" | "bad" | "warn" | "mute"]> = {
  running: ["发布中", "warn"], ok: ["已到全部节点", "ok"], gray: ["灰度中", "warn"], partial: ["部分节点失败", "warn"], fail: ["失败", "bad"],
  pending_review: ["等待审核", "warn"], rejected: ["已驳回", "mute"], interrupted: ["被打断", "warn"],
  queued: ["排队中", "warn"], stopped: ["已停止", "warn"], superseded: ["已被取代", "mute"],
};
const Status = ({ status }: { status: string }) => { const [text, tone] = STATUS[status] ?? [status, "mute"]; return <Badge tone={tone}>{text}</Badge>; };
const blank = (): Form => ({
  id: "", name: "", env: "", servers: [], mode: "serial", stop_on_fail: true, timeout_secs: 600, keep: 30, hook_ref: "", hook_review: false, notify: true, rollback_script: "",
  script: "set -e\ncd /www/app\ngit fetch --all --tags\ngit checkout \"$RELEASE_VERSION\"\n# 在这里装依赖、构建\nsystemctl restart app\n",
});

export default function PlusRelease() {
  const nodes = useLoad(() => api.get<{ nodes: Node[] }>("/plus/batch/nodes"), []);
  const apps = useLoad(() => api.get<{ apps: App[] }>("/plus/release/apps"), []);
  const [edit, setEdit] = useState<Form | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [releases, setReleases] = useState<Release[]>([]);
  const [version, setVersion] = useState("");
  const [note, setNote] = useState("");
  const [first, setFirst] = useState<string[]>([]);
  const [gray, setGray] = useState(false);
  const [runs, setRuns] = useState<{ release: string; rows: RunRow[] } | null>(null);
  const [showing, setShowing] = useState<string | null>(null);
  const [hook, setHook] = useState<{ app: string; url: string } | null>(null);
  const [error, setError] = useState("");
  const [msg, setMsg] = useState("");
  const [busy, setBusy] = useState(false);

  const all = nodes.data?.nodes ?? [];
  const app = (apps.data?.apps ?? []).find((a) => a.id === open) ?? null;
  const loadReleases = async (id: string) => setReleases((await api.get<{ releases: Release[] }>(`/plus/release/apps/${id}/releases`)).releases);
  const loadRuns = async (release: string) => { const rows = (await api.get<{ runs: RunRow[] }>(`/plus/batch/runs?release=${release}`)).runs; setRuns({ release, rows }); setShowing(rows[0]?.id ?? null); };
  const act = async (fn: () => Promise<void>, done = "") => {
    setBusy(true); setError(""); setMsg("");
    try { await fn(); if (done) setMsg(done); await apps.reload(); if (open) await loadReleases(open); } catch (e) { setError(errText(e)); } finally { setBusy(false); }
  };
  const openApp = (a: App) => { setOpen(a.id); setReleases([]); setRuns(null); setShowing(null); setVersion(""); setNote(""); setGray(false); setFirst([]); setHook(null); void loadReleases(a.id).catch((e) => setError(errText(e))); };
  const refresh = () => { void apps.reload(); if (open) void loadReleases(open).catch(() => {}); };
  const started = async (release: string) => { await loadRuns(release); };

  const save = () => edit && act(async () => {
    const body = { ...edit, timeout_secs: Number(edit.timeout_secs) || 600, keep: Number(edit.keep) || 30 };
    if (edit.id) await api.put(`/plus/release/apps/${edit.id}`, body); else await api.post("/plus/release/apps", body);
    setEdit(null);
  }, "应用已保存。");
  const publish = () => app && act(async () => {
    const targets = gray ? first : [];
    const count = gray ? first.length : app.servers.length;
    if (!window.confirm(`把「${app.name}」的 ${version.trim()} 发到 ${count} 台节点${gray ? `（先发这几台，其余 ${app.servers.length - count} 台之后再发）` : ""}？`)) return;
    const r = await api.post<{ id: string }>(`/plus/release/apps/${app.id}/publish`, { version: version.trim(), note: note.trim(), servers: targets });
    setVersion(""); setNote("");
    await started(r.id);
  });
  const more = (r: Release, what: "continue" | "retry") => act(async () => { await api.post(`/plus/release/${r.id}/${what}`, {}); await started(r.id); });
  const rollback = (r: Release) => app && act(async () => {
    if (!window.confirm(`把「${app.name}」的全部 ${app.servers.length} 台节点回滚到 ${r.version}？${app.rollback_script.trim() ? "会执行回滚步骤。" : "没有单独的回滚步骤，会用这个版本再执行一遍发布步骤。"}`)) return;
    const x = await api.post<{ id: string }>(`/plus/release/apps/${app.id}/rollback`, { release: r.id });
    await started(x.id);
  });

  return (
    <Page title="应用发布" subtitle="把一个版本发到应用的全部节点：逐台或同时，可以先发几台，失败的补发，发错了回滚。" actions={<Btn onClick={() => setEdit(blank())}>添加应用</Btn>}>
      {(error || apps.error || nodes.error) && <Notice kind="error">{error || apps.error || nodes.error}</Notice>}
      {msg && <Notice kind="ok">{msg}</Notice>}

      {edit && (
        <Card title={edit.id ? `编辑应用「${edit.name}」` : "添加应用"} dialog={() => setEdit(null)} actions={<><Btn kind="ghost" onClick={() => setEdit(null)}>取消</Btn><Btn disabled={busy || !edit.name.trim() || !edit.script.trim() || edit.servers.length === 0} onClick={() => { void save(); }}>保存</Btn></>}>
          <Field label="应用名"><input className={inputCls} value={edit.name} onChange={(e) => setEdit({ ...edit, name: e.target.value })} placeholder="order-service" /></Field>
          <Field label="环境" hint="可以不填，例如 生产、测试。同一个程序的不同环境建成两个应用，各有各的节点和步骤。"><input className={inputCls} style={{ maxWidth: 200 }} value={edit.env} onChange={(e) => setEdit({ ...edit, env: e.target.value })} placeholder="生产" /></Field>
          <Field label="节点" hint="这个应用跑在哪些节点上。发布按这里的顺序进行。"><NodePicker nodes={all} value={edit.servers} onChange={(servers) => setEdit({ ...edit, servers })} /></Field>
          <Field label="发布步骤" hint="在每台节点上用 bash 以 root 执行。可以用的变量：$RELEASE_VERSION（这次发的版本）、$RELEASE_APP、$RELEASE_ENV、$RELEASE_ID、$RELEASE_ROLLBACK（回滚时是 1）、$BATCH_NODE（节点名）。建议第一行写 set -e，任何一步出错就算这台失败。">
            <textarea className={monoCls} rows={8} value={edit.script} onChange={(e) => setEdit({ ...edit, script: e.target.value })} />
          </Field>
          <Field label="回滚步骤" hint="可以不填：不填时回滚就是用要回到的版本再执行一遍发布步骤。"><textarea className={monoCls} rows={3} value={edit.rollback_script} onChange={(e) => setEdit({ ...edit, rollback_script: e.target.value })} /></Field>
          <Field label="节点之间">
            <div className="flex flex-wrap items-center gap-6">
              <Toggle checked={edit.mode === "serial"} onChange={(v) => setEdit({ ...edit, mode: v ? "serial" : "parallel" })} label="逐台发布（不勾是同时发）" />
              {edit.mode === "serial" && <Toggle checked={edit.stop_on_fail} onChange={(v) => setEdit({ ...edit, stop_on_fail: v })} label="有一台失败就停下" />}
            </div>
          </Field>
          <Field label="每台最长" hint="5 到 1800 秒"><input className={inputCls} style={{ width: 120 }} value={edit.timeout_secs} onChange={(e) => setEdit({ ...edit, timeout_secs: Number(e.target.value.replace(/\D/g, "")) })} /></Field>
          <Field label="保留记录" hint="每个应用保留最近多少次发布（5 到 200）。只能回滚到还留着记录的版本。"><input className={inputCls} style={{ width: 120 }} value={edit.keep} onChange={(e) => setEdit({ ...edit, keep: Number(e.target.value.replace(/\D/g, "")) })} /></Field>
          <Field label="自动发布" hint="给代码仓库用的发布地址在保存后生成。这里填哪些推送会触发：不填是任何推送；填分支名（如 main）只认这个分支；填 tags 只认标签；末尾加 * 按开头匹配（如 v* 或 release/*）。">
            <input className={monoCls} style={{ maxWidth: 260 }} value={edit.hook_ref} onChange={(e) => setEdit({ ...edit, hook_ref: e.target.value })} placeholder="main" />
          </Field>
          <Field label="其他">
            <div className="flex flex-wrap items-center gap-6">
              <Toggle checked={edit.hook_review} onChange={(v) => setEdit({ ...edit, hook_review: v })} label="推送触发的发布先等管理员通过" />
              <Toggle checked={edit.notify} onChange={(v) => setEdit({ ...edit, notify: v })} label="发布结束后发通知" />
            </div>
          </Field>
        </Card>
      )}

      <Card title="应用">
        {(apps.data?.apps ?? []).length === 0 ? <div className="text-sm text-dark-300">还没有应用。点右上角「添加应用」，填上它跑在哪些节点、发布时每台要执行什么。</div> : (
          <div className="overflow-x-auto"><table className={table}>
            <thead><tr><th className={th}>应用</th><th className={th}>环境</th><th className={th}>节点</th><th className={th}>全部节点上的版本</th><th className={th}>最近一次</th><th className={th}></th></tr></thead>
            <tbody>{(apps.data?.apps ?? []).map((a) => (
              <tr key={a.id} style={a.id === open ? { background: "rgba(128,128,128,0.08)" } : undefined}>
                <td className={td}>{a.name}{a.waiting > 0 && <span className="ml-2"><Badge tone="warn">{a.waiting} 个等待审核</Badge></span>}{a.gone > 0 && <span className="block text-xs text-dark-300 mt-1">有 {a.gone} 台节点已从面板删除，发布时会跳过；编辑后保存一次就不再提示。</span>}</td>
                <td className={td}>{a.env || "-"}</td>
                <td className={`${td} whitespace-nowrap`}>{a.servers.length} 台 · {a.mode === "serial" ? "逐台" : "同时"}</td>
                <td className={`${td} font-mono`}>{a.live ?? "-"}</td>
                <td className={td}>{a.last ? <span className="whitespace-nowrap"><Status status={a.last.status} /> <span className="font-mono">{a.last.kind === "rollback" ? "回滚到 " : ""}{a.last.version}</span> <span className="text-dark-300">{when(a.last.created_at)}</span></span> : <span className="text-dark-300">还没有发布过</span>}</td>
                <td className={td} style={{ textAlign: "right", whiteSpace: "nowrap" }}>
                  <Btn kind={a.id === open ? "primary" : "ghost"} onClick={() => openApp(a)}>发布和记录</Btn>{" "}
                  <Btn kind="ghost" onClick={() => setEdit({ ...a })}>编辑</Btn>{" "}
                  <Btn kind="danger" disabled={busy} onClick={() => { if (window.confirm(`确定删除应用「${a.name}」和它的全部发布记录吗？节点上已经发布的程序不受影响。`)) void act(async () => { await api.delete(`/plus/release/apps/${a.id}`); if (open === a.id) setOpen(null); }, `应用「${a.name}」已删除。`); }}>删除</Btn>
                </td>
              </tr>
            ))}</tbody>
          </table></div>
        )}
      </Card>

      {app && (
        <>
          <Card title={`发布「${app.name}」`} actions={<Btn disabled={busy || !version.trim() || (gray && (first.length === 0 || first.length === app.servers.length))} onClick={() => { void publish(); }}>{busy ? "提交中…" : gray ? `先发 ${first.length} 台` : `发到全部 ${app.servers.length} 台`}</Btn>}>
            <div className="space-y-4">
              <div className="flex flex-wrap gap-4">
                <div style={{ flex: "1 1 240px", maxWidth: 320 }}><Field label="版本" hint="标签、分支、提交号或构建号，会作为 $RELEASE_VERSION 交给发布步骤。"><input className={monoCls} value={version} onChange={(e) => setVersion(e.target.value)} placeholder="v1.4.2" /></Field></div>
                <div style={{ flex: "2 1 320px" }}><Field label="备注" hint="可以不填"><input className={inputCls} value={note} onChange={(e) => setNote(e.target.value)} placeholder="这次改了什么" /></Field></div>
              </div>
              <Toggle checked={gray} onChange={setGray} label="先发其中几台（灰度），看着没问题再发其余的" />
              {gray && <NodePicker nodes={all} value={first} onChange={setFirst} only={app.servers} />}
            </div>
          </Card>

          <Card title="自动发布地址" hint={app.hook_hint ? `已经有一个地址（结尾 …${app.hook_hint}）。${app.hook_ref ? `只有 ${app.hook_ref} 的推送会触发` : "任何推送都会触发"}${app.hook_review ? "，触发后先等管理员通过。" : "。"}` : "代码仓库推送时自动发布：生成一个地址，填到 GitHub / GitLab / Gitee 仓库的 Webhook 里（内容类型选 JSON）。"}
            actions={<><Btn kind="ghost" disabled={busy} onClick={() => { if (!app.hook_hint || window.confirm("重新生成后，旧地址立刻失效，仓库里要换成新的。继续？")) void act(async () => { const r = await api.post<{ token: string }>(`/plus/release/apps/${app.id}/hook`, {}); setHook({ app: app.id, url: `${window.location.origin}/api/plus/release/hook/${r.token}` }); }); }}>{app.hook_hint ? "重新生成" : "生成地址"}</Btn>
              {app.hook_hint && <Btn kind="danger" disabled={busy} onClick={() => { if (window.confirm("去掉后，仓库的推送不再触发发布。继续？")) void act(async () => { await api.delete(`/plus/release/apps/${app.id}/hook`); setHook(null); }, "自动发布地址已去掉。"); }}>去掉</Btn>}</>}>
            {hook && hook.app === app.id ? (
              <>
                <Notice kind="info">这个地址只显示这一次，请现在复制。拿到它的人能触发这个应用的发布（发什么版本由推送决定），不能做别的。</Notice>
                <pre className={pre}>{hook.url}</pre>
                <div className="text-sm text-dark-200 mt-3 mb-1">不用仓库的 Webhook、想在自己的流水线里触发，可以直接指定版本：</div>
                <pre className={pre}>{`curl -fsS -X POST '${hook.url}' -H 'Content-Type: application/json' -d '{"version":"v1.4.2"}'`}</pre>
              </>
            ) : <div className="text-sm text-dark-300">{app.hook_hint ? "地址只在生成时显示一次；忘了就重新生成。" : "还没有生成。"}</div>}
          </Card>

          <Card title="发布记录" hint={`保留最近 ${app.keep} 次。`} actions={<Btn kind="ghost" onClick={refresh}>刷新</Btn>}>
            {releases.length === 0 ? <div className="text-sm text-dark-300">还没有发布过。</div> : (
              <div className="overflow-x-auto"><table className={table}>
                <thead><tr><th className={th}>时间</th><th className={th}>版本</th><th className={th}>状态</th><th className={th}>节点</th><th className={th}>谁</th><th className={th}>备注</th><th className={th}></th></tr></thead>
                <tbody>{releases.map((r) => (
                  <tr key={r.id} style={runs?.release === r.id ? { background: "rgba(128,128,128,0.08)" } : undefined}>
                    <td className={`${td} whitespace-nowrap`}>{when(r.created_at)}</td>
                    <td className={`${td} font-mono`}>{r.kind === "rollback" ? "回滚到 " : ""}{r.version}</td>
                    <td className={td}><Status status={r.status} /></td>
                    <td className={`${td} whitespace-nowrap`}>{r.done} / {r.nodes}</td>
                    <td className={td}>{r.source === "webhook" ? `推送触发${r.reviewer ? `，${r.reviewer} 通过` : ""}` : r.by}</td>
                    <td className={td}>{r.reason ? (r.status === "rejected" ? `驳回：${r.reason}` : r.reason) : r.note}</td>
                    <td className={td} style={{ textAlign: "right", whiteSpace: "nowrap" }}>
                      {r.status === "pending_review" ? (
                        <>
                          <Btn disabled={busy} onClick={() => { if (window.confirm(`通过后立刻把 ${r.version} 发到全部 ${app.servers.length} 台节点。继续？`)) void act(async () => { await api.post(`/plus/release/${r.id}/approve`, {}); await started(r.id); }); }}>通过</Btn>{" "}
                          <Btn kind="danger" disabled={busy} onClick={() => { const reason = window.prompt("驳回的原因（可以不填）：", ""); if (reason !== null) void act(() => api.post(`/plus/release/${r.id}/reject`, { reason }).then(() => {}), "已驳回。"); }}>驳回</Btn>
                        </>
                      ) : r.status === "queued" ? (
                        <Btn kind="ghost" disabled={busy} onClick={() => { if (window.confirm(`前一次发布结束后不再发 ${r.version}？`)) void act(() => api.post(`/plus/release/${r.id}/stop`, {}).then(() => {}), "已取消排队。"); }}>取消排队</Btn>
                      ) : r.status === "superseded" ? null : (
                        <>
                          {r.status === "running" && <><Btn kind="danger" disabled={busy} onClick={() => { if (window.confirm("停止这次发布？正在执行的步骤会被终止，还没轮到的节点不再执行。已经发到新版本的节点不会退回去。")) void act(async () => { await api.post(`/plus/release/${r.id}/stop`, {}); await loadRuns(r.id); }, "正在停止，几秒后刷新可看到结果。"); }}>停止</Btn>{" "}</>}
                          <Btn kind="ghost" onClick={() => { void loadRuns(r.id).catch((e) => setError(errText(e))); }}>查看</Btn>{" "}
                          {["gray", "partial", "fail", "interrupted", "stopped"].includes(r.status) && r.done < r.nodes && <Btn kind="ghost" disabled={busy} onClick={() => { if (window.confirm(`把 ${r.version} 发到还没有这个版本的 ${r.nodes - r.done} 台节点？`)) void more(r, "continue"); }}>发其余节点</Btn>}{" "}
                          {["partial", "fail", "interrupted", "stopped"].includes(r.status) && <Btn kind="ghost" disabled={busy} onClick={() => { void more(r, "retry"); }}>补发失败的</Btn>}{" "}
                          {r.kind === "publish" && !["running", "rejected"].includes(r.status) && <Btn kind="ghost" disabled={busy} onClick={() => { void rollback(r); }}>回滚到这版</Btn>}
                        </>
                      )}
                    </td>
                  </tr>
                ))}</tbody>
              </table></div>
            )}
          </Card>

          {runs && (
            <Card title="这次发布在各节点上的执行" hint={runs.rows.length > 1 ? "一次发布可以分几批执行（先发几台、发其余的、补发），每批一条。" : undefined} actions={<Btn kind="ghost" onClick={() => { setRuns(null); setShowing(null); }}>收起</Btn>}>
              {runs.rows.length > 1 && (
                <div className="flex flex-wrap gap-2 mb-3">
                  {runs.rows.map((x, i) => <Btn key={x.id} kind={x.id === showing ? "primary" : "ghost"} onClick={() => setShowing(x.id)}>第 {runs.rows.length - i} 批 · {x.ok}/{x.nodes}</Btn>)}
                  <span className="self-center"><RunStatus status={runs.rows.find((x) => x.id === showing)?.status ?? ""} /></span>
                </div>
              )}
              {showing ? <RunView id={showing} onDone={refresh} /> : <div className="text-sm text-dark-300">这次发布还没有执行过。</div>}
            </Card>
          )}
        </>
      )}
    </Page>
  );
}
