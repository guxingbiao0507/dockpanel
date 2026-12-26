// 宝塔式的站点「备份」页：备份表格（恢复、删除）和定时备份。
// 数据和操作走原版的 /api/sites/{id}/backups 和 /api/sites/{id}/backup-schedule。
// 备份、恢复在后台执行，进度用原版的 ProvisionLog；部署页也用这里的 JobLog。
import { useCallback, useEffect, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { api } from "../../../api";
import ProvisionLog from "../../../components/ProvisionLog";
import { useAuth } from "../../../context/AuthContext";
import { formatSize } from "../../../utils/format";
import {
  BtActions, BtBtn, BtCard, BtConfirm, BtDialog, BtNotice, BtPage, BtRow, BtSearch, BtState, BtTable, BtToolbar,
  errText, localTime, useT, type BtColumn,
} from "../kit";
import { CyclePicker, SiteTabs, cronOf, cycleOf, cycleOk, cycleText, eachRow, useSiteDomain, type Cycle } from "./BtSiteCrons";

/** 后台任务的实时进度。要放在 BtPage 外面：BtPage 里的文字不经过页面翻译，进度文字会一直是英文。
 *  结束后不自动收起，失败原因才看得到。 */
export function JobLog({ sseUrl, title, onDone, onClose }: { sseUrl: string; title: string; onDone: () => void; onClose: () => void }) {
  const t = useT();
  return (
    <div className="px-3 pt-3 -mb-6">
      <div className="flex items-center justify-between gap-3 pb-2 text-sm" data-no-i18n>
        <span><b>{title}</b><span className="ml-2 text-dark-300">{t("在后台执行，离开或收起都不会中断它", "Runs in the background; leaving does not stop it")}</span></span>
        <button type="button" className="bt-link" onClick={onClose}>{t("收起", "Close")}</button>
      </div>
      <ProvisionLog key={sseUrl} sseUrl={sseUrl} onComplete={onDone} />
    </div>
  );
}

interface Backup { id: string; filename: string; size_bytes: number; created_at: string; databases_included: number; databases_expected: number }
interface Schedule { id: string; destination_id: string | null; schedule: string; retention_count: number; enabled: boolean; last_run: string | null; last_status: string | null }
interface Destination { id: string; name: string; dtype: string }
interface Form { cycle: Cycle; dest: string; keep: string; enabled: boolean }
interface Ask { title: string; text: string; ok: string; run: () => Promise<unknown> }

const LIMIT = 200;
const rowKey = (b: Backup) => b.id;
const partial = (b: Backup) => b.databases_included < b.databases_expected;

function SiteBackups({ id }: { id: string }) {
  const t = useT();
  const { user } = useAuth();
  const isAdmin = user?.role === "admin";
  const domain = useSiteDomain(id);
  const [tab, setTab] = useState("list");
  const [backups, setBackups] = useState<Backup[] | null>(null);
  const [listErr, setListErr] = useState("");
  // undefined：还没读到；null：没有设置
  const [schedule, setSchedule] = useState<Schedule | null | undefined>(undefined);
  const [schedErr, setSchedErr] = useState("");
  const [dests, setDests] = useState<Destination[] | null>(null);
  const [destErr, setDestErr] = useState("");
  const [search, setSearch] = useState("");
  const [error, setError] = useState("");
  const [ok, setOk] = useState("");
  const [busy, setBusy] = useState("");
  const [job, setJob] = useState<{ key: string; title: string; done: boolean } | null>(null);
  const [form, setForm] = useState<Form | null>(null);
  const [ask, setAsk] = useState<Ask | null>(null);

  const loadBackups = useCallback(async () => {
    try {
      setBackups(await api.get<Backup[]>(`/sites/${id}/backups?limit=${LIMIT}`));
      setListErr("");
    } catch (err) {
      setListErr(errText(err));
    }
  }, [id]);
  const loadSchedule = useCallback(async () => {
    try {
      setSchedule(await api.get<Schedule | null>(`/sites/${id}/backup-schedule`));
      setSchedErr("");
    } catch (err) {
      setSchedErr(errText(err));
    }
  }, [id]);
  const loadDests = useCallback(async () => {
    try {
      setDests(await api.get<Destination[]>("/backup-destinations/selectable"));
      setDestErr("");
    } catch (err) {
      setDestErr(errText(err));
    }
  }, []);
  const loadAll = useCallback(() => Promise.all([loadBackups(), loadSchedule(), loadDests()]), [loadBackups, loadSchedule, loadDests]);
  useEffect(() => { void loadAll(); }, [loadAll]);

  const act = async (key: string, fn: () => Promise<string | void>, reload: () => Promise<unknown>) => {
    setBusy(key);
    setError("");
    setOk("");
    try {
      setOk((await fn()) || "");
      return true;
    } catch (err) {
      setError(errText(err));
      return false;
    } finally {
      await reload();
      setBusy("");
    }
  };

  const running = !!job && !job.done;
  const create = () => act("create", async () => {
    const r = await api.post<{ backup_id?: string }>(`/sites/${id}/backups`);
    if (!r.backup_id) return t("备份已完成", "Backup created");
    setJob({ key: r.backup_id, title: t("正在备份网站", "Backing up the site"), done: false });
  }, loadBackups);
  const restore = (b: Backup) => act("ask", async () => {
    const r = await api.post<{ restore_id?: string }>(`/sites/${id}/backups/${b.id}/restore`);
    if (!r.restore_id) return t("备份已恢复", "Backup restored");
    setJob({ key: r.restore_id, title: t(`正在恢复 ${b.filename}`, `Restoring ${b.filename}`), done: false });
  }, loadBackups);

  // 每份备份里实际有什么。旧版本做的备份只有文件，恢复了也没有数据库内容，必须在表格里就看得出来。
  const holds = (b: Backup) => (b.databases_included === 0
    ? b.databases_expected === 0 ? t("仅文件（备份时没有数据库）", "Files (no database attached then)") : t("仅文件，缺数据库", "Files only, database missing")
    : partial(b) ? t(`文件 + ${b.databases_included}/${b.databases_expected} 个数据库`, `Files + ${b.databases_included}/${b.databases_expected} databases`)
      : t(`文件 + ${b.databases_included} 个数据库`, `Files + ${b.databases_included} database(s)`));
  const askRestore = (b: Backup) => setAsk({
    title: t("恢复备份", "Restore backup"), ok: t("恢复", "Restore"), run: () => restore(b),
    // 只说这份备份里有什么，不说「网站没有数据库」：数据库可能是备份之后才加的
    text: t(
      `确定用 ${localTime(b.created_at)} 的备份覆盖「${domain || "这个网站"}」吗？同名文件会被覆盖，备份里没有的文件保持不动。${b.databases_included > 0 ? `备份里的 ${b.databases_included} 个数据库会替换现在的内容，备份之后写入的数据会丢失。` : "这份备份里没有数据库，现有数据库内容不会变。"}恢复后会重启 nginx 和网站所用的 PHP。恢复前不会自动备份现状，恢复后也不能撤销，需要的话请先点「立即备份」。`,
      `Restore the backup of ${localTime(b.created_at)} over ${domain || "this site"}? Files with the same name are overwritten; files not in it stay. ${b.databases_included > 0 ? `Its ${b.databases_included} database(s) replace the current content.` : "It holds no database, so current database content stays."} nginx and PHP restart afterwards. The current state is not backed up first and this cannot be undone.`),
  });
  const askDelete = (rows: Backup[]) => setAsk({
    title: t("删除备份", "Delete backup"), ok: t("删除", "Delete"),
    text: t(`确定删除${rows.length === 1 ? `备份 ${rows[0].filename}` : `选中的 ${rows.length} 份备份`}吗？服务器上的备份文件会一起删除，不能恢复。已经上传到远端存储的副本不会被删。`, `Delete ${rows.length === 1 ? rows[0].filename : `${rows.length} backups`}? The archive on the server is removed for good. Copies at a remote destination stay.`),
    run: () => act("ask", async () => {
      await eachRow(rows, (b) => b.filename, (b) => api.delete(`/sites/${id}/backups/${b.id}`), t);
      return t(`已删除 ${rows.length} 份备份`, `${rows.length} deleted`);
    }, loadBackups),
  });

  const openForm = () => {
    setError("");
    setForm(schedule
      ? { cycle: cycleOf(schedule.schedule), dest: schedule.destination_id || "", keep: String(schedule.retention_count), enabled: schedule.enabled }
      : { cycle: cycleOf("0 2 * * *"), dest: "", keep: "7", enabled: true });
  };
  const put = (f: Form) => api.put(`/sites/${id}/backup-schedule`, { destination_id: f.dest, schedule: cronOf(f.cycle), retention_count: parseInt(f.keep, 10) || 7, enabled: f.enabled });
  const saveForm = async () => {
    if (!form) return;
    if (await act("save", async () => { await put(form); return t("定时备份已保存", "Schedule saved"); }, loadSchedule)) setForm(null);
  };
  const toggle = (s: Schedule) => {
    // 存储位置已被删掉时后端不接受保存，让人先重新选一个
    if (!s.destination_id) return openForm();
    const next = { cycle: cycleOf(s.schedule), dest: s.destination_id, keep: String(s.retention_count), enabled: !s.enabled };
    const go = () => act(s.enabled ? "ask" : "toggle", async () => { await put(next); return s.enabled ? t("定时备份已暂停", "Schedule paused") : t("定时备份已启用", "Schedule resumed"); }, loadSchedule);
    if (!s.enabled) return void go();
    setAsk({
      title: t("暂停定时备份", "Pause schedule"), ok: t("暂停", "Pause"), run: go,
      text: t("确定暂停吗？暂停后不再自动备份，设置和已有的备份都会保留，暂停期间也不自动清理。", "Pause it? No more automatic backups; settings and existing backups are kept, and nothing is pruned while paused."),
    });
  };
  const askRemove = () => setAsk({
    title: t("删除定时备份", "Remove schedule"), ok: t("删除", "Remove"),
    text: t("确定删除这个网站的定时备份吗？以后不再自动备份，也不再自动清理旧备份；已有的备份都会保留。", "Remove the schedule? No more automatic backups or pruning; existing backups are kept."),
    run: () => act("ask", async () => { await api.delete(`/sites/${id}/backup-schedule`); return t("定时备份已删除", "Schedule removed"); }, loadSchedule),
  });
  // 定时备份按 UTC 执行，换算成浏览器时区给人看
  const local = (c: Cycle) => {
    if (c.kind !== "day" && c.kind !== "week" && c.kind !== "month") return "";
    const d = new Date();
    d.setUTCHours(c.hour, c.minute, 0, 0);
    const hm = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
    return t(`UTC ${String(c.hour).padStart(2, "0")}:${String(c.minute).padStart(2, "0")} 相当于你这里的 ${hm}`, `that is ${hm} in your time zone`);
  };

  const columns: BtColumn<Backup>[] = [
    { key: "file", title: t("文件名", "File"), sort: (b) => b.filename, render: (b) => <span className="font-mono">{b.filename}</span> },
    { key: "holds", title: t("备份内容", "Contains"), render: (b) => <span className={partial(b) ? "text-danger-500" : undefined} title={partial(b) ? t("恢复这份备份不能带回缺少的数据库内容（文章、用户、设置等）", "Restoring it will not bring the missing database content back") : undefined}>{holds(b)}</span> },
    { key: "size", title: t("大小", "Size"), sort: (b) => b.size_bytes, render: (b) => formatSize(b.size_bytes) },
    { key: "time", title: t("备份时间", "Created"), sort: (b) => b.created_at, render: (b) => localTime(b.created_at) },
    {
      key: "ops", title: t("操作", "Actions"), align: "right",
      render: (b) => <BtActions actions={[
        { label: t("恢复", "Restore"), disabled: !!busy || running, onClick: () => askRestore(b) },
        { label: t("删除", "Delete"), danger: true, disabled: !!busy || running, onClick: () => askDelete([b]) },
      ]} />,
    },
  ];
  const q = search.trim().toLowerCase();
  const dest = schedule ? dests?.find((d) => d.id === schedule.destination_id) : undefined;
  const jobKey = job?.key;

  return (
    <>
      {job && (
        <JobLog key={job.key} sseUrl={`/api/services/install/${job.key}/log`} title={job.done ? t("执行结束", "Finished") : job.title}
          onDone={() => { setJob((j) => (j && j.key === jobKey ? { ...j, done: true } : j)); void loadBackups(); }}
          onClose={() => { setJob(null); void loadBackups(); }} />
      )}
      <BtPage>
        <SiteTabs id={id} page="backups" domain={domain} active={tab} onChange={setTab}
          tabs={[{ key: "list", label: t("备份列表", "Backups"), count: backups?.length }, { key: "schedule", label: t("定时备份", "Schedule") }]} />
        <BtCard>
          {!form && error && <div className="mb-3"><BtNotice kind="error" onClose={() => setError("")}>{error}</BtNotice></div>}
          {ok && <div className="mb-3"><BtNotice kind="ok" onClose={() => setOk("")}>{ok}</BtNotice></div>}

          {tab === "list" && (
            <>
              {listErr && <div className="mb-3"><BtNotice kind="error">{t(`备份列表读取失败：${listErr}`, `Could not load the backups: ${listErr}`)}</BtNotice></div>}
              <BtToolbar>
                <BtBtn kind="primary" disabled={!!busy || running} onClick={() => { void create(); }}>{busy === "create" || running ? t("执行中…", "Working…") : t("立即备份", "Back up now")}</BtBtn>
                <span className="flex-1" />
                <BtSearch value={search} onChange={setSearch} placeholder={t("请输入文件名", "Search backups")} />
                <BtBtn disabled={!!busy} onClick={() => { setBusy("refresh"); void loadBackups().finally(() => setBusy("")); }}>{t("刷新", "Refresh")}</BtBtn>
              </BtToolbar>
              <BtTable rows={(backups || []).filter((b) => !q || b.filename.toLowerCase().includes(q))} columns={columns} rowKey={rowKey} loading={backups === null && !listErr}
                empty={backups === null ? t("读取失败", "Failed to load") : q ? t("没有匹配的备份", "No match") : t("还没有备份", "No backups yet")}
                batch={[{ key: "delete", label: t("删除备份", "Delete"), run: (rows) => { if (!busy && !running) askDelete(rows); } }]} />
              <ul className="bt-tips mt-3">
                <li>{t("备份包含网站文件和绑定到这个网站的数据库。每份实际有什么看「备份内容」一列，旧版本做的备份可能只有文件。", "A backup holds the site's files and its databases; the Contains column shows what each one really has.")}</li>
                {schedule && <li>{t(`定时备份只保留最近 ${schedule.retention_count} 份，超出的自动清理；手动做的备份不计入，也不会被自动删除。`, `The schedule keeps its latest ${schedule.retention_count} backups. Manual ones do not count and are never pruned.`)}</li>}
                {backups !== null && backups.length >= LIMIT && <li>{t(`只列出最近的 ${LIMIT} 份。`, `Only the latest ${LIMIT} are listed.`)}</li>}
              </ul>
            </>
          )}

          {tab === "schedule" && (
            <>
              {schedErr && <div className="mb-3"><BtNotice kind="error">{t(`定时备份读取失败：${schedErr}`, `Could not load the schedule: ${schedErr}`)}</BtNotice></div>}
              <BtToolbar>
                {/* 没读到现有设置时不让改，免得把它覆盖掉 */}
                <BtBtn kind="primary" disabled={schedule === undefined || !!schedErr || !!busy} onClick={openForm}>{schedule ? t("修改", "Edit") : t("设置定时备份", "Set up")}</BtBtn>
                {schedule && <BtBtn disabled={!!busy} onClick={askRemove}>{t("删除定时备份", "Remove")}</BtBtn>}
                <span className="flex-1" />
                <BtBtn disabled={!!busy} onClick={() => { setBusy("refresh"); void Promise.all([loadSchedule(), loadDests()]).finally(() => setBusy("")); }}>{t("刷新", "Refresh")}</BtBtn>
              </BtToolbar>
              {schedule ? (
                <dl className="bt-kv mb-3">
                  <div><dt>{t("状态", "Status")}</dt><dd><BtState on={schedule.enabled} onText={t("运行中", "Active")} offText={t("已暂停", "Paused")} title={schedule.enabled ? t("点击暂停", "Click to pause") : t("点击启用", "Click to resume")} onClick={() => { if (!busy) toggle(schedule); }} /></dd></div>
                  <div><dt>{t("执行周期（UTC）", "Schedule (UTC)")}</dt><dd title={schedule.schedule}>{cycleText(t, schedule.schedule)}</dd><span className="text-xs text-dark-300">{local(cycleOf(schedule.schedule)) || <span className="font-mono">{schedule.schedule}</span>}</span></div>
                  <div><dt>{t("存储位置", "Destination")}</dt><dd>{dest ? `${dest.name} (${dest.dtype})` : !schedule.destination_id ? t("未设置，只存本机", "None, local only") : destErr ? t("读取失败", "Failed to load") : dests === null ? "…" : t("无权查看", "Not visible to you")}</dd></div>
                  <div><dt>{t("保留份数", "Keep")}</dt><dd>{schedule.retention_count}</dd></div>
                  <div><dt>{t("上次执行", "Last run")}</dt><dd>{schedule.last_run ? <>{localTime(schedule.last_run)} {schedule.last_status && <span className={schedule.last_status === "success" ? "text-rust-400" : "text-danger-500"}>{schedule.last_status === "success" ? t("成功", "OK") : t("失败", "Failed")}</span>}</> : t("尚未执行", "Never")}</dd></div>
                </dl>
              ) : !schedErr && <div className="bt-empty">{schedule === undefined ? t("加载中…", "Loading…") : t("还没有设置定时备份", "No schedule yet")}</div>}
              <ul className="bt-tips mt-3">
                <li>{t("时间按 UTC 计算，不是服务器或浏览器的时区。", "Times are in UTC, not the server's or your browser's time zone.")}</li>
                <li>{t("保留份数只管定时产生的备份，手动备份要自己删；暂停期间不清理。升级到这一版之前的备份分不清来源，也不会自动删。网站在其他节点上时，那台服务器上的旧备份不会自动清理。", "The retention count covers scheduled backups only; delete manual ones yourself. Nothing is pruned while paused. Backups from before this version have no known origin and are left alone. Archives on other nodes are not pruned.")}</li>
                <li>{t("备份会先存在本机，再上传到存储位置。磁盘使用超过 90% 时会跳过备份并发出告警。", "Backups are made locally, then uploaded. They are skipped with an alert when the disk is over 90% full.")}</li>
              </ul>
            </>
          )}
        </BtCard>

        {form && (
          <BtDialog title={t("定时备份", "Scheduled backup")} width={680} onClose={() => setForm(null)}
            footer={<><BtBtn onClick={() => setForm(null)}>{t("取消", "Cancel")}</BtBtn><BtBtn kind="primary" disabled={!form.dest || !cycleOk(form.cycle) || !!busy} onClick={() => { void saveForm(); }}>{busy === "save" ? t("保存中…", "Saving…") : t("确定", "OK")}</BtBtn></>}>
            {error && <div className="mb-4"><BtNotice kind="error">{error}</BtNotice></div>}
            <BtRow label={t("执行周期", "Schedule")} required hint={<>{t("按 UTC 时间执行。", "Runs in UTC; ")}{local(form.cycle)}</>}><CyclePicker value={form.cycle} onChange={(cycle) => setForm({ ...form, cycle })} /></BtRow>
            <BtRow label={t("存储位置", "Destination")} required hint={
              destErr ? <span className="text-danger-500">{t(`存储位置读取失败：${destErr}。请刷新重试，一直不行请联系管理员。`, `Could not load destinations: ${destErr}. Refresh, or contact your administrator.`)}</span>
                // 存储位置只有管理员能加：普通用户只告诉他找谁，不给一个点了会被弹回来的链接
                : dests?.length === 0 ? isAdmin
                  ? <Link className="bt-link" to="/backup-orchestrator?tab=destinations">{t("还没有存储位置，去添加一个", "No destinations yet, add one")}</Link>
                  : t("还没有存储位置，请管理员添加。", "No destinations yet; ask your administrator to add one.") : undefined}>
              <select className="bt-select" value={form.dest} onChange={(e) => setForm({ ...form, dest: e.target.value })} aria-label={t("存储位置", "Destination")}>
                <option value="">{t("请选择", "Select…")}</option>
                {(dests || []).map((d) => <option key={d.id} value={d.id}>{d.name} ({d.dtype})</option>)}
              </select>
            </BtRow>
            <BtRow label={t("保留份数", "Keep")} hint={t("1–365。保存后，超出份数的旧定时备份会被自动删除，不能恢复；手动备份不受影响。", "1–365. Older scheduled backups beyond this count are deleted automatically; manual ones are not.")}>
              <input className="bt-input" style={{ width: 120 }} type="number" min={1} max={365} value={form.keep} onChange={(e) => setForm({ ...form, keep: e.target.value })} />
            </BtRow>
            <BtRow label={t("启用", "Enabled")}><label className="inline-flex items-center gap-2 pt-1.5 cursor-pointer"><input type="checkbox" checked={form.enabled} style={{ accentColor: "#17863a" }} onChange={(e) => setForm({ ...form, enabled: e.target.checked })} />{t("按周期自动备份", "Back up on schedule")}</label></BtRow>
          </BtDialog>
        )}

        {ask && (
          <BtConfirm title={ask.title} danger busy={busy === "ask"} okText={ask.ok} onCancel={() => setAsk(null)} onOk={async () => { await ask.run(); setAsk(null); }}>
            <p>{ask.text}</p>
          </BtConfirm>
        )}
      </BtPage>
    </>
  );
}

export default function BtSiteBackups() {
  const { id } = useParams<{ id: string }>();
  return id ? <SiteBackups key={id} id={id} /> : null;
}
