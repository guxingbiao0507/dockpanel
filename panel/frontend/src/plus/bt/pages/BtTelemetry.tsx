// 宝塔式的「面板更新」页：面板更新、面板快照、节点版本、配置差异、错误记录、遥测设置。
// 数据走原版的 /api/update/*、/api/snapshots、/api/drift、/api/telemetry/*。
// 更新和回滚都会重启面板，结果没法从发起的请求里拿到，只能轮询 /api/update/status 里的结论。
import { Fragment, useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { Link, Navigate, useSearchParams } from "react-router-dom";
import { api, ApiError } from "../../../api";
import { useAuth } from "../../../context/AuthContext";
import {
  BtActions, BtBtn, BtCard, BtConfirm, BtDialog, BtNotice, BtPage, BtRow, BtState, BtTable, BtTabs, BtToolbar,
  errText, localTime, useT, type BtColumn,
} from "../kit";

interface Verdict { ok: boolean; stage: string; detail: string; finished_at: string }
interface Status {
  state: "idle" | "in_flight" | "succeeded" | "rolled_back" | "failed";
  target_version?: string; last_log_line?: string | null; attempted_version?: string; reason?: string;
  current_version: string; available_version?: string | null; channel: string;
  last_restore?: (Verdict & { snapshot_id: string }) | null;
  last_panel_update?: (Verdict & { target_version: string }) | null;
}
interface Config {
  telemetry_enabled?: string; telemetry_endpoint?: string; telemetry_installation_id?: string; current_version?: string;
  update_available?: boolean; update_available_version?: string; update_release_notes?: string; update_release_url?: string; update_checked_at?: string;
}
interface Snap { id: string; file_path: string; from_version: string; to_version: string | null; trigger: string; operator: string | null; size_bytes: number; rolled_back_at: string | null; created_at: string }
interface Run {
  id: string; target_version: string; plan: { server_id: string; name: string; agent_version?: string | null }[];
  progress: { server_id: string; status: string; duration_ms?: number | null; error?: string | null }[];
  halt_on_failure: boolean; include_panel: boolean; started_at: string; finished_at?: string | null; outcome?: string | null;
}
interface Node { id: string; name: string; is_local: boolean; status: string; last_seen_at: string | null; agent_version: string | null }
interface FieldDiff { field: string; reference: unknown; current: unknown; sensitive: boolean }
interface Coverage { total_sites: number; backed_up: number; unprotected: number; destinations: number }
interface ServerDrift {
  server_id: string; name: string; in_sync: boolean; note?: string; field_diffs?: FieldDiff[]; only_here?: string[]; only_reference?: string[];
  value_diffs?: { identity: string; fields: FieldDiff[] }[]; coverage?: Coverage; reference_coverage?: Coverage;
}
interface Report { reference: { name: string }; generated_at: string; servers_compared: number; total_drifted_servers: number; note?: string; entities: { entity: string; label: string; servers: ServerDrift[] }[] }
interface TEvent { id: string; event_type: string; category: string; message: string; context: Record<string, unknown>; sent_at: string | null; created_at: string }
interface Stats { total: number; unsent: number; last_24h: number; by_category: { category: string; count: number }[]; by_type: { type: string; count: number }[] }
interface Ask { title: string; body: ReactNode; ok: string; danger?: boolean; run: () => Promise<string | void> }

const idOf = (r: { id: string }) => r.id;
const bare = (v?: string | null) => (v || "").replace(/^v/, "");
const mb = (n: number) => `${(n / 1048576).toFixed(1)} MB`;
/** 更新说明的链接来自外部，只放行正常的 https 网址 */
const safeUrl = (u?: string) => (u && /^https:\/\/[a-z0-9.-]+\//i.test(u) ? u : null);

function useAct() {
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [ok, setOk] = useState("");
  const act = useCallback(async (key: string, fn: () => Promise<string | void>) => {
    setBusy(key);
    setError("");
    setOk("");
    try {
      setOk((await fn()) || "");
    } catch (err) {
      setError(errText(err));
    } finally {
      setBusy("");
    }
  }, []);
  const notices = (
    <>
      {error && <div className="mb-3"><BtNotice kind="error" onClose={() => setError("")}>{error}</BtNotice></div>}
      {ok && <div className="mb-3"><BtNotice kind="ok" onClose={() => setOk("")}>{ok}</BtNotice></div>}
    </>
  );
  return { busy, act, setError, notices };
}
type Act = ReturnType<typeof useAct>["act"];

function AskBox({ ask, busy, act, onDone }: { ask: Ask | null; busy: boolean; act: Act; onDone: () => void }) {
  if (!ask) return null;
  return <BtConfirm title={ask.title} danger={ask.danger} busy={busy} okText={ask.ok} onCancel={onDone} onOk={() => { void act("ask", ask.run).then(onDone); }}>{ask.body}</BtConfirm>;
}

/** 页面共用的更新状态：有更新或回滚在进行时每 2 秒问一次，面板重启时问不到是正常的 */
interface Job { kind: "update" | "rollback"; label: string; before: string; posted: boolean; cut: boolean; error: string }
interface Shared { status: Status | null; statusError: string; unreachable: boolean; refresh: () => Promise<void>; start: (kind: Job["kind"], label: string, post: () => Promise<unknown>) => void }

function useStatus(enabled: boolean) {
  const [status, setStatus] = useState<Status | null>(null);
  const [statusError, setStatusError] = useState("");
  const [unreachable, setUnreachable] = useState(false);
  const [job, setJob] = useState<Job | null>(null);
  const seq = useRef(0);
  const refresh = useCallback(async () => {
    const mine = ++seq.current;
    try {
      const s = await api.get<Status>("/update/status");
      if (mine !== seq.current) return;
      setStatus(s);
      setStatusError("");
      setUnreachable(false);
    } catch (err) {
      if (mine !== seq.current) return;
      setStatusError(errText(err));
      setUnreachable(true);
    }
  }, []);
  useEffect(() => {
    if (!enabled) return;
    void refresh();
    return () => { seq.current++; };
  }, [enabled, refresh]);
  const flying = status?.state === "in_flight" || !!job;
  useEffect(() => {
    if (!enabled || !flying) return;
    // 上一次还没回来就不再发，否则响应慢的时候每次都被当成过期丢掉
    let pending = false;
    const id = window.setInterval(() => {
      if (pending) return;
      pending = true;
      void refresh().finally(() => { pending = false; });
    }, 2000);
    return () => window.clearInterval(id);
  }, [enabled, flying, refresh]);

  const start: Shared["start"] = (kind, label, post) => {
    const old = kind === "update" ? status?.last_panel_update : status?.last_restore;
    setJob({ kind, label, before: old ? `${old.finished_at}|${old.stage}` : "", posted: false, cut: false, error: "" });
    post()
      .then(() => setJob((j) => (j ? { ...j, posted: true } : j)))
      .catch((err) => {
        // 请求中途断开时说不准：可能面板已开始重启，也可能快照没做完就超时，后端随之放弃。不说成功也不说失败，照实提醒
        const cut = !(err instanceof ApiError) || err.status === 0 || err.status >= 502;
        setJob((j) => (j ? { ...j, posted: true, cut, error: cut ? "" : errText(err) } : j));
      });
  };
  return { status, statusError, unreachable, refresh, start, job, setJob };
}

/** 回滚失败时，后端会在说明里写清楚停在了什么状态，这两种要特别讲明白 */
function RestoreHint({ v }: { v: Verdict }) {
  const t = useT();
  if (v.detail.includes("nothing changed")) return <p className="mt-1">{t("面板数据库没有被改动，仍是回滚之前的内容。", "The panel database was not changed.")}</p>;
  if (v.detail.includes("LEFT STOPPED")) return <p className="mt-1">{t("为避免数据再出错，面板服务被特意停着，需要到服务器上处理。", "The panel service was deliberately left stopped; fix it on the server.")}</p>;
  return null;
}

function JobDialog({ job, status, unreachable, onClose }: { job: Job; status: Status | null; unreachable: boolean; onClose: () => void }) {
  const t = useT();
  const v = job.kind === "update" ? status?.last_panel_update : status?.last_restore;
  // 发起之后写下的结论才算数；stage=started 只表示开始了
  const verdict = v && v.stage !== "started" && `${v.finished_at}|${v.stage}` !== job.before ? v : null;
  const name = job.kind === "update" ? t("更新", "Update") : t("回滚", "Rollback");
  const flying = status?.state === "in_flight";
  let line: ReactNode;
  if (job.error) line = <BtNotice kind="error">{t(`没有开始：${job.error}`, `Not started: ${job.error}`)}</BtNotice>;
  else if (verdict) line = (
    <BtNotice kind={verdict.ok ? "ok" : "error"}>
      {verdict.ok ? t(`${name}成功，当前版本 v${status?.current_version}。请刷新页面，换上新的面板界面。`, `${name} succeeded; now on v${status?.current_version}. Reload to get the matching interface.`) : t(`${name}失败（${verdict.stage}）：${verdict.detail}`, `${name} failed (${verdict.stage}): ${verdict.detail}`)}
      {!verdict.ok && job.kind === "rollback" && <RestoreHint v={verdict} />}
    </BtNotice>
  );
  else if (unreachable) line = <BtNotice kind="info">{t("面板正在重启，暂时连不上，恢复后会自动继续。", "The panel is restarting; this continues when it is back.")}</BtNotice>;
  else if (!job.posted && !flying) line = <BtNotice kind="info">{t("正在提交…", "Starting…")}</BtNotice>;
  else if (flying) line = <BtNotice kind="info">{job.kind === "update" ? (status?.last_log_line ? t("正在更新…", "Updating…") : t("正在做更新前的快照，可能要几分钟…", "Taking the pre-update snapshot; this can take minutes…")) : t("正在回滚…", "Rolling back…")}</BtNotice>;
  else if (status?.state === "succeeded" && job.kind === "update") line = <BtNotice kind="info">{t(`v${status.current_version} 已启动，正在做健康检查…`, `v${status.current_version} is up; running health checks…`)}</BtNotice>;
  else line = <BtNotice kind="info">{t(`还没有拿到结论，当前版本 v${status?.current_version || "-"}。如果几分钟后仍是这样，请到服务器上看日志。`, `No verdict yet; running v${status?.current_version || "-"}. If this lasts for minutes, check the server logs.`)}</BtNotice>;
  const over = !!verdict || !!job.error;
  return (
    <BtDialog title={`${name}：${job.label}`} width={640} onClose={onClose}
      footer={<>{verdict?.ok && <BtBtn kind="primary" onClick={() => window.location.reload()}>{t("刷新页面", "Reload")}</BtBtn>}<BtBtn onClick={onClose}>{over ? t("关闭", "Close") : t("后台进行", "Run in background")}</BtBtn></>}>
      {line}
      {!over && job.cut && <div className="mt-3"><BtNotice kind="info">{t("请求中途断开了，不确定有没有真正开始。十几分钟后还没有进展，就到服务器上重启面板服务 dockpanel-api，再重新操作。", "The request was cut off, so it may not have started. If nothing moves for 15 minutes, restart the dockpanel-api service on the server and try again.")}</BtNotice></div>}
      {!over && flying && status?.last_log_line && <pre className="bt-pre mt-3">{status.last_log_line}</pre>}
      <ul className="bt-tips mt-3">
        {job.kind === "update" && <li>{t("步骤：做快照 → 下载并校验 → 换上新程序并重启 → 健康检查，不通过会自动换回旧版本。", "Steps: snapshot, download and verify, swap and restart, health check with automatic rollback.")}</li>}
        {job.kind === "update" && <li>{t("快照做完之前不要刷新或关闭浏览器页面，否则更新可能中断；之后就不受影响了。", "Do not reload or close the browser page until the snapshot is done, or the update may be aborted.")}</li>}
        <li>{t("关掉这个窗口不影响进行，结果会显示在「面板更新」页签。网站不受影响，面板会短暂打不开。", "Closing this does not stop it; the result appears under Panel update. Sites keep running, the panel is briefly unavailable.")}</li>
      </ul>
    </BtDialog>
  );
}

/* ── 面板更新 ─────────────────────────────────────── */

function PanelUpdate({ s }: { s: Shared }) {
  const t = useT();
  const { busy, act, setError, notices } = useAct();
  const [config, setConfig] = useState<Config | null>(null);
  const [failed, setFailed] = useState(false);
  const [ask, setAsk] = useState(false);
  const { status, statusError, unreachable, refresh } = s;

  const load = useCallback(async () => {
    try {
      const c = await api.get<Config>("/telemetry/config");
      setConfig(c);
      setFailed(false);
      return c;
    } catch (err) {
      setFailed(true);
      setError(errText(err));
      return null;
    }
  }, [setError]);
  useEffect(() => { void load(); }, [load]);

  const check = () => act("check", async () => {
    const before = config?.update_checked_at;
    await api.post("/update/manual-check", {});
    const [c] = await Promise.all([load(), refresh()]);
    // 连不上更新服务器时后端也回成功，只是检查时间没变，不能说成「已是最新」
    if (!c || c.update_checked_at === before) throw new Error(t("没有检查成功，可能连不上 GitHub，请稍后再试", "The check did not complete; GitHub may be unreachable. Try again later."));
    return c.update_available ? t(`发现新版本 v${c.update_available_version}`, `v${c.update_available_version} is available`) : t("已是最新版本", "You are on the latest version");
  });
  const channel = (next: string) => act("channel", async () => {
    await api.put("/update/channel", { channel: next });
    await refresh();
    return t("更新通道已保存", "Channel saved");
  });
  // 有没有更新只看后端算好的 update_available，存着的版本号可能已经过时
  const next = config?.update_available ? config.update_available_version : undefined;
  const flying = status?.state === "in_flight";
  const target = status?.target_version || "";
  const url = safeUrl(config?.update_release_url);
  const verdicts = [
    ...(status?.last_panel_update ? [{ v: status.last_panel_update as Verdict, name: t(`更新到 v${bare(status.last_panel_update.target_version)}`, `Update to v${bare(status.last_panel_update.target_version)}`), restore: false }] : []),
    ...(status?.last_restore ? [{ v: status.last_restore as Verdict, name: t("快照回滚", "Snapshot rollback"), restore: true }] : []),
  ].sort((a, b) => b.v.finished_at.localeCompare(a.v.finished_at));
  return (
    <BtCard>
      {notices}
      {unreachable && <div className="mb-3"><BtNotice kind="error">{t(`更新状态获取失败：${statusError}`, `Update status: ${statusError}`)} <button type="button" className="bt-link" onClick={() => { void refresh(); }}>{t("重试", "Retry")}</button></BtNotice></div>}
      {flying && <div className="mb-3"><BtNotice kind="info">{target.startsWith("rollback:") ? t("正在回滚到快照…", "Rolling back to a snapshot…") : t(`正在更新到 v${bare(target)}…`, `Updating to v${bare(target)}…`)}{status?.last_log_line && <span className="block font-mono text-xs mt-1 break-all">{status.last_log_line}</span>}</BtNotice></div>}
      {!config ? <div className="bt-empty">{failed ? <>{t("加载失败。", "Could not load. ")}<button type="button" className="bt-link" onClick={() => { setError(""); void load(); }}>{t("重试", "Retry")}</button></> : t("加载中…", "Loading…")}</div> : (
        <>
          <dl className="bt-kv mb-4">
            <div><dt>{t("当前版本", "Installed")}</dt><dd>v{bare(status?.current_version || config.current_version) || "-"}</dd></div>
            <div><dt>{t("最新版本", "Latest")}</dt><dd className={next ? "text-warn-500" : undefined}>{next ? `v${next}` : config.update_checked_at ? t("没有发现新版本", "No newer version found") : t("还没检查过", "Not checked yet")}</dd></div>
            <div><dt>{t("上次检查", "Last checked")}</dt><dd>{config.update_checked_at ? localTime(config.update_checked_at) : "-"}</dd></div>
          </dl>
          <BtToolbar>
            <BtBtn kind="primary" disabled={!next || !status || flying || !!busy} onClick={() => setAsk(true)}>{next ? t(`更新到 v${next}`, `Update to v${next}`) : t("立即更新", "Update now")}</BtBtn>
            <BtBtn disabled={!!busy} onClick={() => { void check(); }}>{busy === "check" ? t("检查中…", "Checking…") : t("检查更新", "Check for updates")}</BtBtn>
            <span className="flex-1" />
            <label className="inline-flex items-center gap-2">{t("更新通道", "Channel")}
              <select className="bt-select" style={{ width: "auto" }} value={status?.channel || ""} disabled={!status || !!busy} onChange={(e) => { void channel(e.target.value); }}>
                {!status && <option value="">-</option>}
                <option value="stable">{t("正式版", "Stable")}</option>
                <option value="candidate">{t("测试版", "Candidate")}</option>
                <option value="hold">{t("暂停自动检查", "Hold")}</option>
              </select>
            </label>
          </BtToolbar>
          {next && (
            <div className="bt-section mb-4">
              <h3 className="bt-section-title mb-2">{t(`v${next} 更新说明`, `v${next} release notes`)}{url && <a className="bt-link ml-3 text-xs font-normal" href={url} target="_blank" rel="noopener noreferrer">{t("在 GitHub 查看", "View on GitHub")}</a>}</h3>
              <pre className="bt-pre" style={{ maxHeight: 320, whiteSpace: "pre-wrap" }}>{config.update_release_notes || t("（没有说明）", "(none)")}</pre>
            </div>
          )}
        </>
      )}
      {verdicts.length > 0 && (
        <>
          <h3 className="bt-section-title mb-2">{t("最近的结果", "Recent results")}</h3>
          {verdicts.map(({ v, name, restore }) => (
            <div key={name} className="mb-3">
              {v.stage === "started" ? <BtNotice kind="info">{t(`${name}：${localTime(v.finished_at)} 开始，还没有结果`, `${name}: started ${localTime(v.finished_at)}, no result yet`)}</BtNotice> : (
                <BtNotice kind={v.ok ? "ok" : "error"}>
                  {t(`${name}：${v.ok ? "成功" : "失败"}，${localTime(v.finished_at)}`, `${name}: ${v.ok ? "succeeded" : "failed"}, ${localTime(v.finished_at)}`)}
                  {!v.ok && <p className="mt-1 break-words">{t(`停在 ${v.stage} 这一步：${v.detail}`, `At stage ${v.stage}: ${v.detail}`)}</p>}
                  {!v.ok && restore && <RestoreHint v={v} />}
                </BtNotice>
              )}
            </div>
          ))}
        </>
      )}
      {!flying && (status?.state === "rolled_back" || status?.state === "failed") && !verdicts.some((x) => !x.v.ok) && (
        <div className="mb-3"><BtNotice kind="error">{status.state === "rolled_back" ? t(`更新到 v${bare(status.attempted_version)} 没有成功，已退回当前版本。`, `The update to v${bare(status.attempted_version)} did not take; the panel is on its previous version.`) : t(`上次更新失败：${status.reason || "没有给出原因"}`, `The last update failed: ${status.reason || "no reason given"}`)}</BtNotice></div>
      )}
      <ul className="bt-tips mt-3">
        <li>{t("更新前自动做面板快照，新版本启动后检查不通过会自动换回旧版本。", "A snapshot is taken first, and a failed health check restores the old version.")}</li>
        <li>{t("测试版会收到还没正式发布的版本，正式环境请用正式版。暂停自动检查时仍可以手动检查，各节点的自动更新也会一起停。", "Candidate includes pre-releases. Hold stops automatic checks and node auto-updates; manual checks still work.")}</li>
      </ul>
      {ask && next && (
        <BtConfirm title={t("更新面板", "Update panel")} okText={t("开始更新", "Update")} onCancel={() => setAsk(false)} onOk={() => { setAsk(false); s.start("update", `v${next}`, () => api.post("/update/apply", { target_version: `v${next}` })); }}>
          <p>{t(`确定把面板从 v${bare(status?.current_version)} 更新到 v${next} 吗？会先做快照，再下载、替换并重启面板。`, `Update the panel from v${bare(status?.current_version)} to v${next}? It takes a snapshot, then downloads, swaps and restarts.`)}</p>
          <p className="mt-2">{t("面板会短暂打不开，正在面板里进行的任务（备份、部署等）会被打断；网站不受影响。更新后可以在「面板快照」里回滚。", "The panel is briefly unavailable and tasks running in it are interrupted; sites are not affected. You can roll back from Snapshots.")}</p>
        </BtConfirm>
      )}
    </BtCard>
  );
}

/* ── 面板快照 ─────────────────────────────────────── */

function Snapshots({ s }: { s: Shared }) {
  const t = useT();
  const { busy, act, setError, notices } = useAct();
  const [rows, setRows] = useState<Snap[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [ask, setAsk] = useState<Ask | null>(null);
  const [back, setBack] = useState<Snap | null>(null);
  const flying = s.status?.state === "in_flight";
  const load = useCallback(async () => {
    try {
      setRows(await api.get<Snap[]>("/snapshots"));
      setFailed(false);
    } catch (err) {
      setRows((old) => old || []);
      setFailed(true);
      setError(errText(err));
    }
  }, [setError]);
  // 更新开始或结束时列表会变，重新取
  useEffect(() => { void load(); }, [load, flying]);

  const why = (r: Snap) => (r.trigger === "manual" ? t("手动创建", "Manual") : r.trigger.startsWith("pre-update:") ? t(`更新到 v${bare(r.trigger.slice(11))} 之前`, `Before v${bare(r.trigger.slice(11))}`) : r.trigger);
  const columns: BtColumn<Snap>[] = [
    { key: "time", title: t("创建时间", "Created"), sort: (r) => r.created_at, render: (r) => localTime(r.created_at) },
    { key: "ver", title: t("快照里的版本", "Version"), sort: (r) => r.from_version, render: (r) => <span className="font-medium">v{bare(r.from_version)}</span> },
    { key: "why", title: t("来由", "Reason"), render: why },
    { key: "size", title: t("大小", "Size"), sort: (r) => r.size_bytes, render: (r) => mb(r.size_bytes) },
    { key: "who", title: t("操作人", "By"), render: (r) => r.operator || "-" },
    { key: "used", title: t("回滚过", "Rolled back"), render: (r) => (r.rolled_back_at ? localTime(r.rolled_back_at) : "-") },
    {
      key: "ops", title: t("操作", "Actions"), align: "right",
      render: (r) => <BtActions actions={[
        { label: t("回滚", "Roll back"), danger: true, disabled: flying || !s.status || !!busy, title: flying ? t("有更新或回滚正在进行", "An update or rollback is running") : undefined, onClick: () => setBack(r) },
        { label: t("删除", "Delete"), danger: true, disabled: flying || !!busy, onClick: () => setAsk({
          title: t("删除快照", "Delete snapshot"), ok: t("删除", "Delete"), danger: true,
          body: <p>{t(`确定删除 ${localTime(r.created_at)} 的快照（v${bare(r.from_version)}）吗？快照文件会从服务器上删除，不能恢复，之后也不能再回滚到它。`, `Delete the snapshot from ${localTime(r.created_at)} (v${bare(r.from_version)})? The file is removed for good and you can no longer roll back to it.`)}</p>,
          run: async () => { await api.delete(`/snapshots/${r.id}`); await load(); return t("快照已删除", "Snapshot deleted"); },
        }) },
      ]} />,
    },
  ];
  return (
    <BtCard>
      {notices}
      <BtToolbar>
        <BtBtn kind="primary" disabled={!!busy || flying} onClick={() => { void act("create", async () => { await api.post("/snapshots", {}); await load(); return t("快照已创建", "Snapshot created"); }); }}>{busy === "create" ? t("创建中…", "Creating…") : t("创建快照", "Create snapshot")}</BtBtn>
        <span className="flex-1" />
        <BtBtn disabled={!!busy} onClick={() => { void act("refresh", load); }}>{t("刷新", "Refresh")}</BtBtn>
      </BtToolbar>
      <BtTable rows={rows || []} columns={columns} rowKey={idOf} loading={rows === null} empty={failed ? t("加载失败，请刷新重试", "Could not load; refresh to retry") : t("还没有快照", "No snapshots")} />
      <ul className="bt-tips mt-3">
        <li>{t("快照包含面板程序、/etc/dockpanel 里的配置和面板数据库，不包含网站文件和网站数据库，不能代替网站备份。", "A snapshot holds the panel programs, /etc/dockpanel and the panel database, not your sites or their databases.")}</li>
        <li>{t("保留 7 天，过期自动清理，但至少留最近 3 个。存放在 /var/backups/dockpanel/snapshots/，里面有密钥，不要外传。", "Kept for 7 days, always at least the latest 3, in /var/backups/dockpanel/snapshots/. They contain secrets.")}</li>
      </ul>
      <AskBox ask={ask} busy={busy === "ask"} act={act} onDone={() => setAsk(null)} />
      {back && (
        <BtConfirm title={t("回滚面板", "Roll back panel")} danger okText={t("回滚", "Roll back")} onCancel={() => setBack(null)}
          onOk={() => { const r = back; setBack(null); s.start("rollback", `v${bare(r.from_version)}，${localTime(r.created_at)}`, () => api.post("/update/rollback", { snapshot_id: r.id })); }}>
          <p>{t(`确定把面板回滚到 ${localTime(back.created_at)} 的快照（v${bare(back.from_version)}）吗？面板程序、配置和面板数据库都会换成当时的内容，面板会停止并重启。`, `Roll the panel back to the snapshot from ${localTime(back.created_at)} (v${bare(back.from_version)})? Programs, config and panel database are replaced and the panel restarts.`)}</p>
          <p className="mt-2">{t("这个时间之后在面板里新建或修改的内容（网站、数据库、用户、计划任务等记录）都会从面板里消失。网站文件和网站本身的数据库不动。", "Anything created or changed in the panel since then (site, database, user and cron records) disappears from it. Site files and site databases are untouched.")}</p>
          <p className="mt-2">{t("回滚前的面板数据库会另存到服务器的 /var/lib/dockpanel/ 下（pre-rollback 开头的文件），反悔时只能到服务器上手动恢复。", "The current panel database is saved under /var/lib/dockpanel/ (pre-rollback…); undoing this means restoring it by hand on the server.")}</p>
        </BtConfirm>
      )}
    </BtCard>
  );
}

/* ── 节点版本 ─────────────────────────────────────── */

function Fleet({ s }: { s: Shared }) {
  const t = useT();
  const { busy, act, setError, notices } = useAct();
  const [nodes, setNodes] = useState<Node[] | null>(null);
  const [runs, setRuns] = useState<Run[] | null>(null);
  const [auto, setAuto] = useState<boolean | null>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [form, setForm] = useState<{ version: string; halt: boolean; panel: boolean } | null>(null);
  const [view, setView] = useState("");
  const [ask, setAsk] = useState<Ask | null>(null);
  const seq = useRef(0);
  const current = bare(s.status?.current_version);
  const available = bare(s.status?.available_version);

  const load = useCallback(async (quiet = false) => {
    const mine = ++seq.current;
    const [n, r, c] = await Promise.allSettled([api.get<Node[]>("/drift/servers"), api.get<Run[]>("/update/fleet"), api.get<Record<string, string>>("/settings")]);
    if (mine !== seq.current) return;
    if (n.status === "fulfilled") setNodes(n.value); else setNodes((old) => old || []);
    if (r.status === "fulfilled") setRuns(r.value); else setRuns((old) => old || []);
    if (c.status === "fulfilled") setAuto(c.value.agent_auto_update_enabled === "true");
    if (quiet) return;
    setErrors({
      ...(n.status === "rejected" ? { nodes: errText(n.reason) } : {}),
      ...(r.status === "rejected" ? { runs: errText(r.reason) } : {}),
      ...(c.status === "rejected" ? { auto: errText(c.reason) } : {}),
    });
  }, []);
  useEffect(() => { void load(); return () => { seq.current++; }; }, [load]);
  const running = !!runs?.some((r) => !r.outcome);
  useEffect(() => {
    if (!running) return;
    const id = window.setInterval(() => { void load(true); }, 10000);
    return () => window.clearInterval(id);
  }, [running, load]);

  const valid = !!form && /^v\d+\.\d+\.\d+(-rc\.\d+)?$/.test(form.version.trim());
  const canPanel = !!form && !!available && bare(form.version.trim()) === available;
  const submit = () => act("fleet", async () => {
    if (!form) return;
    const r = await api.post<{ plan_size: number }>("/update/fleet", { target_version: form.version.trim(), halt_on_failure: form.halt, include_panel: form.panel && canPanel });
    setForm(null);
    await load();
    return t(`已开始更新 ${r.plan_size} 个节点`, `Updating ${r.plan_size} node(s)`);
  });
  const outcome = (r: Run) => (r.outcome === "success" ? <span className="text-rust-400">{t("全部成功", "Success")}</span> : r.outcome === "partial" ? <span className="text-warn-500">{t("部分失败", "Partly failed")}</span> : r.outcome === "halted" ? <span className="text-danger-500">{t("遇到失败已停止", "Halted")}</span> : r.outcome || <span className="text-warn-500">{t("进行中", "Running")}</span>);
  const stepName: Record<string, [string, string]> = { pending: ["等待", ""], updating: ["更新中", "text-warn-500"], succeeded: ["成功", "text-rust-400"], failed: ["失败", "text-danger-500"], skipped: ["已跳过", "text-dark-300"] };
  const nodeCols: BtColumn<Node>[] = [
    { key: "name", title: t("节点", "Node"), sort: (n) => n.name, render: (n) => <span className="font-medium">{n.name}{n.is_local && <span className="bt-tag ml-2">{t("面板所在", "Panel")}</span>}</span> },
    { key: "status", title: t("状态", "Status"), sort: (n) => n.status, render: (n) => (n.is_local || n.status === "online" ? <span className="text-rust-400">{t("在线", "Online")}</span> : <span className="text-danger-500">{n.status === "offline" ? t("离线", "Offline") : n.status}</span>) },
    { key: "ver", title: t("节点程序版本", "Agent version"), sort: (n) => n.agent_version || "", render: (n) => (n.agent_version ? <span className={current && bare(n.agent_version) !== current ? "text-warn-500" : undefined}>v{bare(n.agent_version)}{current && bare(n.agent_version) !== current && t("（和面板不一致）", " (differs from panel)")}</span> : "-") },
    { key: "seen", title: t("最近在线", "Last seen"), render: (n) => (n.last_seen_at ? localTime(n.last_seen_at) : "-") },
  ];
  const count = (r: Run, status: string) => r.progress.filter((p) => p.status === status).length;
  const runCols: BtColumn<Run>[] = [
    { key: "time", title: t("开始时间", "Started"), sort: (r) => r.started_at, render: (r) => localTime(r.started_at) },
    { key: "ver", title: t("目标版本", "Target"), render: (r) => r.target_version },
    { key: "n", title: t("节点", "Nodes"), render: (r) => t(`共 ${r.plan.length} 个，成功 ${count(r, "succeeded")}，失败 ${count(r, "failed")}，跳过 ${count(r, "skipped")}`, `${r.plan.length}: ${count(r, "succeeded")} ok, ${count(r, "failed")} failed, ${count(r, "skipped")} skipped`) },
    { key: "out", title: t("结果", "Outcome"), render: outcome },
    { key: "ops", title: t("操作", "Actions"), align: "right", render: (r) => <BtActions actions={[{ label: t("详情", "Details"), onClick: () => setView(r.id) }]} /> },
  ];
  const shown = runs?.find((r) => r.id === view);
  const remote = nodes?.filter((n) => !n.is_local).length || 0;
  return (
    <>
      <BtCard>
        {!form && notices}
        {Object.entries(errors).map(([k, e]) => <div key={k} className="mb-3"><BtNotice kind="error">{k === "nodes" ? t("节点列表", "Nodes") : k === "runs" ? t("更新记录", "Update runs") : t("自动更新设置", "Auto-update setting")}{t("加载失败：", " could not load: ")}{e}</BtNotice></div>)}
        <BtToolbar>
          <BtBtn kind="primary" disabled={!s.status || !remote || running || !!busy} onClick={() => { setError(""); setForm({ version: `v${current}`, halt: true, panel: false }); }}>{t("更新节点", "Update nodes")}</BtBtn>
          <span className="inline-flex items-center gap-2 ml-2">{t("节点自动更新", "Node auto-update")}
            {auto === null ? <span className="text-dark-300">{errors.auto ? t("未知", "Unknown") : "…"}</span> : <BtState on={auto} onText={t("已开启", "On")} offText={t("已关闭", "Off")} title={t("点击切换", "Click to switch")} onClick={busy ? undefined : () => setAsk({
              title: auto ? t("关闭节点自动更新", "Turn off auto-update") : t("开启节点自动更新", "Turn on auto-update"), ok: auto ? t("关闭", "Turn off") : t("开启", "Turn on"), danger: auto,
              body: <p>{auto ? t("关闭后，面板更新了其他节点也不会跟着更新，要自己点「更新节点」。随时可以再打开。", "Nodes will no longer follow the panel's version; update them by hand. You can turn it back on any time.") : t("开启后，其他节点会在 6 小时内自动更新到和面板相同的版本，更新时节点程序会重启，不通过检查会自动退回旧版本。网站不受影响。", "Other nodes update to the panel's version within 6 hours. Their agent restarts, with automatic rollback on failure. Sites are not affected.")}</p>,
              run: async () => { await api.put("/settings", { agent_auto_update_enabled: auto ? "false" : "true" }); await load(); return auto ? t("节点自动更新已关闭", "Auto-update is off") : t("节点自动更新已开启", "Auto-update is on"); },
            })} />}
          </span>
          <span className="flex-1" />
          <BtBtn disabled={!!busy} onClick={() => { void act("refresh", () => load()); }}>{t("刷新", "Refresh")}</BtBtn>
        </BtToolbar>
        <BtTable rows={nodes || []} columns={nodeCols} rowKey={idOf} loading={nodes === null} empty={errors.nodes ? t("加载失败，请刷新重试", "Could not load") : t("没有节点", "No nodes")} />
        <ul className="bt-tips mt-3">
          <li>{t("面板所在服务器的节点程序跟着面板一起更新，这里的更新只针对其他节点，且只包括最近 5 分钟内在线的。", "The panel server's agent updates with the panel; this updates other nodes seen in the last 5 minutes.")}</li>
          {s.status?.channel === "hold" && <li>{t("更新通道现在是「暂停自动检查」，节点自动更新不会执行。", "The channel is on hold, so auto-update does not run.")}</li>}
        </ul>
      </BtCard>
      <BtCard>
        <h3 className="bt-section-title mb-3">{t("更新记录", "Update runs")}</h3>
        <BtTable rows={runs || []} columns={runCols} rowKey={idOf} loading={runs === null} empty={errors.runs ? t("加载失败，请刷新重试", "Could not load") : t("还没有更新过节点", "No runs yet")} />
      </BtCard>
      {form && (
        <BtDialog title={t("更新节点", "Update nodes")} width={580} onClose={() => setForm(null)}
          footer={<><BtBtn onClick={() => setForm(null)}>{t("取消", "Cancel")}</BtBtn><BtBtn kind="primary" disabled={!valid || busy === "fleet"} onClick={() => { void submit(); }}>{busy === "fleet" ? t("提交中…", "Starting…") : t("开始更新", "Update")}</BtBtn></>}>
          {notices}
          <BtRow label={t("目标版本", "Target")} required hint={t(`格式如 v1.2.3，默认是面板当前的版本。${available && available !== current ? `面板可更新到 v${available}。` : ""}`, `Like v1.2.3; defaults to the panel's version.${available && available !== current ? ` v${available} is available.` : ""}`)}><input className="bt-input font-mono" value={form.version} onChange={(e) => setForm({ ...form, version: e.target.value })} /></BtRow>
          <BtRow label={t("选项", "Options")}>
            <span className="flex flex-col items-start gap-2 pt-1.5">
              <label className="inline-flex items-center gap-2 cursor-pointer"><input type="checkbox" checked={form.halt} onChange={(e) => setForm({ ...form, halt: e.target.checked })} style={{ accentColor: "#17863a" }} />{t("有节点失败就停下，不再更新后面的", "Stop at the first failure")}</label>
              <label className={`inline-flex items-center gap-2 ${canPanel ? "cursor-pointer" : "text-dark-300"}`}><input type="checkbox" checked={form.panel && canPanel} disabled={!canPanel} onChange={(e) => setForm({ ...form, panel: e.target.checked })} style={{ accentColor: "#17863a" }} />{t("节点全部成功后，把面板也更新到这个版本", "Update the panel too, after all nodes succeed")}</label>
              {!canPanel && <span className="bt-row-hint">{t("只有目标版本是面板可更新的新版本时才能勾选。", "Only when the target is the panel's available update.")}</span>}
            </span>
          </BtRow>
          <ul className="bt-tips">
            <li>{t("在线且版本不同的节点会一个接一个更新，从版本最旧的开始。更新时节点程序会重启，网站不受影响。", "Online nodes on another version update one at a time, oldest first. Their agent restarts; sites are not affected.")}</li>
            <li>{t("填比节点更旧的版本会把节点降级。节点更新没有一键撤销，检查不通过时会自动退回旧版本。", "An older target downgrades nodes. There is no one-click undo; a failed check reverts automatically.")}</li>
          </ul>
        </BtDialog>
      )}
      {shown && (
        <BtDialog title={t(`节点更新详情：${shown.target_version}`, `Run details: ${shown.target_version}`)} width={760} onClose={() => setView("")}>
          <dl className="bt-kv mb-4">
            <div><dt>{t("结果", "Outcome")}</dt><dd>{outcome(shown)}</dd></div>
            <div><dt>{t("开始", "Started")}</dt><dd>{localTime(shown.started_at)}</dd></div>
            <div><dt>{t("结束", "Finished")}</dt><dd>{shown.finished_at ? localTime(shown.finished_at) : "-"}</dd></div>
            <div><dt>{t("包括面板", "Includes panel")}</dt><dd>{shown.include_panel ? t("是", "Yes") : t("否", "No")}</dd></div>
          </dl>
          <ul className="text-sm">
            {shown.plan.map((n) => {
              const p = shown.progress.find((x) => x.server_id === n.server_id);
              const [zh, cls] = stepName[p?.status || "pending"] || [p?.status || "", ""];
              return (
                <li key={n.server_id} className="py-2">
                  <span className="font-medium">{n.name}</span>　<span className="text-dark-300">{n.agent_version ? `v${bare(n.agent_version)}` : "-"} → {shown.target_version}</span>　<span className={cls}>{t(zh, p?.status || "pending")}</span>{p?.duration_ms != null && `　${(p.duration_ms / 1000).toFixed(0)} s`}
                  {p?.error && <p className="text-danger-500 break-words">{p.error}</p>}
                </li>
              );
            })}
          </ul>
        </BtDialog>
      )}
      <AskBox ask={ask} busy={busy === "ask"} act={act} onDone={() => setAsk(null)} />
    </>
  );
}

/* ── 配置差异 ─────────────────────────────────────── */

const ENTITIES: Record<string, string> = { alert_rules: "告警规则", sites: "网站", crons: "计划任务", backup_coverage: "备份覆盖" };
const NOTES: [string, string][] = [
  ["No explicit configuration here", "这个节点没有单独设置（用的是默认值），参照节点有"],
  ["Configured here but the reference", "这个节点有设置，参照节点没有"],
  ["Neither server has explicit", "两边都没有单独设置，都是默认值"],
  ["Only one server is available", "只有一个节点，添加更多节点后才能比较"],
];

function Diffs({ fields }: { fields: FieldDiff[] }) {
  const t = useT();
  const val = (v: unknown, secret: boolean) => {
    if (secret) return v === "unset" ? t("没设", "unset") : t("已设", "set"); // 密钥只比较有没有设，后端不返回内容
    if (v === null || v === undefined) return "-";
    if (typeof v === "boolean") return v ? t("开", "on") : t("关", "off");
    return typeof v === "object" ? JSON.stringify(v) : String(v);
  };
  return (
    <div className="bt-table-wrap mt-1"><table className="bt-table">
      <thead><tr><th>{t("设置项", "Field")}</th><th>{t("参照节点", "Reference")}</th><th>{t("这个节点", "This node")}</th></tr></thead>
      <tbody>{fields.map((f) => <tr key={f.field}><td className="font-mono">{f.field}</td><td>{val(f.reference, f.sensitive)}</td><td className="text-warn-500">{val(f.current, f.sensitive)}</td></tr>)}</tbody>
    </table></div>
  );
}

function Drift() {
  const t = useT();
  const [nodes, setNodes] = useState<Node[] | null>(null);
  const [ref, setRef] = useState("");
  const [report, setReport] = useState<Report | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const seq = useRef(0);
  const loadNodes = useCallback(() => {
    api.get<Node[]>("/drift/servers").then((d) => { setNodes(d); setError(""); setRef((r) => r || d.find((n) => n.is_local)?.id || d[0]?.id || ""); }).catch((err) => setError(errText(err)));
  }, []);
  useEffect(() => { loadNodes(); return () => { seq.current++; }; }, [loadNodes]);
  const compare = async () => {
    const mine = ++seq.current;
    setLoading(true);
    setError("");
    try {
      const d = await api.get<Report>(`/drift?reference=${encodeURIComponent(ref)}`);
      if (mine === seq.current) setReport(d);
    } catch (err) {
      if (mine === seq.current) { setReport(null); setError(errText(err)); }
    } finally {
      if (mine === seq.current) setLoading(false);
    }
  };
  const note = (n: string) => t(NOTES.find(([en]) => n.startsWith(en))?.[1] || n, n);
  const cover = (c: Coverage) => t(`${c.total_sites} 个网站，已备份 ${c.backed_up}，未备份 ${c.unprotected}，备份位置 ${c.destinations} 个`, `${c.total_sites} sites, ${c.backed_up} backed up, ${c.unprotected} unprotected, ${c.destinations} destinations`);
  return (
    <BtCard>
      {error && <div className="mb-3"><BtNotice kind="error" onClose={() => setError("")}>{error}</BtNotice></div>}
      {nodes && nodes.length < 2 ? <div className="bt-empty">{t("至少要有两个节点才能比较。", "At least two nodes are needed.")} <Link className="bt-link" to="/servers">{t("去添加节点", "Add a node")}</Link></div> : (
        <BtToolbar>
          <label className="inline-flex items-center gap-2">{t("参照节点", "Reference")}
            <select className="bt-select" style={{ width: "auto" }} value={ref} disabled={!nodes} onChange={(e) => { seq.current++; setLoading(false); setRef(e.target.value); setReport(null); }}>
              {!nodes && <option value="">{error ? t("加载失败", "Could not load") : t("加载中…", "Loading…")}</option>}
              {nodes?.map((n) => <option key={n.id} value={n.id}>{n.name}</option>)}
            </select>
          </label>
          {nodes || !error ? <BtBtn kind="primary" disabled={!ref || loading} onClick={() => { void compare(); }}>{loading ? t("比较中…", "Comparing…") : t("开始比较", "Compare")}</BtBtn> : <BtBtn onClick={loadNodes}>{t("重试", "Retry")}</BtBtn>}
        </BtToolbar>
      )}
      {report && (
        <>
          <p className="mb-3">{report.note ? note(report.note) : t(`和「${report.reference.name}」比较了 ${report.servers_compared} 个节点，${report.total_drifted_servers} 个有差异。${localTime(report.generated_at)}`, `Compared ${report.servers_compared} node(s) with ${report.reference.name}; ${report.total_drifted_servers} differ. ${localTime(report.generated_at)}`)}</p>
          {report.entities.map((e) => (
            <div key={e.entity} className="bt-section mb-4">
              <h3 className="bt-section-title mb-2">{t(ENTITIES[e.entity] || e.label, e.label)}</h3>
              {!e.servers.length && <p className="text-dark-300">{t("没有可比较的节点", "Nothing to compare")}</p>}
              {e.servers.map((n) => (
                <div key={n.server_id} className="py-2 text-sm">
                  <p><span className="font-medium">{n.name}</span>　{n.in_sync ? <span className="text-rust-400">{t("一致", "In sync")}</span> : <span className="text-warn-500">{t("有差异", "Differs")}</span>}{n.note && <span className="text-dark-300">　{note(n.note)}</span>}</p>
                  {n.coverage && <p className="mt-1">{t("这个节点：", "This node: ")}{cover(n.coverage)}{n.reference_coverage && <><br />{t("参照节点：", "Reference: ")}{cover(n.reference_coverage)}</>}</p>}
                  {!!n.only_here?.length && <p className="mt-1 break-words">{t("只有这个节点有：", "Only here: ")}{n.only_here.join("、")}</p>}
                  {!!n.only_reference?.length && <p className="mt-1 break-words">{t("这个节点缺少：", "Missing here: ")}{n.only_reference.join("、")}</p>}
                  {!!n.field_diffs?.length && <Diffs fields={n.field_diffs} />}
                  {n.value_diffs?.map((d) => <Fragment key={d.identity}><p className="mt-2 font-mono">{d.identity}</p><Diffs fields={d.fields} /></Fragment>)}
                </div>
              ))}
            </div>
          ))}
        </>
      )}
      <ul className="bt-tips mt-3"><li>{t("只比较、不修改。比较的是面板里记录的告警规则、网站设置、计划任务和备份情况；密钥只比较有没有设，不显示内容。", "Read-only. Compares alert rules, site settings, cron jobs and backup coverage as recorded in the panel; secrets are compared by presence only.")}</li></ul>
    </BtCard>
  );
}

/* ── 错误记录 ─────────────────────────────────────── */

const TYPES: Record<string, string> = { panic: "崩溃", error: "错误", warning: "警告", info: "信息" };
const CATS: Record<string, string> = { agent: "节点程序", api: "面板服务", database: "数据库", ssl: "证书", docker: "Docker", mail: "邮件", security: "安全", nginx: "Nginx", backup: "备份", general: "其他" };
const LIMIT = 25;

function Events() {
  const t = useT();
  const { busy, act, setError, notices } = useAct();
  const [rows, setRows] = useState<TEvent[] | null>(null);
  const [total, setTotal] = useState(0);
  const [failed, setFailed] = useState(false);
  const [stats, setStats] = useState<Stats | null>(null);
  const [page, setPage] = useState(0);
  // 后端同时收到分类和级别时只认分类，所以两种筛选合成一个下拉，只能选一种
  const [filter, setFilter] = useState("");
  const [nonce, setNonce] = useState(0);
  const [detail, setDetail] = useState<TEvent | null>(null);
  const [ask, setAsk] = useState<Ask | null>(null);

  useEffect(() => {
    let gone = false;
    const q = filter ? `&${filter.startsWith("c:") ? "category" : "event_type"}=${encodeURIComponent(filter.slice(2))}` : "";
    api.get<{ events: TEvent[]; total: number }>(`/telemetry/events?limit=${LIMIT}&offset=${page * LIMIT}${q}`)
      .then((d) => {
        if (gone) return;
        setRows(d.events);
        setTotal(d.total);
        setFailed(false);
        if (page > 0 && page * LIMIT >= d.total) setPage(Math.max(0, Math.ceil(d.total / LIMIT) - 1));
      })
      .catch((err) => { if (!gone) { setRows([]); setTotal(0); setFailed(true); setError(errText(err)); } });
    api.get<Stats>("/telemetry/stats").then((d) => { if (!gone) setStats(d); }).catch(() => { if (!gone) setStats(null); });
    return () => { gone = true; };
  }, [page, filter, nonce, setError]);

  const clear = (days?: number) => setAsk({
    title: t("清理记录", "Clear events"), ok: t("清理", "Clear"), danger: true,
    body: <p>{days ? t(`确定删除 ${days} 天以前的错误记录吗？不能恢复，包括还没发送的。`, `Delete events older than ${days} days, sent or not? This cannot be undone.`) : t("确定删除全部错误记录吗？不能恢复，包括还没发送的。", "Delete all events, sent or not? This cannot be undone.")}</p>,
    run: async () => {
      const d = await api.delete<{ deleted: number }>(`/telemetry/events${days ? `?before_days=${days}` : ""}`);
      setPage(0);
      setNonce((n) => n + 1);
      return t(`已删除 ${d.deleted} 条`, `${d.deleted} deleted`);
    },
  });
  const pages = Math.max(1, Math.ceil(total / LIMIT));
  const typeCls = (v: string) => (v === "panic" || v === "error" ? "text-danger-500" : v === "warning" ? "text-warn-500" : undefined);
  const columns: BtColumn<TEvent>[] = [
    { key: "time", title: t("时间", "Time"), render: (e) => localTime(e.created_at) },
    { key: "type", title: t("级别", "Level"), render: (e) => <span className={typeCls(e.event_type)}>{t(TYPES[e.event_type] || e.event_type, e.event_type)}</span> },
    { key: "cat", title: t("分类", "Category"), render: (e) => t(CATS[e.category] || e.category, e.category) },
    { key: "msg", title: t("内容", "Message"), render: (e) => <span className="inline-block max-w-[420px] truncate align-middle" title={e.message}>{e.message}</span> },
    { key: "sent", title: t("发送", "Sent"), render: (e) => (e.sent_at ? t("已发送", "Sent") : <span className="text-dark-300">{t("未发送", "Not sent")}</span>) },
    { key: "ops", title: t("操作", "Actions"), align: "right", render: (e) => <BtActions actions={[{ label: t("详情", "Details"), onClick: () => setDetail(e) }]} /> },
  ];
  return (
    <BtCard>
      {notices}
      <dl className="bt-kv mb-4">
        <div><dt>{t("总数", "Total")}</dt><dd>{stats?.total ?? "-"}</dd></div>
        <div><dt>{t("最近 24 小时", "Last 24h")}</dt><dd>{stats?.last_24h ?? "-"}</dd></div>
        <div><dt>{t("未发送", "Not sent")}</dt><dd>{stats?.unsent ?? "-"}</dd></div>
      </dl>
      <BtToolbar>
        <BtBtn disabled={!!busy || !total} onClick={() => clear(30)}>{t("清理 30 天前的", "Clear older than 30 days")}</BtBtn>
        <BtBtn kind="danger" disabled={!!busy || !total} onClick={() => clear()}>{t("全部清空", "Clear all")}</BtBtn>
        <span className="flex-1" />
        <select className="bt-select" style={{ width: "auto" }} value={filter} onChange={(e) => { setFilter(e.target.value); setPage(0); }} aria-label={t("筛选", "Filter")}>
          <option value="">{t("全部记录", "All events")}</option>
          <optgroup label={t("按级别", "By level")}>{Object.entries(TYPES).map(([k, zh]) => <option key={k} value={`t:${k}`}>{t(zh, k)}{stats && ` (${stats.by_type.find((x) => x.type === k)?.count || 0})`}</option>)}</optgroup>
          <optgroup label={t("按分类", "By category")}>{Object.entries(CATS).map(([k, zh]) => <option key={k} value={`c:${k}`}>{t(zh, k)}{stats && ` (${stats.by_category.find((x) => x.category === k)?.count || 0})`}</option>)}</optgroup>
        </select>
        <BtBtn onClick={() => { setError(""); setNonce(nonce + 1); }}>{t("刷新", "Refresh")}</BtBtn>
      </BtToolbar>
      <BtTable rows={rows || []} columns={columns} rowKey={idOf} loading={rows === null} pageSizes={[LIMIT]} empty={failed ? t("加载失败，请刷新重试", "Could not load; refresh to retry") : t("没有记录", "No events")} />
      {total > LIMIT && (
        <div className="flex items-center justify-end gap-3 mt-3 text-sm">
          <span className="text-dark-300">{t(`共 ${total} 条，第 ${page + 1} / ${pages} 页`, `${total} total, page ${page + 1} of ${pages}`)}</span>
          <BtBtn disabled={page === 0} onClick={() => setPage(page - 1)}>{t("上一页", "Previous")}</BtBtn>
          <BtBtn disabled={page + 1 >= pages} onClick={() => setPage(page + 1)}>{t("下一页", "Next")}</BtBtn>
        </div>
      )}
      <ul className="bt-tips mt-3"><li>{t("这里是面板自己运行中的错误，只存在你的服务器上，除非在「遥测设置」里打开发送。", "Errors from the panel itself. They stay on your server unless you turn on sending under Telemetry.")}</li></ul>
      {detail && (
        <BtDialog title={t("记录详情", "Event details")} width={720} onClose={() => setDetail(null)}>
          <dl className="bt-kv mb-4">
            <div><dt>{t("时间", "Time")}</dt><dd>{localTime(detail.created_at)}</dd></div>
            <div><dt>{t("级别", "Level")}</dt><dd className={typeCls(detail.event_type)}>{t(TYPES[detail.event_type] || detail.event_type, detail.event_type)}</dd></div>
            <div><dt>{t("分类", "Category")}</dt><dd>{t(CATS[detail.category] || detail.category, detail.category)}</dd></div>
            <div><dt>{t("发送", "Sent")}</dt><dd>{detail.sent_at ? localTime(detail.sent_at) : t("未发送", "Not sent")}</dd></div>
          </dl>
          <p className="mb-3 break-words">{detail.message}</p>
          <pre className="bt-pre" style={{ maxHeight: 320 }}>{JSON.stringify(detail.context, null, 2)}</pre>
        </BtDialog>
      )}
      <AskBox ask={ask} busy={busy === "ask"} act={act} onDone={() => setAsk(null)} />
    </BtCard>
  );
}

/* ── 遥测设置 ─────────────────────────────────────── */

function Settings() {
  const t = useT();
  const { busy, act, setError, notices } = useAct();
  const [saved, setSaved] = useState<Config | null>(null);
  const [failed, setFailed] = useState(false);
  const [on, setOn] = useState(false);
  const [endpoint, setEndpoint] = useState("");
  const [preview, setPreview] = useState<unknown>(null);
  const load = useCallback(async () => {
    try {
      const c = await api.get<Config>("/telemetry/config");
      setSaved(c);
      setFailed(false);
      setOn(c.telemetry_enabled === "true");
      setEndpoint(c.telemetry_endpoint || "");
    } catch (err) {
      setFailed(true);
      setError(errText(err));
    }
  }, [setError]);
  useEffect(() => { void load(); }, [load]);

  const url = endpoint.trim();
  const bad = !!url && !/^https:\/\/.+/i.test(url);
  // 「立即发送」用的是已保存的设置，不是表单里正在改的
  const ready = saved?.telemetry_enabled === "true" && !!saved.telemetry_endpoint;
  const download = () => act("export", async () => {
    const d = await api.get<unknown>("/telemetry/export");
    const href = URL.createObjectURL(new Blob([JSON.stringify(d, null, 2)], { type: "application/json" }));
    const a = document.createElement("a");
    a.href = href;
    a.download = `dockpanel-telemetry-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    URL.revokeObjectURL(href);
    return t("报告已导出", "Report exported");
  });
  return (
    <BtCard>
      {notices}
      {!saved ? <div className="bt-empty">{failed ? <>{t("加载失败。", "Could not load. ")}<button type="button" className="bt-link" onClick={() => { setError(""); void load(); }}>{t("重试", "Retry")}</button></> : t("加载中…", "Loading…")}</div> : (
        <div style={{ maxWidth: 720 }}>
          <BtRow label={t("发送错误报告", "Send reports")} hint={t("默认关闭。关闭时错误只记录在你的服务器上，不会发出去。", "Off by default; events then stay on your server.")}>
            <label className="inline-flex items-center gap-2 pt-1.5 cursor-pointer"><input type="checkbox" checked={on} onChange={(e) => setOn(e.target.checked)} style={{ accentColor: "#17863a" }} />{t("定期把错误报告发到下面的地址", "Send reports to the address below")}</label>
          </BtRow>
          <BtRow label={t("接收地址", "Endpoint")} hint={bad ? <span className="text-danger-500">{t("必须是 https:// 开头的地址。", "Must start with https://.")}</span> : on && !url ? t("没有填地址，打开了也不会发送。", "Without an address nothing is sent.") : undefined}><input className="bt-input font-mono" maxLength={512} value={endpoint} onChange={(e) => setEndpoint(e.target.value)} placeholder="https://example.com/telemetry" /></BtRow>
          <BtRow label={t("安装编号", "Installation ID")} hint={t("随机生成，发送时用来区分不同的安装。", "Random; identifies this installation in reports.")}><span className="font-mono break-all pt-1.5">{saved.telemetry_installation_id || t("还没有生成", "Not generated yet")}</span></BtRow>
          <BtRow label="">
            <span className="flex flex-wrap gap-2">
              <BtBtn kind="primary" disabled={bad || !!busy} onClick={() => { void act("save", async () => { await api.put("/telemetry/config", { telemetry_enabled: on ? "true" : "false", telemetry_endpoint: url }); await load(); return t("设置已保存", "Settings saved"); }); }}>{busy === "save" ? t("保存中…", "Saving…") : t("保存", "Save")}</BtBtn>
              <BtBtn disabled={!!busy} onClick={() => { void act("preview", async () => { setPreview(await api.get<unknown>("/telemetry/preview")); }); }}>{t("预览要发送的内容", "Preview")}</BtBtn>
              <BtBtn disabled={!!busy} onClick={() => { void download(); }}>{t("导出报告", "Export")}</BtBtn>
              <BtBtn disabled={!ready || !!busy} title={ready ? undefined : t("先打开发送、填好地址并保存", "Turn it on, set an address and save first")} onClick={() => { void act("send", async () => { await api.post("/telemetry/send"); return t("已开始发送，结果看「错误记录」里的发送状态", "Sending; see the Sent column under Events"); }); }}>{t("立即发送", "Send now")}</BtBtn>
            </span>
          </BtRow>
        </div>
      )}
      <ul className="bt-tips mt-3">
        <li>{t("收集的内容：错误信息和出错位置、服务状态、系统配置（系统版本、内存、CPU 核数）、面板版本。附带信息里邮箱、IP、域名、路径、密码等字段会先抹掉；错误内容那一句话不做处理，介意的话先预览再打开。", "Collected: errors with context, service status, OS, RAM and CPU count, and the panel version. Fields such as email, IP, domain, path and password are redacted from the context, but the message text itself is not; preview it first.")}</li>
      </ul>
      {preview !== null && (
        <BtDialog title={t("预览要发送的内容", "Report preview")} width={760} onClose={() => setPreview(null)}>
          <pre className="bt-pre" style={{ maxHeight: "50vh" }}>{JSON.stringify(preview, null, 2)}</pre>
          <ul className="bt-tips mt-3"><li>{t("events 里就是会发出去的内容，附带信息里的敏感字段已抹掉，错误内容原样保留。system 一栏只在这里显示，真正发送的只有版本号和安装编号。", "events is exactly what is sent: sensitive context fields are redacted, message text is not. The system block is shown here only; just the version and installation ID are sent.")}</li></ul>
        </BtDialog>
      )}
    </BtCard>
  );
}

/* ── 页面 ─────────────────────────────────────────── */

const TABS = ["updates", "snapshots", "fleet", "drift", "events", "config"];

export default function BtTelemetry() {
  const t = useT();
  const { user } = useAuth();
  const isAdmin = user?.role === "admin";
  const [params, setParams] = useSearchParams();
  const raw = params.get("tab") || "";
  const tab = TABS.includes(raw) ? raw : "updates";
  const { job, setJob, ...shared } = useStatus(isAdmin);
  if (!user) return null;
  if (!isAdmin) return <Navigate to="/" replace />;
  return (
    <BtPage>
      <BtTabs active={tab} onChange={(k) => setParams(k === "updates" ? {} : { tab: k }, { replace: true })}
        tabs={[{ key: "updates", label: t("面板更新", "Panel update") }, { key: "snapshots", label: t("面板快照", "Snapshots") }, { key: "fleet", label: t("节点版本", "Node versions") }, { key: "drift", label: t("配置差异", "Config drift") }, { key: "events", label: t("错误记录", "Events") }, { key: "config", label: t("遥测设置", "Telemetry") }]}
        right={<Link className="bt-link" to={`/telemetry?view=orig${tab === "events" || tab === "config" ? `&tab=${tab}` : "&tab=updates"}`}>{t("原版页面", "Original page")}</Link>} />
      {tab === "updates" && <PanelUpdate s={shared} />}
      {tab === "snapshots" && <Snapshots s={shared} />}
      {tab === "fleet" && <Fleet s={shared} />}
      {tab === "drift" && <Drift />}
      {tab === "events" && <Events />}
      {tab === "config" && <Settings />}
      {job && <JobDialog job={job} status={shared.status} unreachable={shared.unreachable} onClose={() => { setJob(null); void shared.refresh(); }} />}
    </BtPage>
  );
}
