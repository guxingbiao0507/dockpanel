// 宝塔式的「监控」页：资源监控（最近 24 小时的 CPU、内存、磁盘曲线）、网站监控、告警。
// 数据走原版的 /api/dashboard/metrics-history、/api/monitors、/api/alerts；
// 证书到期、维护窗口、状态页、值班和升级策略留在原版页面。
import { useCallback, useEffect, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { api } from "../../../api";
import { useAuth } from "../../../context/AuthContext";
import {
  BtActions, BtBtn, BtCard, BtConfirm, BtDialog, BtNotice, BtPage, BtRow, BtSearch, BtState, BtTable, BtTabs, BtToolbar,
  errText, localTime as when, useT, type BtColumn,
} from "../kit";

interface Point { cpu: number; mem: number; disk: number; time: string }
interface SystemInfo { cpu_usage: number; cpu_count: number; load_avg_1: number; mem_used_mb: number; mem_total_mb: number; disk_used_gb: number; disk_total_gb: number }
interface Monitor { id: string; url: string; name: string; check_interval: number; status: string; last_checked_at: string | null; last_response_time: number | null; last_status_code: number | null; enabled: boolean; monitor_type: string }
interface Alert { id: string; alert_type: string; severity: string; title: string; message: string; status: string; created_at: string; resolved_at: string | null; acknowledged_by_email: string | null }


/* ── 一张 0–100% 的折线图 ─────────────────────────────── */

function Chart({ title, color, points, pick }: { title: string; color: string; points: Point[]; pick: (p: Point) => number }) {
  const t = useT();
  const [hover, setHover] = useState<number | null>(null);
  const W = 600, H = 190, L = 34, R = 8, T = 10, B = 24;
  const n = points.length;
  const x = (i: number) => L + (n > 1 ? (i / (n - 1)) * (W - L - R) : 0);
  const y = (v: number) => T + (1 - Math.max(0, Math.min(100, v)) / 100) * (H - T - B);
  const values = points.map(pick);
  const line = values.map((v, i) => `${i ? "L" : "M"}${x(i).toFixed(1)},${y(v).toFixed(1)}`).join(" ");
  const avg = n ? values.reduce((a, b) => a + b, 0) / n : 0;
  const max = n ? Math.max(...values) : 0;
  const ticks = n ? [0, Math.floor((n - 1) / 2), n - 1] : [];
  return (
    <div className="bt-chart">
      <div className="flex items-baseline justify-between gap-3 mb-1">
        <h3 className="bt-section-title">{title}</h3>
        <span className="text-xs text-dark-300">
          {hover !== null && points[hover] ? `${points[hover].time}　${values[hover].toFixed(1)}%` : n ? t(`平均 ${avg.toFixed(1)}%　最高 ${max.toFixed(1)}%`, `avg ${avg.toFixed(1)}%  max ${max.toFixed(1)}%`) : ""}
        </span>
      </div>
      {n < 2 ? <div className="bt-empty">{t("还没有足够的历史数据，面板运行一段时间后这里会出现曲线", "Not enough history yet")}</div> : (
        <svg viewBox={`0 0 ${W} ${H}`} className="w-full" role="img" aria-label={t(`${title}，最近 24 小时，平均 ${avg.toFixed(1)}%，最高 ${max.toFixed(1)}%`, `${title}, last 24 hours, average ${avg.toFixed(1)}%, max ${max.toFixed(1)}%`)}
          onMouseLeave={() => setHover(null)}
          onMouseMove={(e) => {
            const box = e.currentTarget.getBoundingClientRect();
            const px = ((e.clientX - box.left) / box.width) * W;
            setHover(Math.max(0, Math.min(n - 1, Math.round(((px - L) / (W - L - R)) * (n - 1)))));
          }}>
          {[0, 25, 50, 75, 100].map((v) => (
            <g key={v}>
              <line x1={L} x2={W - R} y1={y(v)} y2={y(v)} stroke="#eceef1" strokeWidth="1" />
              <text x={L - 6} y={y(v) + 4} textAnchor="end" fontSize="11" fill="#8a919e">{v}</text>
            </g>
          ))}
          <path d={`${line} L${x(n - 1).toFixed(1)},${y(0)} L${x(0).toFixed(1)},${y(0)} Z`} fill={color} opacity="0.12" />
          <path d={line} fill="none" stroke={color} strokeWidth="1.8" strokeLinejoin="round" />
          {ticks.map((i, k) => <text key={i} x={x(i)} y={H - 6} textAnchor={k === 0 ? "start" : k === 2 ? "end" : "middle"} fontSize="11" fill="#8a919e">{points[i].time}</text>)}
          {hover !== null && (
            <g>
              <line x1={x(hover)} x2={x(hover)} y1={T} y2={H - B} stroke="#9aa1ad" strokeWidth="1" strokeDasharray="3 3" />
              <circle cx={x(hover)} cy={y(values[hover])} r="3.5" fill="#ffffff" stroke={color} strokeWidth="2" />
            </g>
          )}
        </svg>
      )}
    </div>
  );
}

/** 曲线上的时刻后端只给「时:分」，而且是 UTC，换成浏览器时区 */
function localClock(hm: string): string {
  const [h, m] = hm.split(":").map(Number);
  if (!Number.isFinite(h) || !Number.isFinite(m)) return hm;
  const d = new Date();
  d.setUTCHours(h, m, 0, 0);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

/* ── 页面 ─────────────────────────────────────────── */

export default function BtMonitor() {
  const t = useT();
  const { user } = useAuth();
  const isAdmin = user?.role === "admin";
  const [params, setParams] = useSearchParams();
  const raw = params.get("tab");
  const tab = raw === "alerts" || raw === "monitors" ? raw : "resource";
  const setTab = (k: string) => setParams(k === "resource" ? {} : { tab: k }, { replace: true });

  const [points, setPoints] = useState<Point[] | null>(null);
  const [info, setInfo] = useState<SystemInfo | null>(null);
  const [monitors, setMonitors] = useState<Monitor[] | null>(null);
  const [alerts, setAlerts] = useState<Alert[] | null>(null);
  const [status, setStatus] = useState("firing");
  const [search, setSearch] = useState("");
  const [error, setError] = useState("");
  const [ok, setOk] = useState("");
  const [busy, setBusy] = useState(false);
  const [adding, setAdding] = useState(false);
  const [form, setForm] = useState({ name: "", url: "", interval: "60", type: "http", port: "", keyword: "" });
  const [removing, setRemoving] = useState<Monitor[] | null>(null);

  const loadResource = useCallback(() => {
    api.get<{ points: Point[] }>("/dashboard/metrics-history").then((d) => setPoints((d.points || []).map((x) => ({ ...x, time: localClock(x.time) })))).catch(() => setPoints([]));
    if (isAdmin) api.get<SystemInfo>("/system/info").then(setInfo).catch(() => {});
  }, [isAdmin]);
  const loadMonitors = useCallback(() => api.get<Monitor[]>("/monitors").then(setMonitors).catch((e) => { setMonitors([]); setError(errText(e)); }), []);
  const loadAlerts = useCallback(() => api.get<Alert[]>(`/alerts?limit=100${status ? `&status=${status}` : ""}`).then(setAlerts).catch((e) => { setAlerts([]); setError(errText(e)); }), [status]);
  useEffect(() => {
    if (tab === "resource") {
      loadResource();
      const timer = setInterval(loadResource, 60000);
      return () => clearInterval(timer);
    }
    if (tab === "monitors") void loadMonitors();
    if (tab === "alerts") void loadAlerts();
  }, [tab, loadResource, loadMonitors, loadAlerts]);

  const act = async (fn: () => Promise<unknown>, done: string, reload: () => unknown) => {
    setBusy(true);
    setError("");
    setOk("");
    try {
      await fn();
      setOk(done);
      await reload();
      return true;
    } catch (err) {
      setError(errText(err));
      return false;
    } finally {
      setBusy(false);
    }
  };
  const each = async (rows: Monitor[], fn: (m: Monitor) => Promise<unknown>) => {
    const failed: string[] = [];
    for (const m of rows) {
      try {
        await fn(m);
      } catch (err) {
        failed.push(`${m.name}：${errText(err)}`);
      }
    }
    if (failed.length) throw new Error(t(`${rows.length - failed.length} 个成功，${failed.length} 个失败 — ${failed.join("；")}`, `${rows.length - failed.length} ok, ${failed.length} failed — ${failed.join("; ")}`));
  };

  const q = search.trim().toLowerCase();
  const stateOf = (m: Monitor) =>
    !m.enabled ? <span className="text-dark-400">{t("已暂停", "Paused")}</span>
      : m.status === "up" ? <span className="text-rust-400">{t("正常", "Up")}</span>
        : m.status === "down" ? <span className="text-danger-500 font-medium">{t("异常", "Down")}</span>
          : <span className="text-dark-300">{t("等待检查", "Pending")}</span>;
  const monitorColumns: BtColumn<Monitor>[] = [
    { key: "name", title: t("名称", "Name"), sort: (m) => m.name, render: (m) => <span className="font-medium text-dark-50">{m.name}</span> },
    { key: "url", title: t("监控地址", "Target"), render: (m) => <span className="font-mono">{m.url}</span> },
    { key: "type", title: t("类型", "Type"), render: (m) => m.monitor_type.toUpperCase() },
    { key: "status", title: t("状态", "Status"), sort: (m) => m.status, render: stateOf },
    { key: "rt", title: t("响应", "Response"), sort: (m) => m.last_response_time ?? -1, render: (m) => (m.last_response_time !== null ? `${m.last_response_time} ms${m.last_status_code ? ` / ${m.last_status_code}` : ""}` : "-") },
    { key: "interval", title: t("频率", "Every"), render: (m) => t(`${m.check_interval} 秒`, `${m.check_interval}s`) },
    { key: "last", title: t("上次检查", "Last check"), render: (m) => when(m.last_checked_at) },
    {
      key: "ops", title: t("操作", "Actions"), align: "right",
      render: (m) => <BtActions actions={[
        { label: t("检查", "Check"), disabled: busy, title: t("立即检查一次", "Check now"), onClick: () => act(() => api.post(`/monitors/${m.id}/check`, {}), t(`已检查 ${m.name}`, `Checked ${m.name}`), loadMonitors) },
        { label: m.enabled ? t("暂停", "Pause") : t("启用", "Resume"), disabled: busy, onClick: () => act(() => api.put(`/monitors/${m.id}`, { enabled: !m.enabled }), m.enabled ? t(`${m.name} 已暂停`, `${m.name} paused`) : t(`${m.name} 已启用`, `${m.name} resumed`), loadMonitors) },
        { label: t("删除", "Delete"), danger: true, onClick: () => setRemoving([m]) },
      ]} />,
    },
  ];
  const severity = (s: string) => (s === "critical" ? <span className="text-danger-500 font-medium">{t("严重", "Critical")}</span> : s === "warning" ? <span style={{ color: "#b45309" }}>{t("警告", "Warning")}</span> : <span className="text-dark-300">{t("提示", "Info")}</span>);
  const alertStatus = (s: string) => (s === "firing" ? <span className="text-danger-500">{t("未处理", "Firing")}</span> : s === "acknowledged" ? <span style={{ color: "#b45309" }}>{t("已确认", "Acknowledged")}</span> : <span className="text-rust-400">{t("已解决", "Resolved")}</span>);
  const alertColumns: BtColumn<Alert>[] = [
    { key: "sev", title: t("级别", "Severity"), sort: (a) => a.severity, render: (a) => severity(a.severity) },
    { key: "title", title: t("告警", "Alert"), render: (a) => <div><div className="text-dark-50">{a.title}</div><div className="text-xs text-dark-300" style={{ whiteSpace: "normal" }}>{a.message}</div></div> },
    { key: "status", title: t("状态", "Status"), sort: (a) => a.status, render: (a) => alertStatus(a.status) },
    { key: "time", title: t("发生时间", "Raised"), sort: (a) => a.created_at, render: (a) => when(a.created_at) },
    {
      key: "ops", title: t("操作", "Actions"), align: "right",
      render: (a) => a.status === "resolved" ? <span className="text-dark-400">{when(a.resolved_at)}</span> : <BtActions actions={[
        ...(a.status === "firing" ? [{ label: t("确认", "Acknowledge"), disabled: busy, title: t("表示已经有人在处理", "Someone is on it"), onClick: () => { void act(() => api.put(`/alerts/${a.id}/acknowledge`, {}), t("已确认", "Acknowledged"), loadAlerts); } }] : []),
        { label: t("解决", "Resolve"), disabled: busy, onClick: () => { void act(() => api.put(`/alerts/${a.id}/resolve`, {}), t("已标记为解决", "Resolved"), loadAlerts); } },
      ]} />,
    },
  ];

  return (
    <BtPage>
      <BtTabs
        tabs={[
          { key: "resource", label: t("资源监控", "Resources") },
          { key: "monitors", label: t("网站监控", "Uptime"), count: monitors?.length },
          { key: "alerts", label: t("告警", "Alerts") },
        ]}
        active={tab}
        onChange={(k) => { setSearch(""); setTab(k); }}
        right={<Link className="bt-link" to="/monitoring?view=orig" title={t("证书到期、维护窗口、状态页、值班与升级策略", "Certificates, maintenance, status page, on-call")}>{t("证书、维护窗口与状态页", "Certificates & status page")}</Link>}
      />
      <BtCard>
        {error && <div className="mb-3"><BtNotice kind="error" onClose={() => setError("")}>{error}</BtNotice></div>}
        {ok && <div className="mb-3"><BtNotice kind="ok" onClose={() => setOk("")}>{ok}</BtNotice></div>}

        {tab === "resource" && (
          <>
            {info && (
              <dl className="bt-kv mb-4">
                <div><dt>{t("负载（1 分钟）", "Load (1 min)")}</dt><dd>{info.load_avg_1.toFixed(2)}</dd></div>
                <div><dt>CPU</dt><dd>{info.cpu_usage.toFixed(1)}%<span className="ml-2 text-xs font-normal text-dark-300">{t(`${info.cpu_count} 核`, `${info.cpu_count} cores`)}</span></dd></div>
                <div><dt>{t("内存", "Memory")}</dt><dd>{(info.mem_used_mb / 1024).toFixed(1)} / {(info.mem_total_mb / 1024).toFixed(1)} GB</dd></div>
                <div><dt>{t("磁盘 /", "Disk /")}</dt><dd>{info.disk_used_gb.toFixed(1)} / {info.disk_total_gb.toFixed(1)} GB</dd></div>
              </dl>
            )}
            <BtToolbar>
              <span className="text-dark-300">{t("最近 24 小时，每 15 分钟一个点", "Last 24 hours, one point per 15 minutes")}</span>
              <span className="flex-1" />
              <BtBtn onClick={loadResource}>{t("刷新", "Refresh")}</BtBtn>
            </BtToolbar>
            {points === null ? <div className="bt-empty">{t("加载中…", "Loading…")}</div> : (
              <div className="bt-charts">
                <Chart title={t("CPU 使用率", "CPU usage")} color="#17863a" points={points} pick={(p) => p.cpu} />
                <Chart title={t("内存使用率", "Memory usage")} color="#2563a8" points={points} pick={(p) => p.mem} />
                <Chart title={t("磁盘使用率", "Disk usage")} color="#b45309" points={points} pick={(p) => p.disk} />
              </div>
            )}
            <ul className="bt-tips mt-3">
              <li>{t("多台服务器时，曲线是各节点的平均值；每台的实时数据在「节点管理」和原版仪表盘里。", "With several servers the curves are averages; per-server live data is on the Servers page and the original dashboard.")}</li>
            </ul>
          </>
        )}

        {tab === "monitors" && (
          <>
            <BtToolbar>
              <BtBtn kind="primary" onClick={() => { setForm({ name: "", url: "", interval: "60", type: "http", port: "", keyword: "" }); setAdding(true); }}>{t("添加监控", "Add monitor")}</BtBtn>
              <span className="flex-1" />
              <BtSearch value={search} onChange={setSearch} placeholder={t("请输入名称或地址", "Search monitors")} />
              <BtBtn onClick={() => { setMonitors(null); void loadMonitors(); }}>{t("刷新", "Refresh")}</BtBtn>
            </BtToolbar>
            <BtTable
              rows={(monitors || []).filter((m) => !q || m.name.toLowerCase().includes(q) || m.url.toLowerCase().includes(q))}
              columns={monitorColumns}
              rowKey={(m) => m.id}
              loading={monitors === null}
              empty={t("还没有监控，点「添加监控」创建第一个", "No monitors yet")}
              batch={[
                { key: "pause", label: t("暂停监控", "Pause"), run: (list) => { void act(() => each(list.filter((m) => m.enabled), (m) => api.put(`/monitors/${m.id}`, { enabled: false })), t("已暂停所选监控", "Paused"), loadMonitors); } },
                { key: "resume", label: t("启用监控", "Resume"), run: (list) => { void act(() => each(list.filter((m) => !m.enabled), (m) => api.put(`/monitors/${m.id}`, { enabled: true })), t("已启用所选监控", "Resumed"), loadMonitors); } },
                { key: "delete", label: t("删除监控", "Delete"), run: (list) => setRemoving(list) },
              ]}
            />
          </>
        )}

        {tab === "alerts" && (
          <>
            <BtToolbar>
              <select className="bt-select" value={status} onChange={(e) => { setAlerts(null); setStatus(e.target.value); }} aria-label={t("告警状态", "Status")}>
                <option value="firing">{t("未处理", "Firing")}</option>
                <option value="acknowledged">{t("已确认", "Acknowledged")}</option>
                <option value="resolved">{t("已解决", "Resolved")}</option>
                <option value="">{t("全部", "All")}</option>
              </select>
              <Link className="bt-btn bt-btn-default" to="/settings">{t("通知设置", "Notification settings")}</Link>
              <span className="flex-1" />
              <BtBtn onClick={() => { setAlerts(null); void loadAlerts(); }}>{t("刷新", "Refresh")}</BtBtn>
            </BtToolbar>
            <BtTable rows={alerts || []} columns={alertColumns} rowKey={(a) => a.id} loading={alerts === null} empty={status === "firing" ? t("没有未处理的告警", "Nothing firing") : t("没有告警", "No alerts")} />
          </>
        )}
      </BtCard>

      {adding && (
        <BtDialog title={t("添加监控", "Add monitor")} onClose={() => setAdding(false)} width={600}
          footer={
            <>
              <BtBtn onClick={() => setAdding(false)}>{t("取消", "Cancel")}</BtBtn>
              <BtBtn kind="primary" disabled={busy || !form.name.trim() || !form.url.trim() || (form.type === "tcp" && !form.port)} onClick={async () => {
                if (await act(() => api.post("/monitors", {
                  name: form.name.trim(), url: form.url.trim(), check_interval: parseInt(form.interval, 10), monitor_type: form.type,
                  port: form.type === "tcp" ? parseInt(form.port, 10) : null, keyword: form.type === "http" && form.keyword.trim() ? form.keyword.trim() : null,
                  keyword_must_contain: true, alert_slack_url: null, alert_discord_url: null, custom_headers: null,
                }), t(`监控 ${form.name.trim()} 已添加`, `Monitor ${form.name.trim()} added`), loadMonitors)) setAdding(false);
              }}>{busy ? t("提交中…", "Submitting…") : t("确定", "OK")}</BtBtn>
            </>
          }>
          {error && <div className="mb-4"><BtNotice kind="error">{error}</BtNotice></div>}
          <BtRow label={t("名称", "Name")} required><input className="bt-input" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} autoFocus /></BtRow>
          <BtRow label={t("类型", "Type")}>
            <select className="bt-select" style={{ width: 220 }} value={form.type} onChange={(e) => setForm({ ...form, type: e.target.value })}>
              <option value="http">{t("网址（HTTP/HTTPS）", "URL (HTTP/HTTPS)")}</option>
              <option value="tcp">{t("端口（TCP）", "Port (TCP)")}</option>
              <option value="ping">Ping</option>
            </select>
          </BtRow>
          <BtRow label={form.type === "http" ? t("网址", "URL") : t("主机", "Host")} required>
            <input className="bt-input font-mono" value={form.url} onChange={(e) => setForm({ ...form, url: e.target.value })} placeholder={form.type === "http" ? "https://www.example.com" : "example.com"} />
          </BtRow>
          {form.type === "tcp" && <BtRow label={t("端口", "Port")} required><input className="bt-input" style={{ width: 160 }} value={form.port} onChange={(e) => setForm({ ...form, port: e.target.value.replace(/\D/g, "") })} placeholder="3306" /></BtRow>}
          {form.type === "http" && <BtRow label={t("关键词", "Keyword")} hint={t("可以不填；填了以后页面里没有这个词就算异常。", "Optional; the page must contain it.")}><input className="bt-input" value={form.keyword} onChange={(e) => setForm({ ...form, keyword: e.target.value })} /></BtRow>}
          <BtRow label={t("检查频率", "Interval")}>
            <select className="bt-select" style={{ width: 220 }} value={form.interval} onChange={(e) => setForm({ ...form, interval: e.target.value })}>
              {[["30", t("30 秒", "30 seconds")], ["60", t("1 分钟", "1 minute")], ["300", t("5 分钟", "5 minutes")], ["600", t("10 分钟", "10 minutes")], ["1800", t("30 分钟", "30 minutes")]].map(([v, label]) => <option key={v} value={v}>{label}</option>)}
            </select>
          </BtRow>
        </BtDialog>
      )}
      {removing && (
        <BtConfirm title={t("删除监控", "Delete monitor")} danger busy={busy} okText={t("删除", "Delete")} onCancel={() => setRemoving(null)}
          onOk={async () => {
            const list = removing;
            await act(() => each(list, (m) => api.delete(`/monitors/${m.id}`)), t(`已删除 ${list.length} 个监控`, `Deleted ${list.length} monitor(s)`), loadMonitors);
            setRemoving(null);
          }}>
          <p>{t(`确定删除下面 ${removing.length} 个监控吗？它们的检查记录也会一起删除。`, `Delete ${removing.length} monitor(s)? Their check history is removed too.`)}</p>
          <ul className="mt-2 font-mono text-dark-200">{removing.map((m) => <li key={m.id}>{m.name}</li>)}</ul>
        </BtConfirm>
      )}
    </BtPage>
  );
}
