// 宝塔式的「备份」页：备份列表（站点、数据库、数据卷）、备份计划、存储位置。
// 数据和操作走原版的 /api/backup-orchestrator、/api/sites/{id}/backups、/api/backup-destinations；
// 备份校验、恢复演练、合规报告、添加 S3/SFTP 存储留在原版页面。
import { useCallback, useEffect, useState, type ReactNode } from "react";
import { Link, Navigate } from "react-router-dom";
import { api } from "../../../api";
import { listAll } from "../../requests";
import { JobLog } from "./BtSiteBackups";
import { useAuth } from "../../../context/AuthContext";
import {
  BtActions, BtBtn, BtCard, BtConfirm, BtDialog, BtNotice, BtPage, BtRow, BtSearch, BtState, BtTable, BtTabs, BtToolbar,
  errText, localTime as when, useT, type BtColumn,
} from "../kit";

interface Row { id: string; kind: "site" | "database" | "volume"; resource_id: string | null; resource_name: string; filename: string; size_bytes: number; created_at: string; server_name: string; encrypted: boolean; uploaded: boolean }
interface Health { total_site_backups: number; total_db_backups: number; total_volume_backups: number; total_storage_bytes: number; last_24h_success: number; last_24h_failed: number; policies_active: number; policies_total: number }
interface Policy { id: string; name: string; backup_sites: boolean; backup_databases: boolean; backup_volumes: boolean; schedule: string; destination_id: string | null; retention_count: number; encrypt: boolean; verify_after_backup: boolean; enabled: boolean; drill_enabled: boolean; drill_schedule: string; last_run: string | null; last_status: string | null }
interface Destination { id: string; name: string; dtype: string }
interface Named { id: string; name?: string; domain?: string; engine?: string }

type PolicyForm = Omit<Policy, "id" | "last_run" | "last_status" | "destination_id"> & { destination_id: string };
const blankPolicy = (): PolicyForm => ({ name: "", schedule: "0 2 * * *", backup_sites: true, backup_databases: true, backup_volumes: false, destination_id: "", retention_count: 7, encrypt: false, verify_after_backup: false, enabled: true, drill_enabled: false, drill_schedule: "0 4 * * 0" });

const formOf = (p: Policy): PolicyForm => ({ name: p.name, schedule: p.schedule, backup_sites: p.backup_sites, backup_databases: p.backup_databases, backup_volumes: p.backup_volumes, destination_id: p.destination_id || "", retention_count: p.retention_count, encrypt: p.encrypt, verify_after_backup: p.verify_after_backup, enabled: p.enabled, drill_enabled: p.drill_enabled, drill_schedule: p.drill_schedule });
const bodyOf = (f: PolicyForm) => ({ ...f, name: f.name.trim(), destination_id: f.destination_id || null });

// 接口一次最多给 200 条
const PAGE = 200;
const LIMIT = 1000;
const size = (n: number) => (n >= 1 << 30 ? `${(n / (1 << 30)).toFixed(2)} GB` : n >= 1 << 20 ? `${(n / (1 << 20)).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);

function Check({ checked, onChange, children }: { checked: boolean; onChange: (v: boolean) => void; children: ReactNode }) {
  return (
    <label className="inline-flex items-center gap-2 cursor-pointer select-none">
      <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} style={{ accentColor: "#17863a" }} />
      {children}
    </label>
  );
}

function BackupPage() {
  const t = useT();
  const [tab, setTab] = useState("list");
  const [rows, setRows] = useState<Row[] | null>(null);
  const [total, setTotal] = useState(0);
  const [kind, setKind] = useState("");
  const [health, setHealth] = useState<Health | null>(null);
  const [policies, setPolicies] = useState<Policy[] | null>(null);
  const [dests, setDests] = useState<Destination[] | null>(null);
  const [sites, setSites] = useState<Named[]>([]);
  const [dbs, setDbs] = useState<Named[]>([]);
  const [search, setSearch] = useState("");
  const [error, setError] = useState("");
  const [ok, setOk] = useState("");
  const [busy, setBusy] = useState(false);
  const [making, setMaking] = useState<"site" | "database" | null>(null);
  const [target, setTarget] = useState("");
  const [restoring, setRestoring] = useState<Row | null>(null);
  const [job, setJob] = useState<{ id: string; name: string; done: boolean } | null>(null);
  const [removing, setRemoving] = useState<Row[] | null>(null);
  const [edit, setEdit] = useState<{ id: string | null; form: PolicyForm } | null>(null);
  const [removingPolicy, setRemovingPolicy] = useState<Policy | null>(null);

  const loadList = useCallback(async () => {
    try {
      const items: Row[] = [];
      let count = 0;
      for (let offset = 0; offset < LIMIT; offset += PAGE) {
        const d = await api.get<{ items: Row[]; total: number }>(`/backup-orchestrator/all?limit=${PAGE}&offset=${offset}${kind ? `&kind=${kind}` : ""}`);
        items.push(...(d.items || []));
        count = d.total || 0;
        if ((d.items || []).length < PAGE) break;
      }
      setRows(items);
      setTotal(count);
    } catch (err) {
      setRows([]);
      setError(errText(err));
    }
    api.get<Health>("/backup-orchestrator/health").then(setHealth).catch(() => {});
  }, [kind]);
  const loadPolicies = useCallback(() => api.get<Policy[]>("/backup-orchestrator/policies").then(setPolicies).catch((e) => { setPolicies([]); setError(errText(e)); }), []);
  const loadDests = useCallback(() => api.get<Destination[]>("/backup-destinations").then(setDests).catch(() => setDests([])), []);
  useEffect(() => {
    listAll<Named>("/sites").then(setSites).catch(() => {});
    listAll<Named>("/databases").then(setDbs).catch(() => {});
    void loadDests();
  }, [loadDests]);
  useEffect(() => {
    if (tab === "list") void loadList();
    if (tab === "policies") void loadPolicies();
  }, [tab, loadList, loadPolicies]);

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

  const kindName = (k: string) => (k === "site" ? t("网站", "Site") : k === "database" ? t("数据库", "Database") : t("数据卷", "Volume"));
  const restoreUrl = (r: Row) => (r.kind === "site" ? `/sites/${r.resource_id}/backups/${r.id}/restore` : r.kind === "database" ? `/backup-orchestrator/db-backups/${r.id}/restore` : `/backup-orchestrator/volume-backups/${r.id}/restore`);
  const deleteUrl = (r: Row) => (r.kind === "site" ? `/sites/${r.resource_id}/backups/${r.id}` : `/backup-orchestrator/db-backups/${r.id}`);
  const canRestore = (r: Row) => r.kind !== "site" || !!r.resource_id;
  const canDelete = (r: Row) => (r.kind === "site" && !!r.resource_id) || r.kind === "database";

  const q = search.trim().toLowerCase();
  const columns: BtColumn<Row>[] = [
    { key: "name", title: t("备份对象", "Resource"), sort: (r) => r.resource_name, render: (r) => <span className="font-medium text-dark-50">{r.resource_name}</span> },
    { key: "kind", title: t("类型", "Type"), sort: (r) => r.kind, render: (r) => kindName(r.kind) },
    { key: "file", title: t("文件名", "File"), render: (r) => <span className="font-mono">{r.filename}</span> },
    { key: "size", title: t("大小", "Size"), sort: (r) => r.size_bytes, render: (r) => size(r.size_bytes) },
    { key: "where", title: t("存放", "Stored"), render: (r) => <span>{r.uploaded ? t("本机 + 远端", "Local + remote") : t("本机", "Local")}{r.encrypted && <span className="ml-2 text-xs text-rust-400">{t("已加密", "Encrypted")}</span>}</span> },
    { key: "time", title: t("备份时间", "Created"), sort: (r) => r.created_at, render: (r) => when(r.created_at) },
    {
      key: "ops", title: t("操作", "Actions"), align: "right",
      render: (r) => <BtActions actions={[
        { label: t("恢复", "Restore"), disabled: !canRestore(r), onClick: () => setRestoring(r) },
        { label: t("删除", "Delete"), danger: true, disabled: !canDelete(r), title: canDelete(r) ? undefined : t("数据卷备份不能在面板里删除", "Volume backups cannot be deleted here"), onClick: () => setRemoving([r]) },
      ]} />,
    },
  ];
  const scope = (p: Policy) => [p.backup_sites && t("网站", "Sites"), p.backup_databases && t("数据库", "Databases"), p.backup_volumes && t("数据卷", "Volumes")].filter(Boolean).join("、") || "-";
  const destName = (id: string | null) => (id ? dests?.find((d) => d.id === id)?.name || t("（已不存在）", "(missing)") : t("仅本机", "Local only"));
  const policyColumns: BtColumn<Policy>[] = [
    { key: "name", title: t("计划名称", "Policy"), sort: (p) => p.name, render: (p) => <span className="font-medium text-dark-50">{p.name}</span> },
    {
      key: "status", title: t("状态", "Status"),
      render: (p) => <BtState on={p.enabled} onText={t("运行中", "Active")} offText={t("已暂停", "Paused")} title={p.enabled ? t("点击暂停", "Click to pause") : t("点击启用", "Click to resume")}
        onClick={() => { void act(() => api.put(`/backup-orchestrator/policies/${p.id}`, bodyOf({ ...formOf(p), enabled: !p.enabled })), p.enabled ? t(`${p.name} 已暂停`, `${p.name} paused`) : t(`${p.name} 已启用`, `${p.name} resumed`), loadPolicies); }} />,
    },
    { key: "scope", title: t("备份内容", "Scope"), render: scope },
    { key: "schedule", title: t("执行周期", "Schedule"), render: (p) => <span className="font-mono">{p.schedule}</span> },
    { key: "keep", title: t("保留份数", "Keep"), render: (p) => p.retention_count },
    { key: "dest", title: t("存储位置", "Destination"), render: (p) => destName(p.destination_id) },
    { key: "last", title: t("上次执行", "Last run"), render: (p) => (p.last_run ? <span>{when(p.last_run)} <span className={p.last_status === "success" ? "text-rust-400" : "text-danger-500"}>{p.last_status === "success" ? t("成功", "OK") : p.last_status || ""}</span></span> : t("尚未执行", "Never")) },
    {
      key: "ops", title: t("操作", "Actions"), align: "right",
      render: (p) => <BtActions actions={[
        { label: t("编辑", "Edit"), onClick: () => setEdit({ id: p.id, form: formOf(p) }) },
        { label: t("删除", "Delete"), danger: true, onClick: () => setRemovingPolicy(p) },
      ]} />,
    },
  ];
  const f = edit?.form;
  const setF = (patch: Partial<PolicyForm>) => edit && setEdit({ ...edit, form: { ...edit.form, ...patch } });
  const QUICK: [string, string][] = [[t("每天 2 点", "Daily 02:00"), "0 2 * * *"], [t("每 6 小时", "Every 6 hours"), "0 */6 * * *"], [t("每周日 3 点", "Sundays 03:00"), "0 3 * * 0"], [t("每月 1 号 3 点", "Monthly"), "0 3 1 * *"]];

  return (
    <BtPage>
      <BtTabs
        tabs={[
          { key: "list", label: t("备份列表", "Backups"), count: total || undefined },
          { key: "policies", label: t("备份计划", "Policies"), count: policies?.length },
          { key: "dests", label: t("存储位置", "Destinations"), count: dests?.length || undefined },
        ]}
        active={tab}
        onChange={(k) => { setSearch(""); setTab(k); }}
        right={<Link className="bt-link" to="/backup-orchestrator?view=orig" title={t("备份校验、恢复演练、合规报告、数据卷备份", "Verification, restore drills, reports, volume backups")}>{t("校验、演练与高级功能", "Verification & drills")}</Link>}
      />
      <BtCard>
        {error && <div className="mb-3"><BtNotice kind="error" onClose={() => setError("")}>{error}</BtNotice></div>}
        {ok && <div className="mb-3"><BtNotice kind="ok" onClose={() => setOk("")}>{ok}</BtNotice></div>}

        {job && (
          <div className="mb-9"><JobLog key={job.id} sseUrl={`/api/services/install/${job.id}/log`} title={job.done ? t(`恢复 ${job.name}：执行结束，结果见下方日志`, `Restoring ${job.name}: finished, see the log`) : t(`正在恢复 ${job.name}`, `Restoring ${job.name}`)}
            onDone={() => setJob((j) => (j ? { ...j, done: true } : j))} onClose={() => setJob(null)} /></div>
        )}
        {tab === "list" && (
          <>
            {health && (
              <dl className="bt-kv mb-4">
                <div><dt>{t("网站备份", "Site backups")}</dt><dd>{health.total_site_backups}</dd></div>
                <div><dt>{t("数据库备份", "Database backups")}</dt><dd>{health.total_db_backups}</dd></div>
                <div><dt>{t("占用空间", "Storage")}</dt><dd>{size(health.total_storage_bytes)}</dd></div>
                <div><dt>{t("24 小时内", "Last 24 hours")}</dt><dd>{t(`成功 ${health.last_24h_success}`, `${health.last_24h_success} ok`)}{health.last_24h_failed > 0 && <span className="ml-2 text-danger-500">{t(`失败 ${health.last_24h_failed}`, `${health.last_24h_failed} failed`)}</span>}</dd></div>
              </dl>
            )}
            <BtToolbar>
              <BtBtn kind="primary" onClick={() => { setTarget(sites[0]?.id || ""); setMaking("site"); }}>{t("备份网站", "Back up a site")}</BtBtn>
              <BtBtn onClick={() => { setTarget(dbs[0]?.id || ""); setMaking("database"); }}>{t("备份数据库", "Back up a database")}</BtBtn>
              <select className="bt-select" value={kind} onChange={(e) => { setRows(null); setKind(e.target.value); }} aria-label={t("备份类型", "Type")}>
                <option value="">{t("全部类型", "All types")}</option>
                <option value="site">{t("网站", "Sites")}</option>
                <option value="database">{t("数据库", "Databases")}</option>
                <option value="volume">{t("数据卷", "Volumes")}</option>
              </select>
              <span className="flex-1" />
              <BtSearch value={search} onChange={setSearch} placeholder={t("请输入对象或文件名", "Search backups")} />
              <BtBtn onClick={() => { setRows(null); void loadList(); }}>{t("刷新", "Refresh")}</BtBtn>
            </BtToolbar>
            <BtTable
              rows={(rows || []).filter((r) => !q || r.resource_name.toLowerCase().includes(q) || r.filename.toLowerCase().includes(q))}
              columns={columns}
              rowKey={(r) => `${r.kind}:${r.id}`}
              loading={rows === null}
              empty={t("还没有备份", "No backups yet")}
              batch={[{ key: "delete", label: t("删除备份", "Delete"), run: (list) => setRemoving(list.filter(canDelete)) }]}
            />
            {total > LIMIT && <ul className="bt-tips mt-3"><li>{t(`共 ${total} 份备份，这里只列出最近的 ${LIMIT} 份；更早的在原版页面里翻页查看。`, `${total} backups in total; the latest ${LIMIT} are listed here.`)}</li></ul>}
          </>
        )}

        {tab === "policies" && (
          <>
            <BtToolbar>
              <BtBtn kind="primary" onClick={() => setEdit({ id: null, form: blankPolicy() })}>{t("添加备份计划", "Add policy")}</BtBtn>
              <BtBtn disabled={busy} title={t("建一个每天 2 点备份全部网站和数据库、保留 7 份的计划", "Creates a nightly policy covering everything, keeping 7")} onClick={() => { void act(() => api.post("/backup-orchestrator/policies/protect-all"), t("已创建「全部保护」计划：每天 2 点，保留 7 份", "Protect-everything policy created"), loadPolicies); }}>{t("一键保护全部", "Protect everything")}</BtBtn>
              <span className="flex-1" />
              <BtBtn onClick={() => { setPolicies(null); void loadPolicies(); }}>{t("刷新", "Refresh")}</BtBtn>
            </BtToolbar>
            <BtTable rows={policies || []} columns={policyColumns} rowKey={(p) => p.id} loading={policies === null} empty={t("还没有备份计划。没有计划时，只有手动点的备份。", "No policies yet; only manual backups exist.")} />
            <ul className="bt-tips mt-3">
              <li>{t("执行周期是 cron 表达式：分 时 日 月 周。", "The schedule is a cron expression: minute hour day month weekday.")}</li>
              <li>{t("存储位置选「仅本机」时，服务器整机损坏备份也会一起丢；建议配一个远端存储或「异地备份」。", "Local-only backups are lost with the server; add a remote destination or use Off-site backup.")}</li>
            </ul>
          </>
        )}

        {tab === "dests" && (
          <>
            <BtToolbar>
              <Link className="bt-btn bt-btn-primary" to="/backup-orchestrator?view=orig&tab=destinations">{t("添加 S3 / SFTP 存储", "Add S3 / SFTP")}</Link>
              <Link className="bt-btn bt-btn-default" to="/plus/offsite">{t("异地备份（FTP、阿里云 OSS、NAS）", "Off-site (FTP, OSS, NAS)")}</Link>
              <span className="flex-1" />
              <BtBtn onClick={() => { setDests(null); void loadDests(); }}>{t("刷新", "Refresh")}</BtBtn>
            </BtToolbar>
            <div className="bt-table-wrap">
              <table className="bt-table">
                <thead><tr><th>{t("名称", "Name")}</th><th>{t("类型", "Type")}</th><th style={{ textAlign: "right" }}>{t("操作", "Actions")}</th></tr></thead>
                <tbody>
                  {(dests || []).map((d) => (
                    <tr key={d.id}><td className="font-medium text-dark-50">{d.name}</td><td>{d.dtype.toUpperCase()}</td>
                      <td style={{ textAlign: "right" }}>
                        <BtActions actions={[
                          { label: t("测试连接", "Test"), disabled: busy, onClick: () => { void act(async () => { const r = await api.post<{ ok: boolean; message?: string; warning?: string }>(`/backup-destinations/${d.id}/test`); if (!r.ok) throw new Error(r.warning || r.message || t("连接失败", "Connection failed")); }, t(`${d.name} 连接正常`, `${d.name} is reachable`), loadDests); } },
                          { label: t("编辑", "Edit"), to: "/backup-orchestrator?view=orig&tab=destinations" },
                        ]} />
                      </td></tr>
                  ))}
                  {(dests || []).length === 0 && <tr><td colSpan={3}><div className="bt-empty">{dests === null ? t("加载中…", "Loading…") : t("还没有远端存储，备份只存在本机", "No remote destinations; backups stay on this server")}</div></td></tr>}
                </tbody>
              </table>
            </div>
            <ul className="bt-tips mt-3"><li>{t("这里的存储给「备份计划」用（S3 兼容存储、SFTP）。FTP、阿里云 OSS、NAS 在「异地备份」里配置，它会把本机备份目录整个再存一份。", "These destinations are used by policies (S3-compatible, SFTP). FTP, Aliyun OSS and NAS are configured under Off-site backup.")}</li></ul>
          </>
        )}
      </BtCard>

      {making && (
        <BtDialog title={making === "site" ? t("备份网站", "Back up a site") : t("备份数据库", "Back up a database")} onClose={() => setMaking(null)} width={520}
          footer={
            <>
              <BtBtn onClick={() => setMaking(null)}>{t("取消", "Cancel")}</BtBtn>
              <BtBtn kind="primary" disabled={!target || busy} onClick={async () => {
                const fn = making === "site" ? () => api.post(`/sites/${target}/backups`) : () => api.post("/backup-orchestrator/db-backup", { database_id: target });
                if (await act(fn, t("备份已开始，稍后刷新列表。", "Backup started; refresh the list shortly."), loadList)) setMaking(null);
              }}>{busy ? t("备份中…", "Backing up…") : t("立即备份", "Back up now")}</BtBtn>
            </>
          }>
          {error && <div className="mb-4"><BtNotice kind="error">{error}</BtNotice></div>}
          <BtRow label={making === "site" ? t("网站", "Site") : t("数据库", "Database")} required>
            <select className="bt-select" value={target} onChange={(e) => setTarget(e.target.value)}>
              {(making === "site" ? sites : dbs).map((x) => <option key={x.id} value={x.id}>{x.domain || x.name}{x.engine ? `（${x.engine}）` : ""}</option>)}
              {(making === "site" ? sites : dbs).length === 0 && <option value="">{t("没有可备份的对象", "Nothing to back up")}</option>}
            </select>
          </BtRow>
        </BtDialog>
      )}

      {edit && f && (
        <BtDialog title={edit.id ? t("编辑备份计划", "Edit policy") : t("添加备份计划", "Add policy")} onClose={() => setEdit(null)} width={640}
          footer={
            <>
              <BtBtn onClick={() => setEdit(null)}>{t("取消", "Cancel")}</BtBtn>
              <BtBtn kind="primary" disabled={busy || !f.name.trim() || !f.schedule.trim() || !(f.backup_sites || f.backup_databases || f.backup_volumes)} onClick={async () => {
                const body = bodyOf(f);
                if (await act(() => (edit.id ? api.put(`/backup-orchestrator/policies/${edit.id}`, body) : api.post("/backup-orchestrator/policies", body)), t("备份计划已保存", "Policy saved"), loadPolicies)) setEdit(null);
              }}>{busy ? t("保存中…", "Saving…") : t("保存", "Save")}</BtBtn>
            </>
          }>
          {error && <div className="mb-4"><BtNotice kind="error">{error}</BtNotice></div>}
          <BtRow label={t("计划名称", "Name")} required><input className="bt-input" value={f.name} onChange={(e) => setF({ name: e.target.value })} autoFocus /></BtRow>
          <BtRow label={t("备份内容", "Scope")} required>
            <span className="flex flex-wrap gap-5 pt-1.5">
              <Check checked={f.backup_sites} onChange={(v) => setF({ backup_sites: v })}>{t("全部网站", "All sites")}</Check>
              <Check checked={f.backup_databases} onChange={(v) => setF({ backup_databases: v })}>{t("全部数据库", "All databases")}</Check>
              <Check checked={f.backup_volumes} onChange={(v) => setF({ backup_volumes: v })}>{t("Docker 数据卷", "Docker volumes")}</Check>
            </span>
          </BtRow>
          <BtRow label={t("执行周期", "Schedule")} required hint={t("cron 表达式：分 时 日 月 周", "Cron: minute hour day month weekday")}>
            <input className="bt-input font-mono" style={{ width: 220 }} value={f.schedule} onChange={(e) => setF({ schedule: e.target.value })} />
            <span className="flex flex-wrap gap-2">{QUICK.map(([label, expr]) => <button key={expr} type="button" className="bt-btn bt-btn-default" style={{ height: 26, padding: "0 10px", fontSize: 12 }} onClick={() => setF({ schedule: expr })}>{label}</button>)}</span>
          </BtRow>
          <BtRow label={t("保留份数", "Keep")} hint={t("每个对象保留最近几份，更早的自动删除", "Older backups of each resource are removed automatically")}>
            <input className="bt-input" style={{ width: 120 }} type="number" min={1} value={f.retention_count} onChange={(e) => setF({ retention_count: Math.max(1, +e.target.value || 1) })} />
          </BtRow>
          <BtRow label={t("存储位置", "Destination")}>
            <select className="bt-select" style={{ width: 260 }} value={f.destination_id} onChange={(e) => setF({ destination_id: e.target.value })}>
              <option value="">{t("仅本机", "Local only")}</option>
              {(dests || []).map((d) => <option key={d.id} value={d.id}>{d.name}（{d.dtype.toUpperCase()}）</option>)}
            </select>
          </BtRow>
          <BtRow label={t("选项", "Options")}>
            <span className="flex flex-wrap gap-5 pt-1.5">
              <Check checked={f.encrypt} onChange={(v) => setF({ encrypt: v })}>{t("加密备份文件", "Encrypt")}</Check>
              <Check checked={f.verify_after_backup} onChange={(v) => setF({ verify_after_backup: v })}>{t("备份后自动校验", "Verify after backup")}</Check>
              {edit.id && <Check checked={f.enabled} onChange={(v) => setF({ enabled: v })}>{t("启用", "Enabled")}</Check>}
            </span>
          </BtRow>
        </BtDialog>
      )}

      {restoring && (
        <BtConfirm title={t("恢复备份", "Restore backup")} danger busy={busy} okText={t("恢复", "Restore")} onCancel={() => setRestoring(null)}
          onOk={async () => {
            const r = restoring;
            setBusy(true);
            setError("");
            setOk("");
            try {
              const d = await api.post<{ restore_id?: string }>(restoreUrl(r));
              // 网站在后台恢复，成没成看日志；数据库和数据卷是恢复完才返回的
              if (d.restore_id) setJob({ id: d.restore_id, name: r.resource_name, done: false });
              else setOk(t(`${r.resource_name} 已从备份恢复`, `${r.resource_name} restored`));
            } catch (err) {
              setError(errText(err));
            } finally {
              setBusy(false);
              setRestoring(null);
            }
          }}>
          <p>{t(`确定用这份备份恢复${kindName(restoring.kind)}「${restoring.resource_name}」吗？它现在的内容会被备份里的内容覆盖，覆盖后不能撤销。`, `Restore ${restoring.resource_name} from this backup? Its current content is overwritten and this cannot be undone.`)}</p>
          <p className="mt-2 font-mono text-dark-200">{restoring.filename}　{when(restoring.created_at)}</p>
        </BtConfirm>
      )}
      {removing && (
        <BtConfirm title={t("删除备份", "Delete backups")} danger busy={busy} okText={t("删除", "Delete")} onCancel={() => setRemoving(null)}
          onOk={async () => {
            const list = removing;
            await act(async () => {
              const failed: string[] = [];
              for (const r of list) {
                try {
                  await api.delete(deleteUrl(r));
                } catch (err) {
                  failed.push(`${r.filename}：${errText(err)}`);
                }
              }
              if (failed.length) throw new Error(t(`${list.length - failed.length} 份已删除，${failed.length} 份失败 — ${failed.join("；")}`, `${list.length - failed.length} deleted, ${failed.length} failed — ${failed.join("; ")}`));
            }, t(`已删除 ${list.length} 份备份`, `Deleted ${list.length} backup(s)`), loadList);
            setRemoving(null);
          }}>
          {removing.length === 0 ? <p>{t("选中的都是数据卷备份，不能在面板里删除。", "Only volume backups were selected; they cannot be deleted here.")}</p> : (
            <>
              <p>{t(`确定删除下面 ${removing.length} 份备份吗？备份文件会被永久删除，不能恢复。`, `Delete ${removing.length} backup(s)? The files are removed permanently.`)}</p>
              <ul className="mt-2 font-mono text-dark-200" style={{ maxHeight: 180, overflow: "auto" }}>{removing.map((r) => <li key={r.id}>{r.resource_name} / {r.filename}</li>)}</ul>
            </>
          )}
        </BtConfirm>
      )}
      {removingPolicy && (
        <BtConfirm title={t("删除备份计划", "Delete policy")} danger busy={busy} okText={t("删除", "Delete")} onCancel={() => setRemovingPolicy(null)}
          onOk={async () => {
            const p = removingPolicy;
            await act(() => api.delete(`/backup-orchestrator/policies/${p.id}`), t(`计划 ${p.name} 已删除`, `Policy ${p.name} deleted`), loadPolicies);
            setRemovingPolicy(null);
          }}>
          <p>{t(`确定删除备份计划「${removingPolicy.name}」吗？以后不再按它自动备份；已经做好的备份不受影响。`, `Delete policy ${removingPolicy.name}? Scheduled backups stop; existing backups are kept.`)}</p>
        </BtConfirm>
      )}
    </BtPage>
  );
}

export default function BtBackup() {
  const { user } = useAuth();
  if (user && user.role !== "admin") return <Navigate to="/" replace />;
  return <BackupPage />;
}
