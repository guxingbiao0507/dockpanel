// 宝塔式的「系统」页：软件更新（软件包列表、更新日志、重启服务器）、系统信息、GPU。
// 数据走原版的 /api/system/*、/api/health、/api/apps/gpu-info，都针对当前管理的节点。
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { Link, Navigate, useSearchParams } from "react-router-dom";
import { api } from "../../../api";
import { useAuth } from "../../../context/AuthContext";
import { useServer } from "../../../context/ServerContext";
import {
  BtBtn, BtCard, BtConfirm, BtDialog, BtGauge, BtNotice, BtPage, BtSearch, BtTable, BtTabs, BtToolbar,
  errText, localTime, useT, type BtColumn,
} from "../kit";

interface Pkg { name: string; current_version: string; new_version: string; repo: string; security: boolean }
interface ApplyResult { install_id?: string; success?: boolean; output?: string; reboot_required?: boolean }
interface Health { status: string; service: string; version: string; db?: string }
interface Info {
  hostname: string; os: string; kernel: string; uptime_secs: number; cpu_count: number; cpu_usage: number; cpu_model: string; cpu_temp?: number | null;
  mem_total_mb: number; mem_used_mb: number; mem_usage_pct: number; swap_total_mb?: number; swap_used_mb?: number;
  disk_total_gb: number; disk_used_gb: number; disk_usage_pct: number; load_avg_1: number; load_avg_5: number; load_avg_15: number; process_count: number;
}
interface Gpu {
  index: number; name: string; memory_total_mb: number; memory_used_mb: number; memory_free_mb: number; utilization_gpu_pct: number;
  temperature_c: number | null; power_draw_w: number | null; power_limit_w: number | null; fan_speed_pct: number | null; driver_version: string; performance_state: string;
}
interface GpuProc { pid: number; gpu_uuid: string; vram_used_mb: number; process_name: string; container_name: string | null }
interface GpuInfo { available: boolean; gpus: Gpu[]; nvidia_toolkit_installed: boolean; processes: GpuProc[] }
interface GpuPoint { gpu_index: number; utilization: number; vram_pct: number; temperature: number | null; power: number | null; time: string }
type Metric = "utilization" | "vram_pct" | "temperature" | "power";

const pkgKey = (p: Pkg) => p.name;
const procKey = (p: GpuProc) => `${p.gpu_uuid}:${p.pid}`;
const MAX_RECONNECTS = 10;

/** 更新日志逐行上色。连接断开用橙色而不是红色：断的是日志，更新本身还在跑。 */
function lineColor(line: string): string | undefined {
  if (line.startsWith("[!]")) return "#f2c46d";
  if (line.startsWith("[x]")) return "#f07178";
  if (line.startsWith("[ok]")) return "#7fd88f";
  if (/^\$ /.test(line)) return "#8a93a3";
  if (/WARNING|W:/.test(line)) return "#f2c46d";
  if (/ERROR|E:/.test(line)) return "#f07178";
  if (/(Unpacking|Setting up|Processing triggers) |Restarting services/.test(line)) return "#7fd88f";
  if (/^(Get:\d+|Fetched )/.test(line)) return "#7cc4ff";
  return undefined;
}

/** 曲线上的时刻后端只给「时:分」，而且是 UTC，换成浏览器时区 */
function localClock(hm: string): string {
  const [h, m] = hm.split(":").map(Number);
  if (!Number.isFinite(h) || !Number.isFinite(m)) return hm;
  const d = new Date();
  d.setUTCHours(h, m, 0, 0);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

/* ── 软件更新 ─────────────────────────────────────── */

interface Log { lines: string[]; state: "running" | "ok" | "bad" | "lost" }

function Updates({ node, nodeName, onReboot }: { node: string | null; nodeName: string; onReboot: () => void }) {
  const t = useT();
  const [rows, setRows] = useState<Pkg[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  const [checkedAt, setCheckedAt] = useState("");
  const [reboot, setReboot] = useState(false);
  const [search, setSearch] = useState("");
  const [error, setError] = useState("");
  const [note, setNote] = useState<{ kind: "ok" | "info"; text: string } | null>(null);
  const [asking, setAsking] = useState<{ names: string[]; all: boolean } | null>(null);
  const [log, setLog] = useState<Log | null>(null);
  const [showLog, setShowLog] = useState(false);
  const stream = useRef<EventSource | null>(null);
  const seq = useRef(0);
  const term = useRef<HTMLPreElement>(null);

  const load = useCallback(async () => {
    const mine = ++seq.current;
    setLoading(true);
    // 要不要重启单独查：列表要先刷新软件源，可能等一两分钟
    api.get<{ reboot_required: boolean }>("/system/updates/count").then((c) => { if (mine === seq.current) setReboot(!!c.reboot_required); }).catch(() => {});
    try {
      const d = await api.get<Pkg[]>("/system/updates");
      if (mine !== seq.current) return;
      setRows(Array.isArray(d) ? d : []);
      setFailed(false);
      setError("");
      setCheckedAt(new Date().toISOString());
    } catch (err) {
      if (mine !== seq.current) return;
      setRows((old) => old || []);
      setFailed(true);
      setError(errText(err));
    } finally {
      if (mine === seq.current) setLoading(false);
    }
  }, []);
  // 换了节点要重新查，旧节点的结果不能留在屏幕上
  useEffect(() => {
    setRows(null);
    setReboot(false);
    void load();
    return () => { seq.current++; };
  }, [node, load]);
  useEffect(() => () => stream.current?.close(), []);
  useEffect(() => { if (term.current) term.current.scrollTop = term.current.scrollHeight; }, [log, showLog]);

  const running = log?.state === "running";
  const push = (...lines: string[]) => setLog((old) => (old ? { ...old, lines: [...old.lines, ...lines] } : old));
  const finish = (state: Log["state"], ...lines: string[]) => setLog((old) => ({ lines: [...(old?.lines || []), "", ...lines], state }));

  const apply = async (names: string[]) => {
    setAsking(null);
    setError("");
    setNote(null);
    const head = [names.length ? t(`$ 更新 ${names.join(" ")}`, `$ update ${names.join(" ")}`) : t("$ 更新全部软件包", "$ update all packages"), ""];
    setLog({ lines: head, state: "running" });
    setShowLog(true);
    const done = (good: boolean) => {
      finish(good ? "ok" : "bad", good ? t("[ok] 更新完成", "[ok] Update complete") : t("[x] 更新过程中有错误，请看上面的输出", "[x] Finished with errors; see the output above"));
      if (good) setNote({ kind: "ok", text: names.length ? t(`${names.length} 个软件包已更新`, `${names.length} package(s) updated`) : t("全部软件包已更新", "All packages updated") });
      else setError(t("更新过程中有错误，请查看更新日志", "The update finished with errors; see the log"));
      void load();
    };
    try {
      const r = await api.post<ApplyResult>("/system/updates/apply", names.length ? { packages: names } : {});
      if (!r.install_id) {
        if (r.output) push(...r.output.split("\n"));
        setReboot(!!r.reboot_required);
        done(!!r.success);
        return;
      }
      // 断线时 EventSource 会自己重连，后端重连后从头重放整份日志，所以下一条消息到来时先清空再接着写。
      stream.current?.close();
      const es = new EventSource(`/api/services/install/${r.install_id}/log`);
      stream.current = es;
      let reconnects = 0;
      let replaying = false;
      es.onopen = () => { reconnects = 0; };
      es.onmessage = (event) => {
        let step: { step: string; label: string; status: string; message?: string | null };
        try { step = JSON.parse(event.data); } catch { return; }
        if (replaying) {
          replaying = false;
          setLog({ lines: head, state: "running" });
        }
        if (step.step === "line") push(step.label);
        if (step.step === "update" && step.status === "error" && step.message) push(`[x] ${step.message}`);
        if (step.step === "complete") {
          es.close();
          done(step.status === "done");
        }
      };
      es.onerror = () => {
        // CLOSED 表示浏览器不会再重连（日志已被清理），CONNECTING 表示正在重连
        if (es.readyState === EventSource.CLOSED || reconnects >= MAX_RECONNECTS) {
          es.close();
          const text = t("和更新日志的连接断了。更新本身不受影响，仍在服务器上进行，过几分钟点「检查更新」看结果。", "Lost the connection to the log. The update keeps running on the server; check for updates again in a few minutes.");
          finish("lost", `[!] ${text}`);
          setNote({ kind: "info", text });
          return;
        }
        reconnects += 1;
        replaying = true;
        push(t(`[!] 连接中断，正在重连（${reconnects}/${MAX_RECONNECTS}）…`, `[!] Connection interrupted, reconnecting (${reconnects}/${MAX_RECONNECTS})…`));
      };
    } catch (err) {
      setError(errText(err));
      finish("bad", `[x] ${errText(err)}`);
    }
  };

  const all = rows || [];
  const security = all.filter((p) => p.security).length;
  const q = search.trim().toLowerCase();
  const list = q ? all.filter((p) => p.name.toLowerCase().includes(q)) : all;
  const columns: BtColumn<Pkg>[] = [
    { key: "name", title: t("软件包", "Package"), sort: (p) => p.name, render: (p) => <span className="font-mono">{p.name}</span> },
    { key: "type", title: t("类型", "Type"), sort: (p) => (p.security ? 0 : 1), render: (p) => (p.security ? <span className="text-danger-500">{t("安全更新", "Security")}</span> : t("普通更新", "Regular")) },
    { key: "now", title: t("当前版本", "Installed"), render: (p) => <span className="font-mono">{p.current_version || "-"}</span> },
    { key: "new", title: t("新版本", "New"), render: (p) => <span className="font-mono text-rust-400">{p.new_version}</span> },
    { key: "repo", title: t("来源", "Repository"), sort: (p) => p.repo, render: (p) => p.repo },
  ];
  return (
    <BtCard>
      {error && <div className="mb-3"><BtNotice kind="error" onClose={() => setError("")}>{error}</BtNotice></div>}
      {note && <div className="mb-3"><BtNotice kind={note.kind} onClose={() => setNote(null)}>{note.text}</BtNotice></div>}
      {reboot && (
        <div className="mb-3"><BtNotice kind="info">
          <span className="font-medium">{t("需要重启服务器。", "Reboot required. ")}</span>
          {t("最近的更新（例如新内核）要重启后才生效。", "Recent updates, such as a new kernel, take effect after a reboot.")}
          <button type="button" className="bt-link ml-2" onClick={onReboot} disabled={running}>{t("现在重启", "Reboot now")}</button>
        </BtNotice></div>
      )}
      <dl className="bt-kv mb-4">
        <div><dt>{t("可更新", "Available")}</dt><dd>{rows && !failed ? all.length : "-"}</dd></div>
        <div><dt>{t("安全更新", "Security")}</dt><dd className={security ? "text-danger-500" : undefined}>{rows && !failed ? security : "-"}</dd></div>
        <div><dt>{t("上次检查", "Last checked")}</dt><dd>{loading ? t("检查中…", "Checking…") : checkedAt ? localTime(checkedAt) : "-"}</dd></div>
        <div><dt>{t("节点", "Node")}</dt><dd>{nodeName}</dd></div>
      </dl>
      <BtToolbar>
        <BtBtn kind="primary" disabled={running || loading || !all.length} onClick={() => setAsking({ names: [], all: true })}>{running ? t("更新中…", "Updating…") : t("全部更新", "Update all")}</BtBtn>
        <BtBtn disabled={loading || running} onClick={() => { void load(); }}>{loading ? t("检查中…", "Checking…") : t("检查更新", "Check")}</BtBtn>
        {log && <BtBtn onClick={() => setShowLog(true)}>{t("更新日志", "Update log")}</BtBtn>}
        <span className="flex-1" />
        <BtSearch value={search} onChange={setSearch} placeholder={t("请输入软件包名称", "Search packages")} />
      </BtToolbar>
      <BtTable rows={list} columns={columns} rowKey={pkgKey} loading={rows === null || (loading && !all.length)}
        empty={failed ? t("加载失败，请重新检查", "Could not load; check again") : q ? t("没有匹配的软件包", "No matches") : t("没有可用的更新", "No updates available")}
        batch={[{ key: "update", label: t("更新选中的软件包", "Update selected"), run: (picked) => { if (!running) setAsking({ names: picked.map((p) => p.name), all: false }); } }]} />
      <ul className="bt-tips mt-3">
        <li>{t("检查时会先刷新软件源，可能要等一两分钟。软件源连不上时列表也会是空的，拿不准就到服务器上手动查一次。", "Checking refreshes the package lists first and can take a minute or two. If the repositories are unreachable the list is also empty.")}</li>
        <li>{t("更新在服务器上进行，关掉日志窗口不会停；离开这个页面后看不到剩下的日志，但更新照样会做完。", "Updates run on the server: closing the log does not stop them. Leaving this page only loses the rest of the log.")}</li>
        <li>{t("RHEL 系的系统不区分安全更新，都显示为普通更新。", "RHEL-like systems do not separate security updates here.")}</li>
      </ul>

      {asking && (
        <BtConfirm title={t("更新软件包", "Update packages")} okText={t("开始更新", "Update")} onCancel={() => setAsking(null)} onOk={() => { void apply(asking.names); }}>
          <p>{asking.all ? t(`确定更新「${nodeName}」上的全部 ${all.length} 个软件包吗？`, `Update all ${all.length} packages on ${nodeName}?`) : t(`确定更新「${nodeName}」上选中的 ${asking.names.length} 个软件包吗？`, `Update the ${asking.names.length} selected packages on ${nodeName}?`)}</p>
          {!asking.all && <p className="mt-2 font-mono text-xs break-all max-h-32 overflow-y-auto">{asking.names.join(" ")}</p>}
          <p className="mt-2">{t("更新过程中相关服务（网站服务、Docker 等）可能会自动重启，网站会短暂中断。面板不能把软件包退回旧版本，重要的服务器请先做备份或快照。", "Related services such as the web server or Docker may restart, briefly interrupting sites. The panel cannot downgrade packages; back up important servers first.")}</p>
        </BtConfirm>
      )}
      {showLog && log && (
        <BtDialog title={`${t("更新日志", "Update log")} · ${{ running: t("更新中", "running"), ok: t("已完成", "done"), bad: t("有错误", "failed"), lost: t("连接已断开", "disconnected") }[log.state]}`} width={860} onClose={() => setShowLog(false)}
          footer={<>{!running && <BtBtn onClick={() => { setShowLog(false); setLog(null); }}>{t("清除日志", "Clear")}</BtBtn>}<BtBtn kind="primary" onClick={() => setShowLog(false)}>{t("关闭", "Close")}</BtBtn></>}>
          <pre ref={term} className="bt-pre" style={{ height: "min(420px, 60vh)" }}>{log.lines.map((l, i) => <div key={i} style={{ color: lineColor(l) }}>{l || " "}</div>)}</pre>
        </BtDialog>
      )}
    </BtCard>
  );
}

/* ── 系统信息 ─────────────────────────────────────── */

function SystemInfo({ node, isLocal }: { node: string | null; isLocal: boolean }) {
  const t = useT();
  const [health, setHealth] = useState<Health | null>(null);
  const [info, setInfo] = useState<Info | null>(null);
  const [errors, setErrors] = useState<string[]>([]);
  const [loading, setLoading] = useState(true);
  const [nonce, setNonce] = useState(0);
  useEffect(() => { setInfo(null); }, [node]);
  useEffect(() => {
    let gone = false;
    setLoading(true);
    void Promise.allSettled([api.get<Health>("/health"), api.get<Info>("/system/info")]).then(([h, s]) => {
      if (gone) return;
      if (h.status === "fulfilled") setHealth(h.value);
      if (s.status === "fulfilled") setInfo(s.value);
      setErrors([
        ...(h.status === "rejected" ? [t(`面板状态获取失败：${errText(h.reason)}`, `Panel health: ${errText(h.reason)}`)] : []),
        ...(s.status === "rejected" ? [t(`系统信息获取失败：${errText(s.reason)}`, `System info: ${errText(s.reason)}`)] : []),
      ]);
      setLoading(false);
    });
    return () => { gone = true; };
    // t 每次渲染都是新函数，不能放进依赖
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [node, nonce]);

  const up = (n: number) => t(`${Math.floor(n / 86400)} 天 ${Math.floor((n % 86400) / 3600)} 小时 ${Math.floor((n % 3600) / 60)} 分`, `${Math.floor(n / 86400)}d ${Math.floor((n % 86400) / 3600)}h ${Math.floor((n % 3600) / 60)}m`);
  const gb = (mb: number) => `${(mb / 1024).toFixed(1)} GB`;
  const kv = (label: string, value: ReactNode, cls?: string) => <div><dt>{label}</dt><dd className={`break-words ${cls || ""}`}>{value}</dd></div>;
  return (
    <>
      {info && (
        <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
          <BtGauge pct={info.cpu_usage} label={t("CPU 使用率", "CPU")} detail={t(`${info.cpu_count} 核`, `${info.cpu_count} cores`)} />
          <BtGauge pct={info.mem_usage_pct} label={t("内存使用率", "Memory")} detail={`${gb(info.mem_used_mb)} / ${gb(info.mem_total_mb)}`} />
          <BtGauge pct={info.disk_usage_pct} label={t("磁盘使用率（/）", "Disk (/)")} detail={`${info.disk_used_gb.toFixed(1)} / ${info.disk_total_gb.toFixed(1)} GB`} />
        </div>
      )}
      <BtCard>
        {errors.map((e) => <div key={e} className="mb-3"><BtNotice kind="error">{e}</BtNotice></div>)}
        <BtToolbar><h3 className="bt-section-title">{t("服务器", "Server")}</h3><span className="flex-1" /><BtBtn disabled={loading} onClick={() => setNonce(nonce + 1)}>{t("刷新", "Refresh")}</BtBtn></BtToolbar>
        {info ? (
          <dl className="bt-kv mb-5">
            {kv(t("主机名", "Hostname"), info.hostname || "-")}
            {kv(t("操作系统", "System"), info.os || "-")}
            {kv(t("内核", "Kernel"), info.kernel || "-")}
            {kv(t("已运行", "Uptime"), up(info.uptime_secs))}
            {kv(t("CPU 型号", "CPU model"), info.cpu_model || "-")}
            {kv(t("负载（1 / 5 / 15 分钟）", "Load (1/5/15m)"), `${info.load_avg_1.toFixed(2)} / ${info.load_avg_5.toFixed(2)} / ${info.load_avg_15.toFixed(2)}`)}
            {kv(t("交换分区", "Swap"), info.swap_total_mb ? `${gb(info.swap_used_mb || 0)} / ${gb(info.swap_total_mb)}` : t("没有", "None"))}
            {kv(t("进程数", "Processes"), info.process_count)}
            {info.cpu_temp != null && kv(t("CPU 温度", "CPU temperature"), `${info.cpu_temp.toFixed(0)}°C`)}
          </dl>
        ) : <div className="bt-empty">{loading ? t("加载中…", "Loading…") : t("没有拿到系统信息", "System info unavailable")}</div>}
        <h3 className="bt-section-title mb-3">{t("面板", "Panel")}</h3>
        {health ? (
          <dl className="bt-kv">
            {kv(t("面板服务", "Panel API"), health.status === "ok" ? t("正常", "Healthy") : t("异常", "Degraded"), health.status === "ok" ? "text-rust-400" : "text-danger-500")}
            {kv(t("面板数据库", "Panel database"), health.db === "unreachable" ? t("连不上", "Unreachable") : t("正常", "Connected"), health.db === "unreachable" ? "text-danger-500" : "text-rust-400")}
            {kv(t("面板版本", "Version"), <Link className="bt-link" to="/telemetry" title={t("面板更新", "Panel updates")}>v{health.version}</Link>)}
          </dl>
        ) : <div className="bt-empty">{loading ? t("加载中…", "Loading…") : t("没有拿到面板状态", "Panel health unavailable")}</div>}
        {!isLocal && <ul className="bt-tips mt-3"><li>{t("上半部分是当前管理的节点，下半部分是面板所在的服务器。", "The upper part is the active node; the lower part is the panel's own server.")}</li></ul>}
      </BtCard>
    </>
  );
}

/* ── GPU ──────────────────────────────────────────── */

function GpuChart({ gpu, points }: { gpu: Gpu; points: GpuPoint[] }) {
  const t = useT();
  const [metric, setMetric] = useState<Metric>("utilization");
  const [hover, setHover] = useState<number | null>(null);
  // 没有读数的时刻跳过，不当成 0
  const data = points.filter((p) => p.gpu_index === gpu.index && p[metric] !== null).map((p) => ({ time: localClock(p.time), v: p[metric] as number }));
  const names: Record<Metric, string> = { utilization: t("使用率", "Utilization"), vram_pct: t("显存", "VRAM"), temperature: t("温度", "Temperature"), power: t("功耗", "Power") };
  const unit = metric === "temperature" ? "°C" : metric === "power" ? "W" : "%";
  const peak = data.length ? Math.max(...data.map((d) => d.v)) : 0;
  const top = metric === "power" ? Math.max(1, Math.ceil(peak * 1.1)) : Math.max(100, Math.ceil(peak));
  const W = 900, H = 180, L = 40, R = 8, T = 10, B = 24;
  const n = data.length;
  const x = (i: number) => L + (n > 1 ? (i / (n - 1)) * (W - L - R) : 0);
  const y = (v: number) => T + (1 - Math.max(0, v) / top) * (H - T - B);
  const line = data.map((d, i) => `${i ? "L" : "M"}${x(i).toFixed(1)},${y(d.v).toFixed(1)}`).join(" ");
  const avg = n ? data.reduce((a, d) => a + d.v, 0) / n : 0;
  const at = hover !== null ? data[hover] : undefined;
  return (
    <div className="bt-chart mt-4">
      <div className="flex flex-wrap items-center justify-between gap-3 mb-1">
        <span className="flex gap-3">{(Object.keys(names) as Metric[]).map((m) => <button key={m} type="button" className={m === metric ? "text-rust-400 font-semibold" : "text-dark-300"} aria-pressed={m === metric} onClick={() => { setMetric(m); setHover(null); }}>{names[m]}</button>)}</span>
        <span className="text-xs text-dark-300">{at ? `${at.time}　${at.v.toFixed(1)}${unit}` : n ? t(`最近 24 小时　平均 ${avg.toFixed(1)}${unit}　最高 ${peak.toFixed(1)}${unit}`, `24h  avg ${avg.toFixed(1)}${unit}  max ${peak.toFixed(1)}${unit}`) : ""}</span>
      </div>
      {n < 2 ? <div className="bt-empty">{t("还没有足够的历史数据", "Not enough history yet")}</div> : (
        <svg viewBox={`0 0 ${W} ${H}`} className="w-full" role="img" aria-label={`GPU ${gpu.index} ${names[metric]}`} onMouseLeave={() => setHover(null)}
          onMouseMove={(e) => {
            const box = e.currentTarget.getBoundingClientRect();
            const px = ((e.clientX - box.left) / box.width) * W;
            setHover(Math.max(0, Math.min(n - 1, Math.round(((px - L) / (W - L - R)) * (n - 1)))));
          }}>
          {[0, 0.5, 1].map((f) => (
            <g key={f}>
              <line x1={L} x2={W - R} y1={y(top * f)} y2={y(top * f)} stroke="#eceef1" />
              <text x={L - 6} y={y(top * f) + 4} textAnchor="end" fontSize="11" fill="#8a919e">{Math.round(top * f)}</text>
            </g>
          ))}
          <path d={`${line} L${x(n - 1).toFixed(1)},${y(0)} L${L},${y(0)} Z`} fill="#17863a" opacity="0.12" />
          <path d={line} fill="none" stroke="#17863a" strokeWidth="1.8" strokeLinejoin="round" />
          {[0, n - 1].map((i, k) => <text key={k} x={x(i)} y={H - 6} textAnchor={k ? "end" : "start"} fontSize="11" fill="#8a919e">{data[i].time}</text>)}
          {hover !== null && at && <circle cx={x(hover)} cy={y(at.v)} r="3.5" fill="#ffffff" stroke="#17863a" strokeWidth="2" />}
        </svg>
      )}
    </div>
  );
}

function GpuPanel({ node, many }: { node: string | null; many: boolean }) {
  const t = useT();
  const [info, setInfo] = useState<GpuInfo | null>(null);
  const [points, setPoints] = useState<GpuPoint[]>([]);
  const [error, setError] = useState("");
  const [historyError, setHistoryError] = useState("");
  const [loading, setLoading] = useState(true);
  const [nonce, setNonce] = useState(0);
  useEffect(() => { setInfo(null); }, [node]);
  useEffect(() => {
    let gone = false;
    setLoading(true);
    api.get<GpuInfo>("/apps/gpu-info").then((d) => { if (!gone) { setInfo(d); setError(""); } }).catch((e) => { if (!gone) setError(errText(e)); }).finally(() => { if (!gone) setLoading(false); });
    api.get<{ points: GpuPoint[] }>("/dashboard/gpu-metrics-history").then((d) => { if (!gone) { setPoints(d.points || []); setHistoryError(""); } }).catch((e) => { if (!gone) setHistoryError(errText(e)); });
    return () => { gone = true; };
  }, [node, nonce]);
  const gpus = (info?.available && info.gpus) || [];
  const warm = (v: number, a: number, b: number) => (v > b ? "text-danger-500" : v > a ? "text-warn-500" : "text-rust-400");
  const columns: BtColumn<GpuProc>[] = [
    { key: "pid", title: "PID", sort: (p) => p.pid, render: (p) => <span className="font-mono">{p.pid}</span> },
    { key: "name", title: t("进程", "Process"), sort: (p) => p.process_name, render: (p) => <span title={p.process_name}>{p.process_name.split("/").pop()}</span> },
    { key: "box", title: t("容器", "Container"), render: (p) => p.container_name || <span className="text-dark-300">{t("主机进程", "Host")}</span> },
    { key: "mem", title: t("占用显存", "VRAM"), sort: (p) => p.vram_used_mb, render: (p) => `${p.vram_used_mb.toLocaleString()} MB` },
  ];
  return (
    <>
      <BtCard>
        {error && <div className="mb-3"><BtNotice kind="error">{t(`GPU 信息获取失败：${error}`, `GPU info: ${error}`)}</BtNotice></div>}
        <BtToolbar>
          <span>{gpus.length ? t(`共 ${gpus.length} 块显卡${info?.nvidia_toolkit_installed ? "，已安装容器工具包，容器里可以使用显卡" : "，没有安装容器工具包，容器里用不了显卡"}`, `${gpus.length} GPU(s), container toolkit ${info?.nvidia_toolkit_installed ? "installed" : "not installed"}`) : ""}</span>
          <span className="flex-1" />
          <BtBtn disabled={loading} onClick={() => setNonce(nonce + 1)}>{t("刷新", "Refresh")}</BtBtn>
        </BtToolbar>
        {!gpus.length && <div className="bt-empty">{!info ? (error ? t("加载失败，请刷新重试", "Could not load") : t("加载中…", "Loading…")) : t("没有检测到 NVIDIA 显卡，或者没有装显卡驱动（nvidia-smi 用不了）", "No NVIDIA GPU found, or nvidia-smi is not available")}</div>}
        {historyError && gpus.length > 0 && <BtNotice kind="error">{t(`历史曲线加载失败：${historyError}`, `History: ${historyError}`)}</BtNotice>}
        {gpus.map((g) => {
          const pct = g.memory_total_mb ? (g.memory_used_mb / g.memory_total_mb) * 100 : 0;
          return (
            <div key={g.index} className="bt-section pb-4 mt-4">
              <h3 className="bt-section-title mb-3">GPU {g.index}：{g.name} <span className="ml-2 text-xs font-normal text-dark-300">{t(`驱动 ${g.driver_version || "-"}`, `driver ${g.driver_version || "-"}`)} · {g.performance_state}</span></h3>
              <dl className="bt-kv">
                <div><dt>{t("使用率", "Utilization")}</dt><dd className={warm(g.utilization_gpu_pct, 70, 90)}>{g.utilization_gpu_pct}%</dd></div>
                <div><dt>{t(`显存（空闲 ${g.memory_free_mb.toLocaleString()} MB）`, `VRAM (${g.memory_free_mb.toLocaleString()} MB free)`)}</dt><dd className={warm(pct, 70, 90)}>{g.memory_used_mb.toLocaleString()} / {g.memory_total_mb.toLocaleString()} MB</dd></div>
                <div><dt>{t("温度", "Temperature")}</dt><dd className={g.temperature_c === null ? undefined : warm(g.temperature_c, 70, 85)}>{g.temperature_c === null ? "-" : `${g.temperature_c}°C`}</dd></div>
                <div><dt>{t("功耗", "Power")}</dt><dd>{g.power_draw_w === null ? "-" : `${g.power_draw_w.toFixed(0)} W`}{g.power_limit_w !== null && ` / ${g.power_limit_w.toFixed(0)} W`}</dd></div>
                {g.fan_speed_pct !== null && <div><dt>{t("风扇", "Fan")}</dt><dd>{g.fan_speed_pct}%</dd></div>}
              </dl>
              <GpuChart gpu={g} points={points} />
            </div>
          );
        })}
        {many && gpus.length > 0 && <ul className="bt-tips mt-3"><li>{t("历史曲线按显卡编号统计所有节点的平均值；多个节点都有显卡时，曲线不只是当前节点的。", "History is averaged per GPU number across all nodes, so with GPUs on several nodes it is not just this one.")}</li></ul>}
      </BtCard>
      {gpus.length > 0 && (
        <BtCard>
          <h3 className="bt-section-title mb-3">{t("使用显卡的进程", "GPU processes")}</h3>
          <BtTable rows={info?.processes || []} columns={columns} rowKey={procKey} empty={t("没有进程在使用显卡", "No processes")} />
        </BtCard>
      )}
    </>
  );
}

/* ── 页面 ─────────────────────────────────────────── */

const TABS = ["updates", "health", "gpu"];

export default function BtSystem() {
  const t = useT();
  const { user } = useAuth();
  const { servers, activeServer } = useServer();
  const [params, setParams] = useSearchParams();
  const raw = params.get("tab") || "";
  const tab = TABS.includes(raw) ? raw : "updates";
  const [reboot, setReboot] = useState(false);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);

  if (!user) return null;
  if (user.role !== "admin") return <Navigate to="/" replace />;
  const node = activeServer?.id || null;
  const local = activeServer?.is_local ?? true;
  const nodeName = activeServer?.name || t("本机", "Local");

  const doReboot = async () => {
    setBusy(true);
    setMsg(null);
    try {
      const r = await api.post<{ success: boolean; message: string }>("/system/reboot");
      setMsg(r.success ? { ok: true, text: t(`${nodeName} 将在 1 分钟后重启`, `${nodeName} reboots in 1 minute`) } : { ok: false, text: t(`重启失败：${r.message}`, r.message) });
    } catch (err) {
      setMsg({ ok: false, text: errText(err) });
    } finally {
      setBusy(false);
      setReboot(false);
    }
  };
  return (
    <BtPage>
      <BtTabs active={tab} onChange={(k) => setParams(k === "updates" ? {} : { tab: k }, { replace: true })}
        tabs={[{ key: "updates", label: t("软件更新", "Updates") }, { key: "health", label: t("系统信息", "System info") }, { key: "gpu", label: "GPU" }]}
        right={<><button type="button" className="bt-link bt-link-danger" onClick={() => setReboot(true)}>{t("重启服务器", "Reboot server")}</button><Link className="bt-link" to="/system?view=orig">{t("原版页面", "Original page")}</Link></>} />
      {msg && <BtNotice kind={msg.ok ? "ok" : "error"} onClose={() => setMsg(null)}>{msg.text}</BtNotice>}
      {/* 只藏起来不卸载：更新日志的连接要在切换页签时保持 */}
      <div hidden={tab !== "updates"}><Updates node={node} nodeName={nodeName} onReboot={() => setReboot(true)} /></div>
      {tab === "health" && <SystemInfo node={node} isLocal={local} />}
      {tab === "gpu" && <GpuPanel node={node} many={servers.length > 1} />}
      {reboot && (
        <BtConfirm title={t("重启服务器", "Reboot server")} danger busy={busy} okText={t("重启", "Reboot")} onCancel={() => setReboot(false)} onOk={() => { void doReboot(); }}>
          <p>{t(`确定重启「${nodeName}」吗？确认后 1 分钟开始重启，期间这台服务器上的网站、数据库和应用全部中断，一般几分钟后恢复。`, `Reboot ${nodeName}? It starts 1 minute after you confirm; all its sites, databases and apps are down until it is back.`)}</p>
          {local && <p className="mt-2">{t("面板就在这台服务器上，重启期间面板也打不开。", "The panel runs on this server and is unavailable meanwhile.")}</p>}
          <p className="mt-2">{t("确认后面板里不能撤销；1 分钟之内可以在服务器上执行 shutdown -c 取消。正在进行的更新、备份会被打断，请等它们做完再重启。", "The panel cannot undo this; within that minute you can run shutdown -c on the server. Running updates and backups are interrupted.")}</p>
        </BtConfirm>
      )}
    </BtPage>
  );
}
