// 宝塔式的站点「计划任务」页：任务表格、添加/编辑弹窗（执行周期用下拉选，生成 cron 表达式）、
// 执行结果弹窗。数据和操作走原版的 /api/sites/{id}/crons。
// 站点子页面共用的页签条 SiteTabs、执行周期选择 CyclePicker 也放在这里，备份、部署、WordPress 页引用。
import { useCallback, useEffect, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { api } from "../../../api";
import { useAuth } from "../../../context/AuthContext";
import {
  BtActions, BtBtn, BtCard, BtConfirm, BtDialog, BtNotice, BtPage, BtRow, BtSearch, BtState, BtTable, BtToolbar,
  errText, localTime, useT, type BtColumn, type BtTab,
} from "../kit";

type T = (zh: string, en: string) => string;

/* ── 站点子页面的页签条：左边站点域名，右边返回和原版链接 ─────────── */

export function SiteTabs({ id, page, domain, tabs, active, onChange }: { id: string; page: string; domain: string; tabs: BtTab[]; active: string; onChange?: (key: string) => void }) {
  const t = useT();
  return (
    <div className="bt-card bt-tabs" role="tablist">
      <span className="px-3 mr-2 text-[15px] font-semibold truncate max-w-72 border-r border-dark-600" title={domain}>{domain || t("站点", "Site")}</span>
      {tabs.map((tab) => (
        <button key={tab.key} type="button" role="tab" aria-selected={tab.key === active} className={`bt-tab${tab.key === active ? " active" : ""}`} onClick={() => onChange?.(tab.key)}>
          {tab.label}
          {tab.count !== undefined && <span className="bt-tab-count">{tab.count}</span>}
        </button>
      ))}
      <div className="ml-auto flex items-center gap-3 pr-3">
        <Link className="bt-link" to="/sites">{t("返回网站列表", "Back to websites")}</Link>
        <Link className="bt-link" to={`/sites/${id}/${page}?view=orig`}>{t("原版页面", "Original page")}</Link>
      </div>
    </div>
  );
}

/** 页签条上的域名。读不到不算错误：页面自己的数据会报真正的原因。 */
export function useSiteDomain(id: string): string {
  const [domain, setDomain] = useState("");
  useEffect(() => {
    let gone = false;
    api.get<{ domain: string }>(`/sites/${id}`).then((s) => { if (!gone) setDomain(s.domain); }).catch(() => {});
    return () => { gone = true; };
  }, [id]);
  return domain;
}

/** 逐个执行，全部做完后把失败的合在一起报出来（一个失败不挡后面的）。 */
export async function eachRow<R>(rows: R[], name: (r: R) => string, run: (r: R) => Promise<unknown>, t: T): Promise<void> {
  if (rows.length === 1) {
    await run(rows[0]);
    return;
  }
  const bad: string[] = [];
  for (const r of rows) {
    try {
      await run(r);
    } catch (err) {
      bad.push(`${name(r)}: ${errText(err)}`);
    }
  }
  if (bad.length) throw new Error(t(`${rows.length} 项里有 ${bad.length} 项失败：${bad.join("；")}`, `${bad.length} of ${rows.length} failed: ${bad.join("; ")}`));
}

/* ── 执行周期 ─────────────────────────────────────────── */

type Kind = "day" | "hour" | "hours" | "minutes" | "week" | "month" | "custom";
export interface Cycle { kind: Kind; n: number; minute: number; hour: number; week: number; day: number; expr: string }

export function cronOf(c: Cycle): string {
  if (c.kind === "minutes") return c.n === 1 ? "* * * * *" : `*/${c.n} * * * *`;
  if (c.kind === "hour") return `${c.minute} * * * *`;
  if (c.kind === "hours") return `${c.minute} */${c.n} * * *`;
  if (c.kind === "day") return `${c.minute} ${c.hour} * * *`;
  if (c.kind === "week") return `${c.minute} ${c.hour} * * ${c.week}`;
  if (c.kind === "month") return `${c.minute} ${c.hour} ${c.day} * *`;
  return c.expr.trim();
}

/** 把表达式还原成选择。还原后再生成一遍，和原来不完全一样的一律算自定义，编辑时不会悄悄改掉它。 */
export function cycleOf(expr: string): Cycle {
  const norm = expr.trim().split(/\s+/).join(" ");
  const base: Cycle = { kind: "custom", n: 5, minute: 0, hour: 2, week: 1, day: 1, expr: norm };
  const f = norm.split(" ");
  if (f.length !== 5) return base;
  const num = (s: string, lo: number, hi: number) => (/^\d{1,2}$/.test(s) && +s >= lo && +s <= hi ? +s : null);
  const step = (s: string, hi: number) => (s.startsWith("*/") ? num(s.slice(2), 2, hi) : null);
  const minute = num(f[0], 0, 59);
  const hour = num(f[1], 0, 23);
  const rest = `${f[2]} ${f[3]} ${f[4]}`;
  let c: Cycle = base;
  if (rest === "* * *" && f[1] === "*" && f[0] === "*") c = { ...base, kind: "minutes", n: 1 };
  else if (rest === "* * *" && f[1] === "*" && step(f[0], 59)) c = { ...base, kind: "minutes", n: step(f[0], 59)! };
  else if (minute !== null && rest === "* * *" && f[1] === "*") c = { ...base, kind: "hour", minute };
  else if (minute !== null && rest === "* * *" && step(f[1], 23)) c = { ...base, kind: "hours", minute, n: step(f[1], 23)! };
  else if (minute !== null && hour !== null && rest === "* * *") c = { ...base, kind: "day", minute, hour };
  else if (minute !== null && hour !== null && f[2] === "*" && f[3] === "*" && num(f[4], 0, 6) !== null) c = { ...base, kind: "week", minute, hour, week: +f[4] };
  else if (minute !== null && hour !== null && num(f[2], 1, 31) !== null && f[3] === "*" && f[4] === "*") c = { ...base, kind: "month", minute, hour, day: +f[2] };
  return cronOf(c) === norm ? c : base;
}

const p2 = (n: number) => String(n).padStart(2, "0");
const weekName = (t: T, d: number) => [t("周日", "Sun"), t("周一", "Mon"), t("周二", "Tue"), t("周三", "Wed"), t("周四", "Thu"), t("周五", "Fri"), t("周六", "Sat")][d];

export function cycleText(t: T, expr: string): string {
  const c = cycleOf(expr);
  const at = `${p2(c.hour)}:${p2(c.minute)}`;
  if (c.kind === "minutes") return c.n === 1 ? t("每分钟", "Every minute") : t(`每 ${c.n} 分钟`, `Every ${c.n} minutes`);
  if (c.kind === "hour") return t(`每小时的第 ${c.minute} 分`, `Hourly at :${p2(c.minute)}`);
  if (c.kind === "hours") return t(`每 ${c.n} 小时，第 ${c.minute} 分`, `Every ${c.n} hours at :${p2(c.minute)}`);
  if (c.kind === "day") return t(`每天 ${at}`, `Daily ${at}`);
  if (c.kind === "week") return t(`每${weekName(t, c.week)} ${at}`, `${weekName(t, c.week)} ${at}`);
  if (c.kind === "month") return t(`每月 ${c.day} 号 ${at}`, `Day ${c.day} monthly, ${at}`);
  return t("自定义", "Custom");
}

const range = (lo: number, hi: number) => Array.from({ length: hi - lo + 1 }, (_, i) => lo + i);
/** 表达式只要求有 5 段、每段是 cron 认得的字符；更细的由后端判断。 */
export const cycleOk = (c: Cycle) => /^[\d*/,-]+( [\d*/,-]+){4}$/.test(cronOf(c).split(/\s+/).join(" "));

function Pick({ value, options, onChange, label, text }: { value: number; options: number[]; onChange: (n: number) => void; label: string; text?: (n: number) => string }) {
  // 编辑时原来的值可能不在常用选项里，补进去才能原样显示
  const all = options.includes(value) ? options : [...options, value].sort((a, b) => a - b);
  return (
    <select className="bt-select" value={value} onChange={(e) => onChange(Number(e.target.value))} aria-label={label}>
      {all.map((n) => <option key={n} value={n}>{text ? text(n) : p2(n)}</option>)}
    </select>
  );
}

export function CyclePicker({ value: c, onChange }: { value: Cycle; onChange: (c: Cycle) => void }) {
  const t = useT();
  const set = (patch: Partial<Cycle>) => onChange({ ...c, ...patch });
  const setKind = (kind: Kind) => set(kind === "custom" ? { kind, expr: cronOf(c) } : kind === "hours" ? { kind, n: 6 } : kind === "minutes" ? { kind, n: 5 } : { kind });
  const withTime = c.kind === "day" || c.kind === "week" || c.kind === "month";
  return (
    <span className="flex flex-wrap items-center gap-2">
      <select className="bt-select" value={c.kind} onChange={(e) => setKind(e.target.value as Kind)} aria-label={t("执行周期", "Schedule")}>
        <option value="day">{t("每天", "Daily")}</option>
        <option value="hour">{t("每小时", "Hourly")}</option>
        <option value="hours">{t("N 小时", "Every N hours")}</option>
        <option value="minutes">{t("N 分钟", "Every N minutes")}</option>
        <option value="week">{t("每周", "Weekly")}</option>
        <option value="month">{t("每月", "Monthly")}</option>
        <option value="custom">{t("自定义", "Custom")}</option>
      </select>
      {c.kind === "minutes" && <Pick value={c.n} options={[1, 2, 3, 5, 10, 15, 20, 30]} onChange={(n) => set({ n })} label={t("间隔分钟", "Minutes")} text={(n) => t(`每 ${n} 分钟`, `${n} min`)} />}
      {c.kind === "hours" && <Pick value={c.n} options={[2, 3, 4, 6, 8, 12]} onChange={(n) => set({ n })} label={t("间隔小时", "Hours")} text={(n) => t(`每 ${n} 小时`, `${n} h`)} />}
      {c.kind === "week" && <Pick value={c.week} options={[1, 2, 3, 4, 5, 6, 0]} onChange={(week) => set({ week })} label={t("星期", "Weekday")} text={(n) => weekName(t, n)} />}
      {c.kind === "month" && <Pick value={c.day} options={range(1, 31)} onChange={(day) => set({ day })} label={t("日期", "Day")} text={(n) => t(`${n} 号`, `day ${n}`)} />}
      {withTime && <><Pick value={c.hour} options={range(0, 23)} onChange={(hour) => set({ hour })} label={t("小时", "Hour")} />{t("时", ":")}</>}
      {(withTime || c.kind === "hour" || c.kind === "hours") && <><Pick value={c.minute} options={range(0, 59)} onChange={(minute) => set({ minute })} label={t("分钟", "Minute")} />{t("分", "min")}</>}
      {c.kind === "custom"
        ? <input className="bt-input font-mono" style={{ width: 200 }} value={c.expr} onChange={(e) => set({ expr: e.target.value })} placeholder="0 2 * * *" aria-label={t("cron 表达式", "Cron expression")} />
        : <span className="font-mono text-dark-300">{cronOf(c)}</span>}
    </span>
  );
}

/* ── 计划任务页 ─────────────────────────────────────────── */

interface Cron { id: string; label: string; command: string; schedule: string; enabled: boolean; run_as_root: boolean; last_run: string | null; last_status: string | null; last_output: string | null }
interface Form { id: string | null; label: string; command: string; cycle: Cycle; root: boolean }
interface Ask { title: string; text: string; ok: string; done: string; run: () => Promise<unknown> }

const LIMIT = 200;
const rowKey = (c: Cron) => c.id;
const nameOf = (c: Cron) => c.label || c.command;
const blank = (): Form => ({ id: null, label: "", command: "", cycle: cycleOf("0 * * * *"), root: false });

function SiteCrons({ id }: { id: string }) {
  const t = useT();
  const { user } = useAuth();
  const isAdmin = user?.role === "admin";
  const domain = useSiteDomain(id);
  const [crons, setCrons] = useState<Cron[] | null>(null);
  const [loadErr, setLoadErr] = useState("");
  const [search, setSearch] = useState("");
  const [error, setError] = useState("");
  const [ok, setOk] = useState("");
  const [busy, setBusy] = useState("");
  const [form, setForm] = useState<Form | null>(null);
  const [out, setOut] = useState<{ name: string; ok: boolean; text: string; when: string } | null>(null);
  const [ask, setAsk] = useState<Ask | null>(null);

  const base = `/sites/${id}/crons`;
  const load = useCallback(async () => {
    try {
      setCrons(await api.get<Cron[]>(`/sites/${id}/crons?limit=${LIMIT}`));
      setLoadErr("");
    } catch (err) {
      setLoadErr(errText(err));
    }
  }, [id]);
  useEffect(() => { void load(); }, [load]);

  // 不管成败都重新读列表：批量操作可能只成功了一部分，保存后同步到系统失败时记录也已经改了
  const act = async (key: string, fn: () => Promise<unknown>, done: string) => {
    setBusy(key);
    setError("");
    setOk("");
    try {
      await fn();
      setOk(done);
      return true;
    } catch (err) {
      setError(errText(err));
      return false;
    } finally {
      await load();
      setBusy("");
    }
  };

  const save = async () => {
    if (!form) return;
    const body = { label: form.label.trim(), command: form.command.trim(), schedule: cronOf(form.cycle) };
    const done = await act("save", () => (form.id
      // 不是管理员就不带 run_as_root，由后端决定
      ? api.put(`${base}/${form.id}`, { ...body, run_as_root: isAdmin ? form.root : undefined })
      : api.post(base, { ...body, run_as_root: isAdmin && form.root })), form.id ? t("任务已保存", "Job saved") : t("任务已添加", "Job added"));
    if (done) setForm(null);
  };
  const run = (c: Cron) => act(`run:${c.id}`, async () => {
    const r = await api.post<{ ok: boolean; output: string }>(`${base}/${c.id}/run`);
    setOut({ name: nameOf(c), ok: r.ok, text: r.output || "", when: "" });
  }, "");
  const setEnabled = (rows: Cron[], on: boolean) => eachRow(rows, nameOf, (c) => api.put(`${base}/${c.id}`, { enabled: on }), t);
  const askDisable = (rows: Cron[]) => setAsk({
    title: t("停用任务", "Disable job"), ok: t("停用", "Disable"), done: t(`已停用 ${rows.length} 个任务`, `${rows.length} disabled`),
    text: t(`确定停用${rows.length === 1 ? `任务「${nameOf(rows[0])}」` : `选中的 ${rows.length} 个任务`}吗？停用后不再定时执行，设置会保留，随时可以重新启用。`, `Disable ${rows.length === 1 ? nameOf(rows[0]) : `${rows.length} jobs`}? They stop running on schedule; settings are kept.`),
    run: () => setEnabled(rows, false),
  });
  const askDelete = (rows: Cron[]) => setAsk({
    title: t("删除任务", "Delete job"), ok: t("删除", "Delete"), done: t(`已删除 ${rows.length} 个任务`, `${rows.length} deleted`),
    text: t(`确定删除${rows.length === 1 ? `任务「${nameOf(rows[0])}」` : `选中的 ${rows.length} 个任务`}吗？任务会从服务器的定时计划里去掉，不能恢复；它以前产生的文件和数据不受影响。`, `Delete ${rows.length === 1 ? nameOf(rows[0]) : `${rows.length} jobs`}? This cannot be undone. Files they produced are kept.`),
    run: () => eachRow(rows, nameOf, (c) => api.delete(`${base}/${c.id}`), t),
  });

  const columns: BtColumn<Cron>[] = [
    { key: "name", title: t("任务名称", "Name"), sort: nameOf, render: (c) => <span className="font-medium inline-block truncate max-w-64 align-middle" title={nameOf(c)}>{c.label || t("（未命名）", "(unnamed)")}</span> },
    {
      key: "status", title: t("状态", "Status"), sort: (c) => (c.enabled ? 1 : 0),
      render: (c) => <BtState on={c.enabled} onText={t("正常", "On")} offText={t("停用", "Off")} title={c.enabled ? t("点击停用", "Click to disable") : t("点击启用", "Click to enable")}
        onClick={() => { if (busy) return; if (c.enabled) askDisable([c]); else void act("enable", () => setEnabled([c], true), t("任务已启用", "Job enabled")); }} />,
    },
    { key: "cycle", title: t("执行周期", "Schedule"), render: (c) => <span title={c.schedule}>{cycleText(t, c.schedule)} <span className="font-mono text-dark-300 ml-1">{c.schedule}</span></span> },
    { key: "command", title: t("执行命令", "Command"), render: (c) => <span className="font-mono inline-block truncate max-w-80 align-middle" title={c.command}>{c.command}</span> },
    { key: "user", title: t("执行身份", "Runs as"), render: (c) => (c.run_as_root ? <span className="text-danger-500">root</span> : t("网站用户", "Site user")) },
    { key: "last", title: t("上次手动执行", "Last manual run"), sort: (c) => c.last_run || "", render: (c) => (c.last_run ? <span>{localTime(c.last_run)} <span className={c.last_status === "success" ? "text-rust-400" : "text-danger-500"}>{c.last_status === "success" ? t("成功", "OK") : t("失败", "Failed")}</span></span> : "-") },
    {
      key: "ops", title: t("操作", "Actions"), align: "right",
      render: (c) => <BtActions actions={[
        { label: busy === `run:${c.id}` ? t("执行中", "Running") : t("执行", "Run"), disabled: !!busy, onClick: () => { void run(c); } },
        { label: t("日志", "Output"), disabled: !c.last_run, title: c.last_run ? undefined : t("还没有手动执行过", "Never run by hand"), onClick: () => setOut({ name: nameOf(c), ok: c.last_status === "success", text: c.last_output || "", when: localTime(c.last_run) }) },
        { label: t("编辑", "Edit"), onClick: () => { setError(""); setForm({ id: c.id, label: c.label, command: c.command, cycle: cycleOf(c.schedule), root: c.run_as_root }); } },
        { label: t("删除", "Delete"), danger: true, disabled: !!busy, onClick: () => askDelete([c]) },
      ]} />,
    },
  ];
  const q = search.trim().toLowerCase();
  const rows = (crons || []).filter((c) => !q || c.label.toLowerCase().includes(q) || c.command.toLowerCase().includes(q));
  const template = (key: string) => {
    if (!form) return;
    const fill = (label: string, command: string, expr: string, root = false) => setForm({ ...form, label, command, cycle: cycleOf(expr), root });
    if (key === "wp") fill("WordPress Cron", `cd /var/www/${domain}/public && php wp-cron.php`, "*/15 * * * *");
    if (key === "laravel") fill("Laravel Scheduler", `cd /var/www/${domain} && php artisan schedule:run`, "* * * * *");
    if (key === "logs") fill(t("清理 30 天前的日志", "Log Cleanup (30 days)"), "find /var/log/nginx -name '*.log' -mtime +30 -delete", "0 3 * * 0", true);
  };

  return (
    <BtPage>
      <SiteTabs id={id} page="crons" domain={domain} active="crons" tabs={[{ key: "crons", label: t("计划任务", "Cron jobs"), count: crons?.length }]} />
      <BtCard>
        {loadErr && <div className="mb-3"><BtNotice kind="error">{t(`计划任务读取失败：${loadErr}`, `Could not load the jobs: ${loadErr}`)}</BtNotice></div>}
        {!form && error && <div className="mb-3"><BtNotice kind="error" onClose={() => setError("")}>{error}</BtNotice></div>}
        {ok && <div className="mb-3"><BtNotice kind="ok" onClose={() => setOk("")}>{ok}</BtNotice></div>}
        <BtToolbar>
          <BtBtn kind="primary" onClick={() => { setError(""); setForm(blank()); }}>{t("添加任务", "Add job")}</BtBtn>
          <span className="flex-1" />
          <BtSearch value={search} onChange={setSearch} placeholder={t("请输入任务名称或命令", "Search jobs")} />
          <BtBtn disabled={!!busy} onClick={() => { setBusy("refresh"); void load().finally(() => setBusy("")); }}>{t("刷新", "Refresh")}</BtBtn>
        </BtToolbar>
        <BtTable rows={rows} columns={columns} rowKey={rowKey} loading={crons === null && !loadErr}
          empty={crons === null ? t("读取失败", "Failed to load") : q ? t("没有匹配的任务", "No match") : t("还没有计划任务", "No jobs yet")}
          batch={[
            { key: "on", label: t("启用", "Enable"), run: (list) => { if (!busy) void act("enable", () => setEnabled(list, true), t(`已启用 ${list.length} 个任务`, `${list.length} enabled`)); } },
            { key: "off", label: t("停用", "Disable"), run: (list) => { if (!busy) askDisable(list); } },
            { key: "delete", label: t("删除", "Delete"), run: (list) => { if (!busy) askDelete(list); } },
          ]} />
        <ul className="bt-tips mt-3">
          <li>{t("任务写进网站所在服务器的 crontab，按那台服务器的时区执行。", "Jobs go into the crontab of the site's server and follow its time zone.")}</li>
          <li>{t("「上次手动执行」和「日志」只记录点「执行」的结果，定时执行的结果不会记录。要留日志，让脚本自己写到站点目录里。", "Only runs started here are recorded; scheduled runs are not.")}</li>
          <li>{t("点「执行」最多等 30 秒，超时会中断。时间长的任务让它定时跑。", "A manual run is cut off after 30 seconds.")}</li>
          {crons !== null && crons.length >= LIMIT && <li>{t(`只列出最近添加的 ${LIMIT} 个任务。`, `Only the latest ${LIMIT} jobs are listed.`)}</li>}
        </ul>
      </BtCard>

      {form && (
        <BtDialog title={form.id ? t("编辑任务", "Edit job") : t("添加任务", "Add job")} width={680} onClose={() => setForm(null)}
          footer={<><BtBtn onClick={() => setForm(null)}>{t("取消", "Cancel")}</BtBtn><BtBtn kind="primary" disabled={!form.command.trim() || !cycleOk(form.cycle) || !!busy} onClick={() => { void save(); }}>{busy === "save" ? t("保存中…", "Saving…") : t("确定", "OK")}</BtBtn></>}>
          {error && <div className="mb-4"><BtNotice kind="error">{error}</BtNotice></div>}
          {!form.id && (
            <BtRow label={t("模板", "Template")}>
              <select className="bt-select" value="" disabled={!domain} onChange={(e) => template(e.target.value)} aria-label={t("模板", "Template")}>
                <option value="">{t("不用模板，自己填写", "None")}</option>
                <option value="wp">{t("WordPress 定时任务", "WordPress Cron")}</option>
                <option value="laravel">{t("Laravel 任务调度", "Laravel Scheduler")}</option>
                {isAdmin && <option value="logs">{t("清理 30 天前的日志", "Log cleanup (30 days)")}</option>}
              </select>
            </BtRow>
          )}
          <BtRow label={t("任务名称", "Name")}><input className="bt-input" autoFocus maxLength={100} value={form.label} onChange={(e) => setForm({ ...form, label: e.target.value })} placeholder={t("可以不填", "Optional")} /></BtRow>
          <BtRow label={t("执行周期", "Schedule")} required hint={form.cycle.kind === "custom" ? t("五段依次是：分 时 日 月 周，只能用数字和 * / - ,", "Five fields: minute hour day month weekday; digits and * / - , only") : undefined}>
            <CyclePicker value={form.cycle} onChange={(cycle) => setForm({ ...form, cycle })} />
          </BtRow>
          <BtRow label={t("执行命令", "Command")} required hint={t("只能写一行。多条命令用 && 或 || 连接；不能用分号、管道、反引号和 $( )，被拒绝时会说明原因。", "One line. Join commands with && or ||; no ;, pipes, backticks or $( ).")}>
            <input className="bt-input font-mono" value={form.command} onChange={(e) => setForm({ ...form, command: e.target.value })} placeholder={`/usr/bin/php /var/www/${domain || "example.com"}/artisan schedule:run`} />
          </BtRow>
          {isAdmin && (
            <BtRow label={t("执行身份", "Run as")} hint={t("不勾选时用网站自己的用户执行。只有确实需要时才用 root：能改动任务所用文件的人就等于控制了服务器。只有管理员自己的网站可以勾选。", "Off: runs as the site's own user. Tick only if the job needs root; anyone who can change a file it runs then controls the server. Allowed only on sites an administrator owns.")}>
              <label className="inline-flex items-center gap-2 pt-1.5 cursor-pointer"><input type="checkbox" checked={form.root} style={{ accentColor: "#17863a" }} onChange={(e) => setForm({ ...form, root: e.target.checked })} />{t("用 root 执行", "Run as root")}</label>
            </BtRow>
          )}
        </BtDialog>
      )}

      {out && (
        <BtDialog title={t(`执行结果：${out.name}`, `Output: ${out.name}`)} width={760} onClose={() => setOut(null)} footer={<BtBtn onClick={() => setOut(null)}>{t("关闭", "Close")}</BtBtn>}>
          <div className="mb-3"><BtNotice kind={out.ok ? "ok" : "error"}>{out.ok ? t("执行成功", "Succeeded") : t("执行失败", "Failed")}{out.when && ` · ${out.when}`}</BtNotice></div>
          <pre className="bt-pre" style={{ maxHeight: 420 }}>{out.text || t("（没有输出）", "(no output)")}</pre>
        </BtDialog>
      )}

      {ask && (
        <BtConfirm title={ask.title} danger busy={busy === "ask"} okText={ask.ok} onCancel={() => setAsk(null)}
          onOk={async () => { await act("ask", ask.run, ask.done); setAsk(null); }}>
          <p>{ask.text}</p>
        </BtConfirm>
      )}
    </BtPage>
  );
}

export default function BtSiteCrons() {
  const { id } = useParams<{ id: string }>();
  // key：换站点时整页重来，旧站点的弹窗和迟到的响应都不会留下
  return id ? <SiteCrons key={id} id={id} /> : null;
}
