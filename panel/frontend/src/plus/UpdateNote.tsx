// 面板更新：从自己的下载网站取新版本，点一次把所有节点和面板都升上去。
// 原版更新页上的那几个按钮下载的是原版程序，换上后 Plus 功能会全部消失，所以停用。
import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "../api";
import ConfirmDialog from "../components/ConfirmDialog";
import { useT } from "./bt/kit";
import { Btn, Notice, errText } from "./ui";

/** 原版的更新页据此停用几个按钮 */
export const PLUS_BUILD: boolean = true;

interface PlanRow { server_id: string; name: string; agent_version?: string | null }
interface StepRow { server_id: string; status: string; error?: string | null }
export interface PlusUpdate {
  running: string; can: boolean; site: string | null; latest: string; date: string; fresh: boolean; checked_at: string | null; check_error: string;
  nodes: { id: string; name: string; online: boolean; version: string | null; behind: boolean }[];
  run: { at: string; target: string; panel: boolean; stage: "nodes" | "panel" | "checking" | "done" | "stopped" | "failed"; why: string; nodes: { plan: PlanRow[]; progress: StepRow[] } | null } | null;
}
type T = ReturnType<typeof useT>;
const bare = (v?: string | null) => (v || "").replace(/^v/, "");
const time = (s: string) => new Date(s).toLocaleString();

/** 节点升级失败的原因是英文的，常见几种换成能看懂的话，其余照原样给出 */
function nodeWhy(t: T, e: string) {
  if (/stage download/.test(e)) return t("下载失败，节点可能连不上下载网站。节点没有改动。", "The download failed. The node was not changed.");
  if (/stage verify\b/.test(e)) return t("下载的文件和校验表对不上，没有安装。节点没有改动。", "The download did not match its checksum and was not installed.");
  if (/NEEDS? ATTENTION|COULD NOT RESTORE|NOT ANSWERING/i.test(e)) return t(`新版本没有启动起来，换回旧版本时也出错了，需要到这台服务器上处理：${e}`, `The new version did not start and could not be put back: ${e}`);
  if (/stage rollback/.test(e)) return t("新版本没有启动起来，已经换回原来的版本。", "The new version did not start; the previous one was put back.");
  if (/timed out/.test(e)) return t("等了 10 分钟还没有升上去，可能是网络太慢或节点断开了。", "It did not finish within 10 minutes.");
  return e;
}

function Progress({ run, t }: { run: NonNullable<PlusUpdate["run"]>; t: T }) {
  const label: Record<string, [string, string, string]> = {
    pending: ["等待", "Waiting", "text-dark-300"], updating: ["升级中…", "Updating…", "text-warn-500"], succeeded: ["已升级", "Updated", "text-rust-400"],
    failed: ["失败", "Failed", "text-danger-500"], skipped: ["没有执行", "Not run", "text-dark-300"],
  };
  const panel = { nodes: "pending", panel: "updating", checking: "updating", done: "succeeded", stopped: "skipped", failed: run.nodes?.progress.some((p) => p.status !== "succeeded") ? "skipped" : "failed" }[run.stage];
  const line = (id: string, name: string, status: string, error?: string | null) => {
    const [zh, en, cls] = label[status] || [status, status, ""];
    return (
      <li key={id} className="py-1 text-sm">
        <span className="font-medium text-dark-50">{name}</span>　<span className={cls}>{t(zh, en)}</span>
        {error && <p className="text-danger-500 break-words">{nodeWhy(t, error)}</p>}
      </li>
    );
  };
  return (
    <ul>
      {run.nodes?.plan.map((n) => { const p = run.nodes?.progress.find((x) => x.server_id === n.server_id); return line(n.server_id, t(`节点 ${n.name}`, n.name), p?.status || "pending", p?.error); })}
      {run.panel && line("panel", t("面板", "Panel"), panel)}
    </ul>
  );
}

export default function UpdateNote({ onLoad }: { onLoad?: (can: boolean) => void }) {
  const t = useT();
  const [d, setD] = useState<PlusUpdate | null>(null);
  const [lost, setLost] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState("");
  const [ask, setAsk] = useState<{ target: string; panel: boolean; nodes: boolean } | null>(null);
  const seq = useRef(0);
  const first = useRef("");   // 打开页面时的面板版本：变了就说明界面也换了，要刷新
  const load = useCallback(async () => {
    const mine = ++seq.current;
    try {
      const v = await api.get<PlusUpdate>("/plus/update");
      if (mine !== seq.current) return;
      first.current ||= v.running;
      setD(v); setLost("");
      onLoad?.(v.can);
    } catch (e) { if (mine === seq.current) setLost(errText(e)); }
  }, [onLoad]);
  useEffect(() => { void load(); return () => { seq.current++; }; }, [load]);
  const stage = d?.run?.stage;
  const going = stage === "nodes" || stage === "panel" || stage === "checking";
  useEffect(() => {
    if (!going) return;
    // 上一次还没回来就不再发；面板重启时问不到是正常的，接着问
    let waiting = false;
    const id = window.setInterval(() => { if (!waiting) { waiting = true; void load().finally(() => { waiting = false; }); } }, 3000);
    return () => window.clearInterval(id);
  }, [going, load]);

  const act = async (name: string, fn: () => Promise<void>) => {
    setBusy(name); setError("");
    try { await fn(); } catch (e) { setError(errText(e)); } finally { setBusy(""); }
  };
  const check = () => act("check", async () => { seq.current++; setD(await api.post<PlusUpdate>("/plus/update/check", {})); });
  // 刚装好还没查过：打开这一页就查一次
  const never = !!d && d.can && !d.checked_at && !d.check_error;
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => { if (never) void check(); }, [never]);
  const go = () => { const b = ask; setAsk(null); if (b) void act("start", async () => { await api.post("/plus/update/start", b); await load(); }); };

  if (!d) return lost ? <Notice kind="error">{t(`更新信息获取失败：${lost}`, `Could not load: ${lost}`)} <button type="button" className="underline" onClick={() => void load()}>{t("重试", "Retry")}</button></Notice> : <p className="text-sm text-dark-300">{t("加载中…", "Loading…")}</p>;

  const goal = d.fresh ? d.latest : d.running;
  const online = d.nodes.filter((n) => n.behind && n.online), away = d.nodes.filter((n) => n.behind && !n.online);
  const run = d.run, reload = !going && first.current !== d.running;
  const old = !!run && !going && Date.now() - new Date(run.at).getTime() > 7 * 86400000;
  return (
    <div className="space-y-3" data-no-i18n>
      {error && <Notice kind="error">{error}</Notice>}
      <div className="flex flex-wrap items-center gap-x-6 gap-y-2 text-sm">
        <span><span className="text-dark-300">{t("当前版本", "Installed")}</span>　<b className="text-dark-50">v{bare(d.running)}</b></span>
        {d.can && <span><span className="text-dark-300">{t("最新版本", "Latest")}</span>　{d.latest ? <b className={d.fresh ? "text-warn-500" : "text-dark-50"}>v{bare(d.latest)}</b> : "-"}{d.fresh && d.date && <span className="text-dark-300">　{d.date}</span>}</span>}
        {d.can && d.checked_at && <span className="text-dark-300">{t(`${time(d.checked_at)} 检查过`, `Checked ${time(d.checked_at)}`)}</span>}
        {d.can && <Btn kind="ghost" disabled={!!busy || going} onClick={() => void check()}>{busy === "check" ? t("检查中…", "Checking…") : t("检查更新", "Check now")}</Btn>}
      </div>
      {d.can && d.check_error && <p className="text-sm text-danger-500">{t(`上次检查没有成功：${d.check_error}`, `The last check failed: ${d.check_error}`)}</p>}
      {!d.can && <Notice kind="info">{t("这个面板是从源码编译的，没有下载地址，不能一键升级。更新办法见仓库里的 docs/plus/README.md；用网站上的安装命令装过一次后，这里就能直接升级。", "This panel was built from source and has no download address, so it cannot be updated from here. See docs/plus/README.md.")}</Notice>}

      {d.can && !going && d.fresh && (
        <div className="flex flex-wrap items-center gap-3">
          <Btn disabled={!!busy} onClick={() => setAsk({ target: goal, panel: true, nodes: true })}>{online.length ? t(`一键升级面板和 ${online.length} 个节点`, `Update the panel and ${online.length} node(s)`) : t("一键升级面板", "Update the panel")}</Btn>
          {online.length > 0 && <Btn kind="ghost" disabled={!!busy} onClick={() => setAsk({ target: goal, panel: true, nodes: false })}>{t("只升级面板", "Panel only")}</Btn>}
          {d.site && <a className="text-sm underline text-dark-200" href={`${d.site}/changelog`} target="_blank" rel="noopener noreferrer">{t("看看更新了什么", "What changed")}</a>}
        </div>
      )}
      {d.can && !going && !d.fresh && online.length > 0 && (
        <div className="flex flex-wrap items-center gap-3">
          <Btn disabled={!!busy} onClick={() => setAsk({ target: goal, panel: false, nodes: true })}>{t(`把 ${online.length} 个落后的节点升到 v${bare(goal)}`, `Bring ${online.length} node(s) to v${bare(goal)}`)}</Btn>
          <span className="text-sm text-dark-300">{online.map((n) => n.name).join("、")}</span>
        </div>
      )}
      {d.can && !going && away.length > 0 && <p className="text-sm text-dark-300">{t(`不在线，这次不会升级：${away.map((n) => n.name).join("、")}。上线后回到这里再点一次即可。`, `Offline, not included: ${away.map((n) => n.name).join(", ")}. Come back here once they are online.`)}</p>}

      {going && lost && <Notice kind="info">{t("面板正在重启，暂时连不上，恢复后会自动继续，不用刷新页面。", "The panel is restarting; this continues by itself.")}</Notice>}
      {run && !old && (
        <div className="border border-dark-600 rounded-lg px-4 py-3">
          <p className="text-sm text-dark-50 mb-1">
            {going ? (stage === "nodes" ? t(`正在升级节点到 ${run.target}`, `Updating the nodes to ${run.target}`) : stage === "panel" ? t(`正在升级面板到 ${run.target}，几分钟后完成，中间会有一小会儿打不开`, `Updating the panel to ${run.target}`) : t("新版本已经启动，正在检查是否正常", "The new version is up; checking it"))
              : t(`${time(run.at)} 升级到 ${run.target}：${stage === "done" ? "成功" : stage === "stopped" ? "没有全部完成" : "失败"}`, `${time(run.at)}, to ${run.target}: ${stage === "done" ? "succeeded" : "did not finish"}`)}
          </p>
          <Progress run={run} t={t} />
          {run.why && <p className="text-sm text-danger-500 break-words mt-1">{run.why}</p>}
          {reload && <div className="mt-2"><Btn onClick={() => window.location.reload()}>{t("刷新页面，换上新界面", "Reload for the new interface")}</Btn></div>}
        </div>
      )}
      {ask && <ConfirmDialog
        tone="warn"
        label={t(`升级到 v${bare(ask.target)}。`, `Update to v${bare(ask.target)}. `) + (ask.panel
          ? t(`${ask.nodes && online.length ? `先逐个升级 ${online.length} 个节点（${online.map((n) => n.name).join("、")}），全部成功后再升级面板；有一个失败就停下。` : ""}升级面板前会自动做一份快照，面板会有几分钟打不开。网站照常访问，数据保留；新版本启动不了会自动换回原来的。`, `${ask.nodes && online.length ? `${online.length} node(s) go first, one at a time; the panel follows only if all succeed. ` : ""}A snapshot is taken first and the panel is away for a few minutes. Sites keep running.`)
          : t(`逐个升级 ${online.length} 个节点（${online.map((n) => n.name).join("、")}），有一个失败就停下。网站照常访问；新版本启动不了会自动换回原来的。`, `${online.length} node(s), one at a time, stopping at the first failure. Sites keep running.`))}
        confirmLabel={t("开始升级", "Update")}
        onConfirm={go}
        onCancel={() => setAsk(null)}
      />}
    </div>
  );
}
