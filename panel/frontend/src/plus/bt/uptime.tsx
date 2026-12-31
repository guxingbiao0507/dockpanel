// 网站监控里原版列表没有的部分：最近检查的状态条、可用率、证书到期，和一个监控的详情。
// 汇总数据走 /api/plus/uptime/overview（一次取全部监控的），详情走原版的 /api/monitors/{id}/…
import { useEffect, useState } from "react";
import { api } from "../../api";
import { BtBtn, BtDialog, BtNotice, errText, localTime as when, useT } from "./kit";

export interface UptimeInfo {
  bar: number[];
  uptime_24h?: number | null;
  uptime_30d?: number | null;
  cert?: { not_after: string | null; days: number | null; error: string; checked_at: string };
  opts?: { retries: number; json_path: string; json_expect: string; dns_expect: string; server_id?: string | null; script?: string; slow_ms?: number; remind_mins?: number; notify_set?: boolean; task_cron?: string };
}
export type Overview = Record<string, UptimeInfo>;

/** 某个节点上的计划任务（监控异常时可以启动其中一个）。server 为空表示面板本机。 */
export async function cronJobs(server: string): Promise<{ id: string; name: string }[]> {
  const headers: Record<string, string> = { "X-Requested-With": "DockPanel" };
  if (server) headers["X-Server-Id"] = server;
  const res = await fetch("/api/plus/cron", { credentials: "same-origin", headers });
  if (!res.ok) return [];
  const data = (await res.json()) as { jobs?: { job: { id: string; name: string } }[] };
  return (data.jobs || []).map((r) => ({ id: r.job.id, name: r.job.name || r.job.id }));
}

const UP = "#20a53a", DOWN = "#d9363e", NONE = "rgba(128,128,128,0.25)";
const BAR = 30;

/** 最近 30 次检查，一次一格，旧的在左：一眼看出是一直正常、偶尔抖动，还是刚刚才坏。 */
export function StatusBar({ bar, paused }: { bar: number[]; paused?: boolean }) {
  const t = useT();
  const cells = [...Array<number | null>(Math.max(0, BAR - bar.length)).fill(null), ...bar.slice(-BAR)];
  const bad = bar.filter((b) => !b).length;
  const label = bar.length === 0 ? t("还没有检查记录", "No checks yet") : t(`最近 ${bar.length} 次检查：${bar.length - bad} 次正常，${bad} 次异常`, `Last ${bar.length} checks: ${bar.length - bad} up, ${bad} down`);
  return (
    <span role="img" aria-label={label} title={label} style={{ display: "inline-flex", gap: 1, verticalAlign: "middle", opacity: paused ? 0.45 : 1 }}>
      {cells.map((c, i) => <span key={i} style={{ width: 3, height: 16, borderRadius: 1, background: c === null ? NONE : c ? UP : DOWN }} />)}
    </span>
  );
}

/** 可用率：100% 不带小数，其余两位；低于 99% 标成警告色，低于 95% 标红，数字本身始终可读。 */
export function Pct({ value }: { value?: number | null }) {
  if (value === null || value === undefined) return <span className="text-dark-400">-</span>;
  const text = value === 100 ? "100%" : `${value.toFixed(2)}%`;
  return <span style={value < 95 ? { color: DOWN, fontWeight: 500 } : value < 99 ? { color: "#b45309" } : undefined}>{text}</span>;
}

/** 证书还剩多少天。只有 https 网址的监控有。 */
export function CertDays({ info, warn }: { info?: UptimeInfo; warn: number }) {
  const t = useT();
  const c = info?.cert;
  if (!c) return <span className="text-dark-400">-</span>;
  if (c.days === null) return <span className="text-dark-400" title={c.error}>{t("读不到", "Unknown")}</span>;
  const title = `${t("到期", "Expires")} ${when(c.not_after)}${c.error ? ` · ${t("上次读取失败", "Last read failed")}: ${c.error}` : ""}`;
  if (c.days < 0) return <span title={title} style={{ color: DOWN, fontWeight: 500 }}>{t("已过期", "Expired")}</span>;
  return <span title={title} style={c.days <= 3 ? { color: DOWN, fontWeight: 500 } : c.days <= warn ? { color: "#b45309" } : undefined}>{t(`${c.days} 天`, `${c.days}d`)}</span>;
}

interface Check { id: string; status_code: number | null; response_time: number | null; error: string | null; checked_at: string }
interface Incident { id: string; started_at: string; resolved_at: string | null; cause: string | null }
interface Stats { uptime_24h: number; uptime_7d: number; uptime_30d: number; avg_response_ms: number }
interface ChartPoint { time: number; ms: number }
export interface MonitorLike { id: string; name: string; url: string; monitor_type: string; check_interval: number; port?: number | null; keyword?: string | null; keyword_must_contain?: boolean; heartbeat_token?: string | null; last_checked_at: string | null }

/** 心跳监控的上报地址：定时任务跑完以后请求它一次，超过间隔没请求就算异常。 */
export const heartbeatUrl = (m: MonitorLike) => `${window.location.origin}/api/heartbeat/${m.id}/${m.heartbeat_token ?? ""}`;

/** 最近 24 小时的响应时间。一条线，纵轴从 0 开始，鼠标移上去读数。 */
function ResponseChart({ points }: { points: ChartPoint[] }) {
  const t = useT();
  const [hover, setHover] = useState<number | null>(null);
  const W = 640, H = 170, L = 46, R = 10, T = 10, B = 22;
  const n = points.length;
  if (n < 2) return <div className="text-dark-300 text-sm py-6 text-center">{t("检查次数还不够画出曲线", "Not enough checks for a chart yet")}</div>;
  const top = Math.max(...points.map((p) => p.ms), 100) * 1.1;
  const x = (i: number) => L + (i / (n - 1)) * (W - L - R);
  const y = (v: number) => T + (1 - v / top) * (H - T - B);
  const clock = (ts: number) => { const d = new Date(ts * 1000); return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`; };
  const line = points.map((p, i) => `${i ? "L" : "M"}${x(i).toFixed(1)},${y(p.ms).toFixed(1)}`).join(" ");
  return (
    <div>
      <svg viewBox={`0 0 ${W} ${H}`} style={{ width: "100%", height: "auto", display: "block" }} role="img" aria-label={t("最近 24 小时的响应时间", "Response time, last 24 hours")}
        onMouseLeave={() => setHover(null)}
        onMouseMove={(e) => { const r = e.currentTarget.getBoundingClientRect(); const px = ((e.clientX - r.left) / r.width) * W; setHover(Math.max(0, Math.min(n - 1, Math.round(((px - L) / (W - L - R)) * (n - 1))))); }}>
        {[0, 0.5, 1].map((f) => (
          <g key={f}>
            <line x1={L} x2={W - R} y1={y(top * f)} y2={y(top * f)} stroke="rgba(128,128,128,0.2)" strokeWidth="1" />
            <text x={L - 6} y={y(top * f) + 4} textAnchor="end" fontSize="11" fill="#8a919e">{Math.round(top * f)} ms</text>
          </g>
        ))}
        {[0, Math.floor((n - 1) / 2), n - 1].map((i) => <text key={i} x={x(i)} y={H - 6} textAnchor={i === 0 ? "start" : i === n - 1 ? "end" : "middle"} fontSize="11" fill="#8a919e">{clock(points[i].time)}</text>)}
        <path d={line} fill="none" stroke="#2f7fd1" strokeWidth="2" strokeLinejoin="round" />
        {hover !== null && (
          <g>
            <line x1={x(hover)} x2={x(hover)} y1={T} y2={H - B} stroke="#9aa1ad" strokeWidth="1" strokeDasharray="3 3" />
            <circle cx={x(hover)} cy={y(points[hover].ms)} r="4" fill="#ffffff" stroke="#2f7fd1" strokeWidth="2" />
          </g>
        )}
      </svg>
      <div className="text-xs text-dark-300" style={{ minHeight: 18 }}>{hover !== null ? `${clock(points[hover].time)} · ${points[hover].ms} ms` : t("鼠标移到曲线上看每次检查的响应时间", "Hover the line to read each check")}</div>
    </div>
  );
}

export function MonitorDetail({ monitor, info, warn, onClose, onChanged }: { monitor: MonitorLike; info?: UptimeInfo; warn: number; onClose: () => void; onChanged: () => void }) {
  const t = useT();
  const [stats, setStats] = useState<Stats | null>(null);
  const [points, setPoints] = useState<ChartPoint[] | null>(null);
  const [checks, setChecks] = useState<Check[]>([]);
  const [incidents, setIncidents] = useState<Incident[]>([]);
  const [error, setError] = useState("");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const passive = monitor.monitor_type === "heartbeat";
  const https = monitor.monitor_type === "http" && monitor.url.toLowerCase().startsWith("https://");
  useEffect(() => {
    const fail = (e: unknown) => setError(errText(e));
    api.get<Stats>(`/monitors/${monitor.id}/uptime`).then(setStats).catch(fail);
    api.get<{ points: ChartPoint[] }>(`/monitors/${monitor.id}/chart`).then((d) => setPoints(d.points || [])).catch(() => setPoints([]));
    api.get<Check[]>(`/monitors/${monitor.id}/checks?limit=20`).then((d) => setChecks(Array.isArray(d) ? d.slice(0, 20) : [])).catch(fail);
    api.get<Incident[]>(`/monitors/${monitor.id}/incidents?limit=10`).then((d) => setIncidents(Array.isArray(d) ? d.slice(0, 10) : [])).catch(fail);
  }, [monitor.id]);
  const readCert = async () => {
    setBusy(true); setError(""); setNote("");
    try {
      const r = await api.post<{ days?: number; error: string }>(`/plus/uptime/${monitor.id}/cert`, {});
      setNote(r.error ? t(`读取失败：${r.error}`, `Failed: ${r.error}`) : t(`证书还有 ${r.days} 天到期`, `${r.days} days left`));
      onChanged();
    } catch (e) { setError(errText(e)); } finally { setBusy(false); }
  };
  const lasted = (i: Incident) => { const s = Math.max(0, Math.round(((i.resolved_at ? new Date(i.resolved_at).getTime() : Date.now()) - new Date(i.started_at).getTime()) / 1000)); return s < 60 ? t(`${s} 秒`, `${s}s`) : s < 3600 ? t(`${Math.round(s / 60)} 分钟`, `${Math.round(s / 60)}m`) : t(`${(s / 3600).toFixed(1)} 小时`, `${(s / 3600).toFixed(1)}h`); };
  const tile = (label: string, value: React.ReactNode) => <div style={{ flex: "1 1 120px", padding: "10px 12px", border: "1px solid rgba(128,128,128,0.25)", borderRadius: 4 }}><div className="text-xs text-dark-300">{label}</div><div className="text-base font-semibold text-dark-50 mt-1">{value}</div></div>;
  return (
    <BtDialog title={t(`监控详情：${monitor.name}`, `Monitor: ${monitor.name}`)} width={760} onClose={onClose} footer={<BtBtn onClick={onClose}>{t("关闭", "Close")}</BtBtn>}>
      {error && <div className="mb-3"><BtNotice kind="error">{error}</BtNotice></div>}
      {note && <div className="mb-3"><BtNotice kind="info">{note}</BtNotice></div>}
      <div className="text-sm text-dark-200 mb-3">
        <span className="font-mono break-all">{monitor.monitor_type === "tcp" ? `${monitor.url}:${monitor.port ?? ""}` : monitor.url}</span>
        <span className="text-dark-300"> · {monitor.monitor_type.toUpperCase()} · {passive ? t(`超过 ${monitor.check_interval} 秒没有上报算异常`, `down after ${monitor.check_interval}s without a beat`) : t(`每 ${monitor.check_interval} 秒检查一次`, `every ${monitor.check_interval}s`)}</span>
        {info?.opts?.json_path && <span className="text-dark-300"> · JSON {info.opts.json_path}{info.opts.json_expect ? ` = ${info.opts.json_expect}` : t(" 要有值", " must be set")}</span>}
        {info?.opts?.dns_expect && <span className="text-dark-300"> · {t("要解析到", "must resolve to")} {info.opts.dns_expect}</span>}
        {!!info?.opts?.retries && <span className="text-dark-300"> · {t(`连续失败 ${info.opts.retries + 1} 次才算异常`, `down after ${info.opts.retries + 1} failures in a row`)}</span>}
        {!!info?.opts?.slow_ms && <span className="text-dark-300"> · {t(`超过 ${info.opts.slow_ms} 毫秒算异常`, `slow above ${info.opts.slow_ms} ms`)}</span>}
        {!!info?.opts?.remind_mins && <span className="text-dark-300"> · {t(`持续异常每 ${info.opts.remind_mins} 分钟再提醒`, `reminds every ${info.opts.remind_mins} min`)}</span>}
        {info?.opts?.notify_set && <span className="text-dark-300"> · {t("另有单独的通知地址", "has its own notify address")}</span>}
        {info?.opts?.task_cron && <span className="text-dark-300"> · {t(`异常时执行计划任务 ${info.opts.task_cron}`, `runs task ${info.opts.task_cron} when down`)}</span>}
        {monitor.keyword && <span className="text-dark-300"> · {monitor.keyword_must_contain === false ? t("页面里不能出现", "must not contain") : t("页面里要有", "must contain")}「{monitor.keyword}」</span>}
      </div>
      <div className="flex flex-wrap gap-2 mb-4">
        {tile(t("24 小时可用率", "Uptime 24h"), <Pct value={stats?.uptime_24h} />)}
        {tile(t("7 天可用率", "Uptime 7d"), <Pct value={stats?.uptime_7d} />)}
        {tile(t("30 天可用率", "Uptime 30d"), <Pct value={stats?.uptime_30d} />)}
        {!passive && tile(t("平均响应（24 小时）", "Avg response (24h)"), stats ? `${stats.avg_response_ms} ms` : "-")}
        {https && tile(t("证书", "Certificate"), <CertDays info={info} warn={warn} />)}
      </div>
      {passive && (
        <div className="mb-4">
          <div className="text-sm font-medium text-dark-50 mb-1">{t("上报地址", "Heartbeat URL")}</div>
          <pre className="bt-pre" style={{ whiteSpace: "pre-wrap", wordBreak: "break-all" }}>{`curl -fsS -X POST ${heartbeatUrl(monitor)}`}</pre>
          <ul className="bt-tips mt-2"><li>{t("把这条命令加在定时任务或脚本的最后：任务正常跑完就上报一次，超过设定的间隔没有上报，就会收到告警。", "Add this to the end of a cron job or script: it reports after each successful run, and an alert is raised when no report arrives within the interval.")}</li><li>{t("地址里带着这个监控的密钥，不要发到公开的地方。", "The address contains this monitor's secret; keep it private.")}</li></ul>
        </div>
      )}
      {!passive && (
        <div className="mb-4">
          <div className="text-sm font-medium text-dark-50 mb-1">{t("响应时间（最近 24 小时）", "Response time (last 24 hours)")}</div>
          {points === null ? <div className="text-dark-300 text-sm py-6 text-center">{t("加载中…", "Loading…")}</div> : <ResponseChart points={points} />}
        </div>
      )}
      {https && (
        <div className="mb-4 text-sm text-dark-200 flex flex-wrap items-center gap-2">
          <span>{info?.cert?.not_after ? t(`证书到期时间 ${when(info.cert.not_after)}，每 12 小时读取一次；剩 ${warn} 天时发告警。`, `Certificate expires ${when(info.cert.not_after)}; read every 12 hours, alert at ${warn} days.`) : t(`证书到期时间还没有读到；剩 ${warn} 天时会发告警。`, `Certificate expiry not read yet; an alert is raised at ${warn} days.`)}</span>
          <BtBtn disabled={busy} onClick={() => { void readCert(); }}>{busy ? t("读取中…", "Reading…") : t("现在读取", "Read now")}</BtBtn>
        </div>
      )}
      <div className="text-sm font-medium text-dark-50 mb-1">{t("故障记录", "Incidents")}</div>
      {incidents.length === 0 ? <div className="text-dark-300 text-sm mb-4">{t("没有故障记录", "No incidents")}</div> : (
        <table className="bt-table mb-4"><thead><tr><th>{t("开始", "Started")}</th><th>{t("恢复", "Resolved")}</th><th>{t("持续", "Lasted")}</th><th>{t("原因", "Cause")}</th></tr></thead>
          <tbody>{incidents.map((i) => <tr key={i.id}><td>{when(i.started_at)}</td><td>{i.resolved_at ? when(i.resolved_at) : <span style={{ color: DOWN }}>{t("还没恢复", "Ongoing")}</span>}</td><td>{lasted(i)}</td><td style={{ whiteSpace: "normal" }}>{i.cause || "-"}</td></tr>)}</tbody></table>
      )}
      <div className="text-sm font-medium text-dark-50 mb-1">{t("最近的检查", "Recent checks")}</div>
      {checks.length === 0 ? <div className="text-dark-300 text-sm">{t("还没有检查记录", "No checks yet")}</div> : (
        <table className="bt-table"><thead><tr><th>{t("时间", "Time")}</th><th>{t("结果", "Result")}</th><th>{t("响应", "Response")}</th><th>{t("说明", "Detail")}</th></tr></thead>
          <tbody>{checks.map((c) => { const ok = c.status_code !== null && !c.error; return <tr key={c.id}><td>{when(c.checked_at)}</td><td>{ok ? <span style={{ color: UP }}>{t("正常", "Up")}</span> : <span style={{ color: DOWN, fontWeight: 500 }}>{t("异常", "Down")}</span>}</td><td>{c.response_time !== null ? `${c.response_time} ms` : "-"}{c.status_code ? ` / ${c.status_code}` : ""}</td><td style={{ whiteSpace: "normal" }}>{c.error || "-"}</td></tr>; })}</tbody></table>
      )}
    </BtDialog>
  );
}
