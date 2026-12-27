// 宝塔式的首页：顶上一条系统信息，四个圆环仪表（负载、CPU、内存、磁盘），下面是概览和常用入口。
// 图表、时间线、诊断等仍在原版仪表盘里（「完整仪表盘」）。
import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { api } from "../../../api";
import { listAll } from "../../requests";
import { useAuth } from "../../../context/AuthContext";
import { BtCard, BtGauge, BtNotice, BtPage, errText, useT } from "../kit";
import { btFeatured } from "../menu";

interface SystemInfo {
  hostname: string;
  os: string;
  kernel: string;
  cpu_count: number;
  cpu_model: string;
  cpu_usage: number;
  load_avg_1: number;
  load_avg_5: number;
  load_avg_15: number;
  mem_total_mb: number;
  mem_used_mb: number;
  mem_usage_pct: number;
  disk_total_gb: number;
  disk_used_gb: number;
  disk_usage_pct: number;
  uptime_secs: number;
  process_count: number;
}

const gb = (mb: number) => (mb >= 1024 ? `${(mb / 1024).toFixed(1)} GB` : `${Math.round(mb)} MB`);

export default function BtHome() {
  const t = useT();
  const { user } = useAuth();
  const isAdmin = user?.role === "admin";
  const [sys, setSys] = useState<SystemInfo | null>(null);
  const [error, setError] = useState("");
  const [counts, setCounts] = useState<{ sites?: number; dbs?: number; docker?: { total: number; running: number } }>({});

  useEffect(() => {
    if (!isAdmin) return;
    let alive = true;
    const tick = () => api.get<SystemInfo>("/system/info").then((d) => { if (alive) { setSys(d); setError(""); } }).catch((e) => { if (alive) setError(errText(e)); });
    tick();
    // 页面不在前台时不轮询
    const timer = window.setInterval(() => { if (!document.hidden) tick(); }, 5000);
    return () => {
      alive = false;
      window.clearInterval(timer);
    };
  }, [isAdmin]);

  useEffect(() => {
    listAll("/sites").then((l) => setCounts((c) => ({ ...c, sites: l.length }))).catch(() => {});
    listAll("/databases").then((l) => setCounts((c) => ({ ...c, dbs: l.length }))).catch(() => {});
    if (isAdmin) api.get<{ total: number; running: number }>("/dashboard/docker").then((d) => setCounts((c) => ({ ...c, docker: d }))).catch(() => {});
  }, [isAdmin]);

  const uptime = (s: number) => {
    const d = Math.floor(s / 86400);
    const h = Math.floor((s % 86400) / 3600);
    return d > 0 ? t(`${d} 天 ${h} 小时`, `${d}d ${h}h`) : t(`${h} 小时 ${Math.floor((s % 3600) / 60)} 分钟`, `${h}h ${Math.floor((s % 3600) / 60)}m`);
  };
  // 负载按核心数折算成百分比，和宝塔的口径一致
  const loadPct = sys ? Math.min(100, (sys.load_avg_1 / Math.max(1, sys.cpu_count)) * 100) : 0;
  const loadText = loadPct >= 90 ? t("运行堵塞", "Overloaded") : loadPct >= 70 ? t("运行缓慢", "Busy") : loadPct >= 30 ? t("运行正常", "Normal") : t("运行流畅", "Smooth");

  const stat = (to: string, label: string, value: string | number | undefined, sub?: string) => (
    <Link to={to} className="bt-stat">
      <div className="text-dark-300">{label}</div>
      <div className="bt-stat-num">{value === undefined ? "-" : value}</div>
      {sub && <div className="text-xs text-dark-400">{sub}</div>}
    </Link>
  );

  return (
    <BtPage>
      {isAdmin && (
        <div className="bt-card flex flex-wrap items-center gap-x-4 gap-y-2 px-5 py-3">
          <span className="font-medium text-dark-50">{sys?.hostname || "…"}</span>
          <span className="text-dark-300">{sys?.os || ""}</span>
          {sys && <span className="text-dark-400">{t(`已运行 ${uptime(sys.uptime_secs)}`, `Up ${uptime(sys.uptime_secs)}`)}</span>}
          <span className="flex-1" />
          <Link className="bt-chip" to="/system">{t("更新", "Updates")}</Link>
          <Link className="bt-chip" to="/security?tab=diagnostics">{t("修复", "Diagnose")}</Link>
          <Link className="bt-chip" to="/?view=orig" title={t("原版仪表盘：图表、时间线、重启服务", "The original dashboard: charts, timeline, service restarts")}>{t("完整仪表盘", "Full dashboard")}</Link>
        </div>
      )}
      {error && <BtNotice kind="error">{error}</BtNotice>}

      {isAdmin && (
        <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
          <BtGauge pct={loadPct} label={t("负载", "Load")} detail={sys ? `${loadText}（${sys.load_avg_1.toFixed(2)}）` : "…"} />
          <BtGauge pct={sys?.cpu_usage ?? 0} label="CPU" detail={sys ? t(`${sys.cpu_count} 核心`, `${sys.cpu_count} cores`) : "…"} />
          <BtGauge pct={sys?.mem_usage_pct ?? 0} label={t("内存", "Memory")} detail={sys ? `${gb(sys.mem_used_mb)} / ${gb(sys.mem_total_mb)}` : "…"} />
          <BtGauge pct={sys?.disk_usage_pct ?? 0} label={t("磁盘 /", "Disk /")} detail={sys ? `${sys.disk_used_gb.toFixed(1)} GB / ${sys.disk_total_gb.toFixed(1)} GB` : "…"} />
        </div>
      )}

      <BtCard>
        <div className="text-base font-semibold text-dark-50 mb-2">{t("概览", "Overview")}</div>
        <div className="grid grid-cols-2 md:grid-cols-4 gap-x-6">
          {stat("/sites", t("网站", "Websites"), counts.sites)}
          {stat("/databases", t("数据库", "Databases"), counts.dbs)}
          {isAdmin && stat("/apps", t("Docker 容器", "Containers"), counts.docker?.total, counts.docker ? t(`${counts.docker.running} 个运行中`, `${counts.docker.running} running`) : undefined)}
          {isAdmin && stat("/monitoring", t("进程", "Processes"), sys?.process_count)}
        </div>
      </BtCard>

      {isAdmin && (
        <BtCard>
          <div className="text-base font-semibold text-dark-50 mb-3">{t("特色功能", "Plus features")}</div>
          <div className="flex flex-wrap gap-2">
            {btFeatured.map((e) => <Link key={e.to} className="bt-btn bt-btn-default" to={e.to}>{t(e.zh, e.en)}</Link>)}
          </div>
        </BtCard>
      )}
    </BtPage>
  );
}
