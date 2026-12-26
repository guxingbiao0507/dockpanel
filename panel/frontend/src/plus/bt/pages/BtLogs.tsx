// 宝塔式的「日志」页：面板操作日志、面板运行日志、系统与服务日志、日志清理。
// 数据走原版的 /api/activity、/api/system-logs、/api/logs；实时跟踪、正则搜索、
// 访问统计、Docker 容器日志留在原版页面。
import { useCallback, useEffect, useState } from "react";
import { Link, Navigate, useSearchParams } from "react-router-dom";
import { api } from "../../../api";
import { useAuth } from "../../../context/AuthContext";
import { BtBtn, BtCard, BtConfirm, BtNotice, BtPage, BtSearch, BtTable, BtTabs, BtToolbar, errText, localTime as when, useT, type BtColumn } from "../kit";

interface Activity { id: string; user_email: string; action: string; target_type: string | null; target_name: string | null; details: unknown; ip_address: string | null; created_at: string; server_name: string | null }
interface SysLog { id: string; level: string; source: string; message: string; details: string | null; created_at: string }
interface LogFile { label: string; path: string; size: number; size_mb: number }
interface Sizes { files: LogFile[]; logrotate: boolean; total_mb: number }

const SERVICES = ["dockpanel-agent", "dockpanel-api", "nginx", "docker", "fail2ban", "postfix", "dovecot", "redis-server"];

export default function BtLogs() {
  const t = useT();
  const { user } = useAuth();
  // 旧地址 /activity、/system-logs 会带着原版的页签名跳过来
  const [params] = useSearchParams();
  const [tab, setTab] = useState(params.get("tab") === "system" ? "system" : "activity");
  const [error, setError] = useState("");
  const [ok, setOk] = useState("");
  const [search, setSearch] = useState("");

  const [activity, setActivity] = useState<Activity[] | null>(null);
  const [sys, setSys] = useState<SysLog[] | null>(null);
  const [level, setLevel] = useState("");
  const [since, setSince] = useState("24h");
  const [counts, setCounts] = useState<{ error: number; warning: number; info: number } | null>(null);

  const [kind, setKind] = useState("nginx_error");
  const [lineCount, setLineCount] = useState("200");
  const [text, setText] = useState<string | null>(null);

  const [sizes, setSizes] = useState<Sizes | null>(null);
  const [clearing, setClearing] = useState<LogFile | null>(null);
  const [busy, setBusy] = useState(false);

  const loadActivity = useCallback(() => {
    setActivity(null);
    api.get<Activity[]>("/activity?limit=200&offset=0").then(setActivity).catch((e) => { setActivity([]); setError(errText(e)); });
  }, []);
  const loadSys = useCallback(() => {
    setSys(null);
    api.get<SysLog[]>(`/system-logs?limit=200&offset=0&since=${since}${level ? `&level=${level}` : ""}`).then(setSys).catch((e) => { setSys([]); setError(errText(e)); });
    api.get<{ error: number; warning: number; info: number }>("/system-logs/count?since=24h").then(setCounts).catch(() => {});
  }, [since, level]);
  const loadFile = useCallback(() => {
    setText(null);
    const done = (s: string) => setText(s);
    if (kind.startsWith("svc:")) {
      api.get<{ logs: string }>(`/logs/service/${kind.slice(4)}?lines=${lineCount}`).then((d) => done(d.logs || "")).catch((e) => done(errText(e)));
    } else {
      api.get<string[]>(`/logs?type=${kind}&lines=${lineCount}`).then((d) => done(d.join("\n"))).catch((e) => done(errText(e)));
    }
  }, [kind, lineCount]);
  const loadSizes = useCallback(() => api.get<Sizes>("/logs/sizes").then(setSizes).catch((e) => { setSizes({ files: [], logrotate: false, total_mb: 0 }); setError(errText(e)); }), []);

  useEffect(() => {
    if (user?.role !== "admin") return;
    if (tab === "activity") loadActivity();
    if (tab === "system") loadSys();
    if (tab === "files") loadFile();
    if (tab === "clean") void loadSizes();
  }, [tab, user?.role, loadActivity, loadSys, loadFile, loadSizes]);

  if (!user) return null;
  if (user.role !== "admin") return <Navigate to="/" replace />;

  const q = search.trim().toLowerCase();
  const detail = (d: unknown) => (d === null || d === undefined || d === "" ? "" : typeof d === "string" ? d : JSON.stringify(d));
  const activityColumns: BtColumn<Activity>[] = [
    { key: "time", title: t("操作时间", "Time"), sort: (a) => a.created_at, width: "170px", render: (a) => when(a.created_at) },
    { key: "user", title: t("用户", "User"), sort: (a) => a.user_email, render: (a) => a.user_email },
    { key: "action", title: t("操作", "Action"), sort: (a) => a.action, render: (a) => <span className={/delete|remove/i.test(a.action) ? "text-danger-500" : "text-dark-50"}>{a.action}</span> },
    { key: "target", title: t("对象", "Target"), render: (a) => (a.target_name ? <span><span className="text-dark-300">{a.target_type} </span><span className="font-mono">{a.target_name}</span></span> : "-") },
    { key: "detail", title: t("详情", "Details"), render: (a) => <span className="block truncate text-dark-300" style={{ maxWidth: 320 }} title={detail(a.details)}>{detail(a.details) || "-"}</span> },
    { key: "ip", title: "IP", render: (a) => <span className="font-mono">{a.ip_address || "-"}</span> },
  ];
  const levelName = (l: string) => (l === "error" ? <span className="text-danger-500 font-medium">{t("错误", "Error")}</span> : l === "warning" ? <span style={{ color: "#b45309" }}>{t("警告", "Warning")}</span> : <span className="text-dark-300">{t("信息", "Info")}</span>);
  const sysColumns: BtColumn<SysLog>[] = [
    { key: "time", title: t("时间", "Time"), sort: (r) => r.created_at, width: "170px", render: (r) => when(r.created_at) },
    { key: "level", title: t("级别", "Level"), sort: (r) => r.level, render: (r) => levelName(r.level) },
    { key: "source", title: t("来源", "Source"), sort: (r) => r.source, render: (r) => <span className="font-mono">{r.source}</span> },
    { key: "msg", title: t("内容", "Message"), render: (r) => <div style={{ whiteSpace: "normal", minWidth: 280 }}><div className="text-dark-50">{r.message}</div>{r.details && <div className="text-xs text-dark-300 break-all">{r.details}</div>}</div> },
  ];
  const fileColumns: BtColumn<LogFile>[] = [
    { key: "label", title: t("日志", "Log"), sort: (f) => f.label, render: (f) => f.label },
    { key: "path", title: t("文件", "File"), render: (f) => <span className="font-mono">{f.path}</span> },
    { key: "size", title: t("大小", "Size"), sort: (f) => f.size, render: (f) => (f.size_mb >= 1 ? `${f.size_mb.toFixed(1)} MB` : `${Math.round(f.size / 1024)} KB`) },
    { key: "ops", title: t("操作", "Actions"), align: "right", render: (f) => <button type="button" className="bt-link bt-link-danger" disabled={f.size === 0} onClick={() => setClearing(f)}>{t("清空", "Clear")}</button> },
  ];
  const shownLines = text === null ? null : q ? text.split("\n").filter((l) => l.toLowerCase().includes(q)).join("\n") : text;

  return (
    <BtPage>
      <BtTabs
        tabs={[
          { key: "activity", label: t("面板操作日志", "Panel activity") },
          { key: "system", label: t("面板运行日志", "Panel events"), count: counts?.error || undefined },
          { key: "files", label: t("系统与服务日志", "System & services") },
          { key: "clean", label: t("日志清理", "Cleanup") },
        ]}
        active={tab}
        onChange={(k) => { setSearch(""); setTab(k); }}
        right={<Link className="bt-link" to="/logs?view=orig" title={t("实时跟踪、正则搜索、访问统计、容器日志、按站点查看", "Live tail, regex search, stats, container logs")}>{t("实时跟踪与搜索", "Live tail & search")}</Link>}
      />
      <BtCard>
        {error && <div className="mb-3"><BtNotice kind="error" onClose={() => setError("")}>{error}</BtNotice></div>}
        {ok && <div className="mb-3"><BtNotice kind="ok" onClose={() => setOk("")}>{ok}</BtNotice></div>}

        {tab === "activity" && (
          <>
            <BtToolbar>
              <span className="text-dark-300">{t("谁在什么时候对面板做了什么，最近 200 条", "Who did what in the panel; latest 200")}</span>
              <span className="flex-1" />
              <BtSearch value={search} onChange={setSearch} placeholder={t("搜索用户、操作或对象", "Search")} />
              <BtBtn onClick={loadActivity}>{t("刷新", "Refresh")}</BtBtn>
            </BtToolbar>
            <BtTable
              rows={(activity || []).filter((a) => !q || `${a.user_email} ${a.action} ${a.target_name || ""} ${a.ip_address || ""}`.toLowerCase().includes(q))}
              columns={activityColumns} rowKey={(a) => a.id} loading={activity === null} empty={t("没有操作记录", "No activity")} pageSizes={[20, 50, 100]}
            />
          </>
        )}

        {tab === "system" && (
          <>
            <BtToolbar>
              <select className="bt-select" value={level} onChange={(e) => setLevel(e.target.value)} aria-label={t("级别", "Level")}>
                <option value="">{t("全部级别", "All levels")}</option>
                <option value="error">{t("错误", "Errors")}</option>
                <option value="warning">{t("警告", "Warnings")}</option>
                <option value="info">{t("信息", "Info")}</option>
              </select>
              <select className="bt-select" value={since} onChange={(e) => setSince(e.target.value)} aria-label={t("时间范围", "Range")}>
                <option value="1h">{t("最近 1 小时", "Last hour")}</option>
                <option value="24h">{t("最近 24 小时", "Last 24 hours")}</option>
                <option value="7d">{t("最近 7 天", "Last 7 days")}</option>
                <option value="30d">{t("最近 30 天", "Last 30 days")}</option>
              </select>
              {counts && <span className="text-dark-300">{t(`24 小时内：错误 ${counts.error}，警告 ${counts.warning}`, `24h: ${counts.error} errors, ${counts.warning} warnings`)}</span>}
              <span className="flex-1" />
              <BtSearch value={search} onChange={setSearch} placeholder={t("搜索内容或来源", "Search")} />
              <BtBtn onClick={loadSys}>{t("刷新", "Refresh")}</BtBtn>
            </BtToolbar>
            <BtTable
              rows={(sys || []).filter((r) => !q || `${r.source} ${r.message} ${r.details || ""}`.toLowerCase().includes(q))}
              columns={sysColumns} rowKey={(r) => r.id} loading={sys === null} empty={t("这个范围内没有记录", "Nothing in this range")} pageSizes={[20, 50, 100]}
            />
          </>
        )}

        {tab === "files" && (
          <>
            <BtToolbar>
              <select className="bt-select" value={kind} onChange={(e) => setKind(e.target.value)} aria-label={t("日志类型", "Log")}>
                <optgroup label={t("系统", "System")}>
                  <option value="nginx_error">{t("Nginx 错误日志", "Nginx error")}</option>
                  <option value="nginx_access">{t("Nginx 访问日志", "Nginx access")}</option>
                  <option value="syslog">{t("系统日志", "Syslog")}</option>
                  <option value="auth">{t("登录认证日志", "Auth log")}</option>
                  <option value="php_fpm">PHP-FPM</option>
                </optgroup>
                <optgroup label={t("服务", "Services")}>
                  {SERVICES.map((s) => <option key={s} value={`svc:${s}`}>{s}</option>)}
                </optgroup>
              </select>
              <select className="bt-select" value={lineCount} onChange={(e) => setLineCount(e.target.value)} aria-label={t("行数", "Lines")}>
                {["100", "200", "500", "1000"].map((n) => <option key={n} value={n}>{t(`最近 ${n} 行`, `Last ${n} lines`)}</option>)}
              </select>
              <span className="flex-1" />
              <BtSearch value={search} onChange={setSearch} placeholder={t("只看包含这些字的行", "Filter lines")} />
              <BtBtn onClick={loadFile}>{t("刷新", "Refresh")}</BtBtn>
            </BtToolbar>
            <pre className="bt-pre" style={{ height: "calc(100vh - 330px)", minHeight: 320 }}>{shownLines === null ? t("加载中…", "Loading…") : shownLines || t("（没有内容）", "(empty)")}</pre>
            <ul className="bt-tips mt-3"><li>{t("单个网站的访问和错误日志在「网站 → 设置 → 网站日志」。", "A site's own logs are under Websites → Settings → Logs.")}</li></ul>
          </>
        )}

        {tab === "clean" && (
          <>
            <BtToolbar>
              <span className="text-dark-300">{sizes ? t(`日志共占用 ${sizes.total_mb.toFixed(1)} MB；自动轮转（logrotate）${sizes.logrotate ? "已启用" : "未启用"}`, `Logs use ${sizes.total_mb.toFixed(1)} MB; logrotate ${sizes.logrotate ? "on" : "off"}`) : ""}</span>
              <span className="flex-1" />
              <BtBtn onClick={() => { setSizes(null); void loadSizes(); }}>{t("刷新", "Refresh")}</BtBtn>
            </BtToolbar>
            <BtTable rows={sizes?.files || []} columns={fileColumns} rowKey={(f) => f.path} loading={sizes === null} empty={t("没有可清理的日志", "Nothing to clean")} />
          </>
        )}
      </BtCard>

      {clearing && (
        <BtConfirm title={t("清空日志", "Clear log")} danger busy={busy} okText={t("清空", "Clear")} onCancel={() => setClearing(null)}
          onOk={async () => {
            const f = clearing;
            setBusy(true);
            setError("");
            try {
              await api.post("/logs/truncate", { path: f.path });
              setOk(t(`${f.label} 已清空`, `${f.label} cleared`));
              await loadSizes();
            } catch (err) {
              setError(errText(err));
            } finally {
              setBusy(false);
              setClearing(null);
            }
          }}>
          <p>{t("确定清空这个日志文件吗？里面的内容会全部丢失，不能恢复。", "Clear this log file? Its content is lost and cannot be recovered.")}</p>
          <p className="mt-2 font-mono text-dark-200">{clearing.path}</p>
        </BtConfirm>
      )}
    </BtPage>
  );
}
