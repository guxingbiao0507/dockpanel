// 宝塔式的「监控」页：资源监控（最近 24 小时的 CPU、内存、磁盘曲线）、网站监控、告警。
// 数据走原版的 /api/dashboard/metrics-history、/api/monitors、/api/alerts；
// 状态条、可用率、证书到期和详情见 ../uptime.tsx；维护窗口、状态页、值班和升级策略留在原版页面。
import { useCallback, useEffect, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { api } from "../../../api";
import { useAuth } from "../../../context/AuthContext";
import { listAll } from "../../requests";
import {
  BtActions, BtBtn, BtCard, BtConfirm, BtDialog, BtNotice, BtPage, BtRow, BtSearch, BtState, BtTable, BtTabs, BtToolbar,
  errText, localTime as when, useT, type BtColumn,
} from "../kit";
import { CertDays, MonitorDetail, Pct, StatusBar, cronJobs, type Overview } from "../uptime";

interface Point { cpu: number; mem: number; disk: number; time: string }
interface SystemInfo { cpu_usage: number; cpu_count: number; load_avg_1: number; mem_used_mb: number; mem_total_mb: number; disk_used_gb: number; disk_total_gb: number }
interface Monitor { id: string; url: string; name: string; check_interval: number; status: string; last_checked_at: string | null; last_response_time: number | null; last_status_code: number | null; enabled: boolean; monitor_type: string; port: number | null; keyword: string | null; keyword_must_contain: boolean; heartbeat_token: string | null }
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
  const BLANK = { id: "", name: "", url: "", interval: "60", type: "http", port: "", keyword: "", must: true, retries: "0", jsonPath: "", jsonExpect: "", dnsExpect: "", server: "", script: "", slowMs: "", remind: "0", notify: "", notifySet: false, notifyDrop: false, task: "", more: false };
  const [form, setForm] = useState(BLANK);
  const [nodes, setNodes] = useState<{ id: string; name: string; is_local?: boolean }[]>([]);
  const [tasks, setTasks] = useState<{ id: string; name: string }[]>([]);
  const [overview, setOverview] = useState<Overview>({});
  const [certWarn, setCertWarn] = useState(14);
  const [detail, setDetail] = useState<string | null>(null);
  const [removing, setRemoving] = useState<Monitor[] | null>(null);

  const loadResource = useCallback(() => {
    api.get<{ points: Point[] }>("/dashboard/metrics-history").then((d) => setPoints((d.points || []).map((x) => ({ ...x, time: localClock(x.time) })))).catch(() => setPoints([]));
    if (isAdmin) api.get<SystemInfo>("/system/info").then(setInfo).catch(() => {});
    if (isAdmin) listAll<{ id: string; name: string; is_local?: boolean }>("/servers").then(setNodes).catch(() => {});
  }, [isAdmin]);
  // 对话框打开时读所选节点上的计划任务，供「异常时执行」挑选
  useEffect(() => {
    if (!adding || !isAdmin) return;
    let live = true;
    cronJobs(form.server).then((list) => { if (live) setTasks(list); }).catch(() => { if (live) setTasks([]); });
    return () => { live = false; };
  }, [adding, isAdmin, form.server]);
  // 状态条、可用率和证书天数只有管理员的汇总接口给；拿不到时列表照常显示，这几列为空
  const loadOverview = useCallback(() => api.get<{ monitors: Overview; cert_warn_days: number }>("/plus/uptime/overview").then((d) => { setOverview(d.monitors || {}); setCertWarn(d.cert_warn_days || 14); }).catch(() => {}), []);
  const loadMonitors = useCallback(() => { void loadOverview(); return api.get<Monitor[]>("/monitors").then(setMonitors).catch((e) => { setMonitors([]); setError(errText(e)); }); }, [loadOverview]);
  const loadAlerts = useCallback(() => api.get<Alert[]>(`/alerts?limit=100${status ? `&status=${status}` : ""}`).then(setAlerts).catch((e) => { setAlerts([]); setError(errText(e)); }), [status]);
  useEffect(() => {
    if (tab === "resource") {
      loadResource();
      const timer = setInterval(loadResource, 60000);
      return () => clearInterval(timer);
    }
    if (tab === "monitors") {
      void loadMonitors();
      const timer = setInterval(() => { void loadMonitors(); }, 60000);
      return () => clearInterval(timer);
    }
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

  // 给还没有监控的网站各加一个：有证书的用 https，没有的用 http
  const addSites = () => act(async () => {
    const list = await listAll<{ id: string; domain: string; ssl_enabled?: boolean }>("/sites");
    const have = new Set((monitors || []).map((m) => m.url.replace(/^https?:\/\//, "").replace(/\/.*$/, "").toLowerCase()));
    const todo = list.filter((x) => x.domain && !have.has(x.domain.toLowerCase()));
    if (todo.length === 0) throw new Error(t("这台服务器上的网站都已经有监控了", "Every site already has a monitor"));
    const failed: string[] = [];
    for (const x of todo) {
      try {
        await api.post("/monitors", { name: x.domain, url: `${x.ssl_enabled ? "https" : "http"}://${x.domain}`, check_interval: 60, monitor_type: "http", port: null, keyword: null, keyword_must_contain: true, alert_slack_url: null, alert_discord_url: null, custom_headers: null });
      } catch (e) { failed.push(`${x.domain}：${errText(e)}`); }
    }
    if (failed.length) throw new Error(t(`${todo.length - failed.length} 个已添加，${failed.length} 个失败 — ${failed.join("；")}`, `${todo.length - failed.length} added, ${failed.length} failed — ${failed.join("; ")}`));
  }, t("已为没有监控的网站添加监控", "Monitors added for unmonitored sites"), loadMonitors);

  const q = search.trim().toLowerCase();
  const stateOf = (m: Monitor) =>
    !m.enabled ? <span className="text-dark-400">{t("已暂停", "Paused")}</span>
      : m.status === "up" ? <span className="text-rust-400">{t("正常", "Up")}</span>
        : m.status === "down" ? <span className="text-danger-500 font-medium">{t("异常", "Down")}</span>
          : <span className="text-dark-300">{t("等待检查", "Pending")}</span>;
  const monitorColumns: BtColumn<Monitor>[] = [
    { key: "name", title: t("名称", "Name"), sort: (m) => m.name, render: (m) => <span className="font-medium text-dark-50">{m.name}</span> },
    { key: "url", title: t("监控地址", "Target"), render: (m) => <span title={m.last_response_time !== null ? t(`上次响应 ${m.last_response_time} ms${m.last_status_code ? `，状态码 ${m.last_status_code}` : ""}`, `Last response ${m.last_response_time} ms`) : undefined}><span className="bt-tag mr-1">{m.monitor_type === "heartbeat" ? t("心跳", "Beat") : m.monitor_type.toUpperCase()}</span>{overview[m.id]?.opts?.json_path ? <span className="bt-tag mr-1">JSON</span> : null}<span className="font-mono">{m.monitor_type === "tcp" && m.port ? `${m.url}:${m.port}` : m.url}</span></span> },
    { key: "status", title: t("状态", "Status"), sort: (m) => m.status, render: stateOf },
    { key: "bar", title: t("最近检查", "Recent"), render: (m) => <StatusBar bar={overview[m.id]?.bar ?? []} paused={!m.enabled} /> },
    { key: "day", title: t("24 小时", "24h"), sort: (m) => overview[m.id]?.uptime_24h ?? -1, render: (m) => <Pct value={overview[m.id]?.uptime_24h} /> },
    { key: "month", title: t("30 天", "30d"), sort: (m) => overview[m.id]?.uptime_30d ?? -1, render: (m) => <Pct value={overview[m.id]?.uptime_30d} /> },
    { key: "cert", title: t("证书", "Cert"), sort: (m) => overview[m.id]?.cert?.days ?? 99999, render: (m) => <CertDays info={overview[m.id]} warn={certWarn} /> },
    {
      key: "ops", title: t("操作", "Actions"), align: "right",
      render: (m) => <BtActions actions={[
        { label: t("详情", "Details"), onClick: () => setDetail(m.id) },
        { label: t("编辑", "Edit"), onClick: () => { setError(""); setForm({ id: m.id, name: m.name, url: m.url, interval: String(m.check_interval), type: m.monitor_type, port: m.port ? String(m.port) : "", keyword: m.keyword || "", must: m.keyword_must_contain, retries: String(overview[m.id]?.opts?.retries ?? 0), jsonPath: overview[m.id]?.opts?.json_path ?? "", jsonExpect: overview[m.id]?.opts?.json_expect ?? "", dnsExpect: overview[m.id]?.opts?.dns_expect ?? "", server: overview[m.id]?.opts?.server_id ?? "", script: overview[m.id]?.opts?.script ?? "", slowMs: overview[m.id]?.opts?.slow_ms ? String(overview[m.id]?.opts?.slow_ms) : "", remind: String(overview[m.id]?.opts?.remind_mins ?? 0), notify: "", notifySet: !!overview[m.id]?.opts?.notify_set, notifyDrop: false, task: overview[m.id]?.opts?.task_cron ?? "", more: !!(overview[m.id]?.opts?.slow_ms || overview[m.id]?.opts?.remind_mins || overview[m.id]?.opts?.notify_set || overview[m.id]?.opts?.task_cron) }); setAdding(true); } },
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
              <BtBtn kind="primary" onClick={() => { setError(""); setForm(BLANK); setAdding(true); }}>{t("添加监控", "Add monitor")}</BtBtn>
              {isAdmin && <BtBtn disabled={busy} title={t("给这台服务器上还没有监控的网站各加一个", "Add a monitor for every site that has none")} onClick={() => { void addSites(); }}>{t("监控全部网站", "Monitor all sites")}</BtBtn>}
              <Link className="bt-btn bt-btn-default" to="/monitoring?tab=statuspage" title={t("对外公开的状态页，在原版页面里设置", "The public status page, set up on the original page")}>{t("状态页", "Status page")}</Link>
              <Link className="bt-btn bt-btn-default" to="/monitoring?tab=maintenance" title={t("维护期间不发告警，在原版页面里设置", "No alerts during maintenance; set up on the original page")}>{t("维护窗口", "Maintenance")}</Link>
              <span className="flex-1" />
              <BtSearch value={search} onChange={setSearch} placeholder={t("请输入名称或地址", "Search monitors")} />
              <BtBtn onClick={() => { setMonitors(null); void loadMonitors(); }}>{t("刷新", "Refresh")}</BtBtn>
            </BtToolbar>
            <div className="bt-dense">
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
            </div>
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
        <BtDialog title={form.id ? t("编辑监控", "Edit monitor") : t("添加监控", "Add monitor")} onClose={() => setAdding(false)} width={600}
          footer={
            <>
              <BtBtn onClick={() => setAdding(false)}>{t("取消", "Cancel")}</BtBtn>
              <BtBtn kind="primary" disabled={busy || !form.name.trim() || (form.type !== "heartbeat" && form.type !== "script" && !form.url.trim()) || (form.type === "tcp" && !form.port) || (form.type === "script" && !form.script.trim())} onClick={async () => {
                const body = {
                  name: form.name.trim(), url: form.type === "heartbeat" || form.type === "script" ? (form.url.trim() || form.name.trim()) : form.url.trim(), check_interval: parseInt(form.interval, 10), monitor_type: form.type,
                  port: form.type === "tcp" ? parseInt(form.port, 10) : null, keyword: form.type === "http" ? form.keyword.trim() : null,
                  keyword_must_contain: form.keyword.trim() ? form.must : true,
                };
                // 原版的监控保存后，再存这里加的几项（连续失败次数、JSON 规则、期望的解析地址）
                const extra = { retries: parseInt(form.retries, 10) || 0, json_path: form.type === "http" ? form.jsonPath.trim() : "", json_expect: form.type === "http" ? form.jsonExpect.trim() : "", dns_expect: form.type === "dns" ? form.dnsExpect.trim() : "",
                  server_id: form.server || null, script: form.type === "script" ? form.script : "", slow_ms: form.type === "heartbeat" ? 0 : parseInt(form.slowMs, 10) || 0, remind_mins: parseInt(form.remind, 10) || 0, task_cron: form.task,
                  // 通知地址存在面板里不回显：不填就保持原来的，勾了「去掉」才清空
                  ...(form.notify.trim() ? { notify_url: form.notify.trim() } : form.notifyDrop ? { notify_url: "" } : {}) };
                const save = async () => {
                  const saved = form.id ? { id: form.id } : await api.post<{ id: string }>("/monitors", { ...body, keyword: body.keyword || null, alert_slack_url: null, alert_discord_url: null, custom_headers: null });
                  if (form.id) await api.put(`/monitors/${form.id}`, body);
                  if (isAdmin) await api.put(`/plus/uptime/${saved.id}/opts`, extra);
                };
                if (await act(save,
                  form.id ? t(`监控 ${body.name} 已保存`, `Monitor ${body.name} saved`) : t(`监控 ${body.name} 已添加`, `Monitor ${body.name} added`), loadMonitors)) setAdding(false);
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
              {isAdmin && <option value="dns">{t("域名解析（DNS）", "DNS resolution")}</option>}
              {isAdmin && <option value="process">{t("进程（节点上有没有在运行）", "Process (running on a node)")}</option>}
              {isAdmin && <option value="script">{t("脚本（在节点上跑一段检查）", "Script (a check run on a node)")}</option>}
              <option value="heartbeat">{t("心跳（定时任务跑完来上报）", "Heartbeat (a job reports in)")}</option>
            </select>
          </BtRow>
          {(form.type === "process" || form.type === "script") && <BtRow label={t("节点", "Node")} hint={t("在哪台服务器上检查。节点代理要升级到带这个功能的版本。", "Which server runs the check. Its agent must be recent enough.")}>
            <select className="bt-select" style={{ width: 260 }} value={form.server} onChange={(e) => setForm({ ...form, server: e.target.value, task: "" })}>
              <option value="">{t("面板本机", "This panel's machine")}</option>
              {nodes.filter((n) => !n.is_local).map((n) => <option key={n.id} value={n.id}>{n.name}</option>)}
            </select>
          </BtRow>}
          {form.type === "process" && <BtRow label={t("进程", "Process")} required hint={t("命令行里包含这段文字的进程有一个在运行就算正常，和 ps -ef | grep 的找法一样。写得具体一些，比如 order-service.jar。", "Normal while a process whose command line contains this text is running, as ps -ef | grep would find it.")}><input className="bt-input font-mono" value={form.url} onChange={(e) => setForm({ ...form, url: e.target.value })} placeholder="order-service.jar" /></BtRow>}
          {form.type === "script" && <BtRow label={t("检查脚本", "Script")} required hint={t("以 root 身份用 bash 运行，最长 30 秒。退出码是 0 算正常，不是 0 算异常，脚本输出的内容会写进告警。", "Run by bash as root, 30 seconds at most. Exit code 0 is normal; anything else is down, and the output goes into the alert.")}>
            <textarea className="bt-input bt-code" rows={5} value={form.script} onChange={(e) => setForm({ ...form, script: e.target.value })} placeholder={'# 例：备份文件要是今天的\ntest -n "$(find /data/backup -name \'*.sql.gz\' -mtime -1)" || { echo 今天没有新的备份; exit 1; }'} />
          </BtRow>}
          {form.type !== "heartbeat" && form.type !== "process" && form.type !== "script" && <BtRow label={form.type === "http" ? t("网址", "URL") : t("主机", "Host")} required hint={t("可以是这台服务器上的网站，也可以是任何外部地址；内网地址不能监控。", "A site on this server or any external address; internal addresses are refused.")}>
            <input className="bt-input font-mono" value={form.url} onChange={(e) => setForm({ ...form, url: e.target.value })} placeholder={form.type === "http" ? "https://www.example.com" : "example.com"} />
          </BtRow>}
          {form.type === "heartbeat" && <div className="mb-3"><BtNotice kind="info">{t("心跳监控不主动检查：保存后在「详情」里拿到一个上报地址，加到定时任务或脚本的最后。超过下面的间隔没有上报，就算异常并发告警。", "A heartbeat monitor checks nothing itself: after saving, Details shows an address for your job to call. No call within the interval below means down.")}</BtNotice></div>}
          {form.type === "dns" && <BtRow label={t("期望地址", "Expected IP")} hint={t("可以不填：不填时域名能解析出地址就算正常；填了以后解析结果里必须有这个 IP。只查 A 和 AAAA 记录。", "Optional. Empty: any address is fine. Set: the answers must include this IP. A and AAAA only.")}><input className="bt-input font-mono" style={{ width: 260 }} value={form.dnsExpect} onChange={(e) => setForm({ ...form, dnsExpect: e.target.value })} placeholder="203.0.113.10" /></BtRow>}
          {form.type === "tcp" && <BtRow label={t("端口", "Port")} required><input className="bt-input" style={{ width: 160 }} value={form.port} onChange={(e) => setForm({ ...form, port: e.target.value.replace(/\D/g, "") })} placeholder="3306" /></BtRow>}
          {form.type === "http" && <BtRow label={t("关键词", "Keyword")} hint={t("可以不填；填了以后页面里没有这个词就算异常。", "Optional; the page must contain it.")}><input className="bt-input" value={form.keyword} onChange={(e) => setForm({ ...form, keyword: e.target.value })} /></BtRow>}
          {form.type === "http" && form.keyword.trim() && <BtRow label={t("判断方式", "Rule")}>
            <select className="bt-select" style={{ width: 220 }} value={form.must ? "1" : "0"} onChange={(e) => setForm({ ...form, must: e.target.value === "1" })}>
              <option value="1">{t("页面里要有这个词", "Page must contain it")}</option>
              <option value="0">{t("页面里不能出现这个词", "Page must not contain it")}</option>
            </select>
          </BtRow>}
          {form.type === "http" && isAdmin && <BtRow label={t("JSON 检查", "JSON rule")} hint={t("给接口用，可以不填。左边填字段路径（如 data.status 或 items.0.name），右边填期望的值；右边不填时这个字段有值就算正常。", "For APIs; optional. A field path (data.status, items.0.name) and the value it must have; with no value, the field just has to be set.")}>
            <span className="flex gap-2"><input className="bt-input font-mono" style={{ width: 220 }} value={form.jsonPath} onChange={(e) => setForm({ ...form, jsonPath: e.target.value })} placeholder="data.status" aria-label={t("字段路径", "Field path")} /><input className="bt-input font-mono" style={{ width: 160 }} value={form.jsonExpect} onChange={(e) => setForm({ ...form, jsonExpect: e.target.value })} placeholder="ok" aria-label={t("期望的值", "Expected value")} /></span>
          </BtRow>}
          {form.type !== "heartbeat" && isAdmin && <BtRow label={t("告警时机", "Alert after")} hint={t("偶尔一次超时不想被打扰时调大。失败的那几次仍然会记在状态条里。", "Raise it to ignore a single blip. The failed checks still show in the status bar.")}>
            <select className="bt-select" style={{ width: 220 }} value={form.retries} onChange={(e) => setForm({ ...form, retries: e.target.value })}>
              {[0, 1, 2, 3, 5].map((n) => <option key={n} value={n}>{n === 0 ? t("失败 1 次就告警", "The first failure") : t(`连续失败 ${n + 1} 次才告警`, `${n + 1} failures in a row`)}</option>)}
            </select>
          </BtRow>}
          <BtRow label={form.type === "heartbeat" ? t("最长间隔", "Max gap") : t("检查频率", "Interval")}>
            <select className="bt-select" style={{ width: 220 }} value={form.interval} onChange={(e) => setForm({ ...form, interval: e.target.value })}>
              {[["30", t("30 秒", "30 seconds")], ["60", t("1 分钟", "1 minute")], ["300", t("5 分钟", "5 minutes")], ["600", t("10 分钟", "10 minutes")], ["1800", t("30 分钟", "30 minutes")]].map(([v, label]) => <option key={v} value={v}>{label}</option>)}
            </select>
          </BtRow>
          {isAdmin && <BtRow label={t("更多设置", "More")}>
            <button type="button" className="bt-link" onClick={() => setForm({ ...form, more: !form.more })}>{form.more ? t("收起", "Hide") : t("响应时间线、重复提醒、单独通知、异常时执行任务", "Slow line, reminders, own address, task on outage")}</button>
          </BtRow>}
          {isAdmin && form.more && <>
            {form.type !== "heartbeat" && <BtRow label={t("响应时间线", "Slow line")} hint={t("可以不填。填了以后，检查通过但用时超过这个毫秒数也算异常。", "Optional. A check that passes but takes longer than this counts as down.")}>
              <span className="flex items-center gap-2"><input className="bt-input" style={{ width: 120 }} value={form.slowMs} onChange={(e) => setForm({ ...form, slowMs: e.target.value.replace(/\D/g, "") })} placeholder="3000" /><span className="text-dark-300">{t("毫秒", "ms")}</span></span>
            </BtRow>}
            <BtRow label={t("重复提醒", "Remind")} hint={t("默认只在出问题和恢复时各通知一次。", "By default one notice when it breaks and one when it recovers.")}>
              <select className="bt-select" style={{ width: 260 }} value={form.remind} onChange={(e) => setForm({ ...form, remind: e.target.value })}>
                {([[0, t("不重复提醒", "No reminders")], [10, t("持续异常每 10 分钟提醒一次", "Every 10 minutes while down")], [30, t("每 30 分钟", "Every 30 minutes")], [60, t("每 1 小时", "Every hour")], [180, t("每 3 小时", "Every 3 hours")], [720, t("每 12 小时", "Every 12 hours")], [1440, t("每 24 小时", "Every 24 hours")]] as [number, string][]).map(([v, l]) => <option key={v} value={v}>{l}</option>)}
              </select>
            </BtRow>
            <BtRow label={t("单独通知", "Own address")} hint={form.notifySet ? t("已经设置了一个地址（不回显）。填新的会替换它。", "One is set (not shown). A new one replaces it.") : t("可以不填。除了账号统一的通知渠道，这个监控异常和恢复时再发到这个地址：飞书、钉钉、企业微信的群机器人地址，或任何 https 接口。", "Optional. Besides the account's channels, this monitor also tells this address: a Feishu, DingTalk or WeCom robot, or any https endpoint.")}>
              <input className="bt-input font-mono" value={form.notify} onChange={(e) => setForm({ ...form, notify: e.target.value, notifyDrop: false })} placeholder="https://" />
              {form.notifySet && <label className="flex items-center gap-1 mt-1 text-dark-300"><input type="checkbox" checked={form.notifyDrop} onChange={(e) => setForm({ ...form, notifyDrop: e.target.checked, notify: "" })} />{t("去掉已设置的地址", "Remove the stored address")}</label>}
            </BtRow>
            {form.type !== "process" && form.type !== "script" && nodes.filter((n) => !n.is_local).length > 0 && <BtRow label={t("任务所在节点", "Task node")}>
              <select className="bt-select" style={{ width: 260 }} value={form.server} onChange={(e) => setForm({ ...form, server: e.target.value, task: "" })}>
                <option value="">{t("面板本机", "This panel's machine")}</option>
                {nodes.filter((n) => !n.is_local).map((n) => <option key={n.id} value={n.id}>{n.name}</option>)}
              </select>
            </BtRow>}
            <BtRow label={t("异常时执行", "On outage")} hint={t("监控变成异常时启动一次这个计划任务，比如重启服务的脚本。任务在「计划任务」里建，可以把它设成停用，只在这里触发。", "Starts this scheduled task once when the monitor goes down, e.g. a restart script. Create it under Cron; it may stay disabled and only be started from here.")}>
              <select className="bt-select" style={{ width: 260 }} value={form.task} onChange={(e) => setForm({ ...form, task: e.target.value })}>
                <option value="">{t("不执行", "Nothing")}</option>
                {form.task && !tasks.some((j) => j.id === form.task) && <option value={form.task}>{form.task}</option>}
                {tasks.map((j) => <option key={j.id} value={j.id}>{j.name}</option>)}
              </select>
            </BtRow>
          </>}
        </BtDialog>
      )}
      {detail && (monitors || []).filter((m) => m.id === detail).map((m) => <MonitorDetail key={m.id} monitor={m} info={overview[m.id]} warn={certWarn} onClose={() => setDetail(null)} onChanged={() => { void loadOverview(); }} />)}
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
