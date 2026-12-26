// 宝塔式的「分销商管理」页（管理员）：分销商表格、设为分销商、配额与品牌、分配服务器、取消代理。
// 数据和操作走原版的 /api/resellers。列表行没有品牌和磁盘字段，编辑前要再取一次详情。
import { useCallback, useEffect, useRef, useState } from "react";
import { Link, Navigate } from "react-router-dom";
import { api } from "../../../api";
import { useAuth } from "../../../context/AuthContext";
import {
  BtActions, BtBtn, BtCard, BtConfirm, BtDialog, BtNotice, BtPage, BtRow, BtSearch, BtTable, BtTabs, BtToolbar,
  errText, localTime, useT, type BtColumn,
} from "../kit";

interface Row { id: string; user_id: string; email: string; panel_name: string | null; max_users: number | null; max_sites: number | null; max_databases: number | null; used_users: number; used_sites: number; used_databases: number; created_at: string }
interface Profile { id: string; panel_name: string | null; max_users: number | null; max_sites: number | null; max_databases: number | null; max_disk_mb: number | null; max_email_accounts: number | null; logo_url: string | null; accent_color: string | null; hide_branding: boolean }
interface Alloc { id: string; server_id: string; server_name: string; created_at: string }
interface Account { id: string; email: string; role: string }
interface Ask { title: string; text: string[]; ok: string; run: () => Promise<string> }
type NumKey = "max_users" | "max_sites" | "max_databases" | "max_disk_mb" | "max_email_accounts";
interface Form { id: string | null; email: string; user_id: string; panel_name: string; logo_url: string; accent_color: string; hide_branding: boolean; nums: Record<NumKey, string>; had: Partial<Record<NumKey, boolean>> }

const rowKey = (r: Row) => r.id;
const allocKey = (a: Alloc) => a.server_id;
const blank = (): Form => ({ id: null, email: "", user_id: "", panel_name: "", logo_url: "", accent_color: "", hide_branding: false, nums: { max_users: "", max_sites: "", max_databases: "", max_disk_mb: "", max_email_accounts: "" }, had: {} });
const str = (n: number | null | undefined) => (n === null || n === undefined ? "" : String(n));
/** 空 = 不提交（添加时是不限，编辑时是保持原值）；后端的配额是 32 位整数 */
const num = (s: string) => (s.trim() === "" ? null : Number(s));
const numOk = (s: string) => s.trim() === "" || (/^\d+$/.test(s.trim()) && Number(s) <= 2147483647);

export default function BtResellers() {
  const t = useT();
  const { user } = useAuth();
  const isAdmin = user?.role === "admin";
  const [rows, setRows] = useState<Row[] | null>(null);
  const [loadError, setLoadError] = useState("");
  const [accounts, setAccounts] = useState<Account[] | null>(null);
  const [servers, setServers] = useState<{ id: string; name: string }[] | null>(null);
  const [search, setSearch] = useState("");
  const [error, setError] = useState("");
  const [ok, setOk] = useState("");
  const [busy, setBusy] = useState(false);
  const [form, setForm] = useState<Form | null>(null);
  const [owner, setOwner] = useState<Row | null>(null);
  const [allocs, setAllocs] = useState<Alloc[] | null>(null);
  const [pick, setPick] = useState("");
  const [ask, setAsk] = useState<Ask | null>(null);
  // 正在看哪个分销商的服务器；请求回来时已经换了或关了，结果就丢掉
  const viewing = useRef("");

  const load = useCallback(async () => {
    // 账号和节点只有添加、分配时才用到，读不到不影响列表
    api.get<Account[]>("/users").then(setAccounts).catch(() => setAccounts(null));
    api.get<{ id: string; name: string }[]>("/servers").then(setServers).catch(() => setServers(null));
    try {
      setRows(await api.get<Row[]>("/resellers"));
      setLoadError("");
    } catch (e) {
      setLoadError(errText(e));
    }
  }, []);
  useEffect(() => {
    if (isAdmin) void load();
  }, [isAdmin, load]);

  if (!user) return null;
  if (!isAdmin) return <Navigate to="/" replace />;

  const act = async (fn: () => Promise<string>) => {
    setBusy(true);
    setError("");
    setOk("");
    try {
      setOk(await fn());
      return true;
    } catch (e) {
      setError(errText(e));
      return false;
    } finally {
      setBusy(false);
    }
  };

  const loadAllocs = async (r: Row) => {
    const list = await api.get<Alloc[]>(`/resellers/${r.id}/servers`);
    if (viewing.current === r.id) setAllocs(list);
  };
  const openServers = (r: Row) => {
    viewing.current = r.id;
    setOwner(r);
    setAllocs(null);
    setPick("");
    setError("");
    setOk("");
    loadAllocs(r).catch((e) => { if (viewing.current === r.id) setError(errText(e)); });
  };
  const closeServers = () => {
    viewing.current = "";
    setOwner(null);
    setError("");
  };
  const allocate = async () => {
    if (!owner || !pick) return;
    const r = owner;
    await act(async () => {
      await api.post(`/resellers/${r.id}/servers`, { server_id: pick });
      setPick("");
      await loadAllocs(r);
      return t("服务器已分配", "Server allocated");
    });
  };

  const openEdit = (r: Row) => act(async () => {
    const d = await api.get<Profile>(`/resellers/${r.id}`);
    const keys = Object.keys(blank().nums) as NumKey[];
    setForm({
      id: d.id, email: r.email, user_id: "", panel_name: d.panel_name || "", logo_url: d.logo_url || "", accent_color: d.accent_color || "", hide_branding: d.hide_branding,
      nums: Object.fromEntries(keys.map((k) => [k, str(d[k])])) as Record<NumKey, string>,
      had: Object.fromEntries(keys.map((k) => [k, d[k] !== null])),
    });
    return "";
  });

  const valid = !!form && (!!form.id || !!form.user_id) && Object.values(form.nums).every(numOk);
  const save = async () => {
    if (!form || !valid || busy) return;
    const f = form;
    const done = await act(async () => {
      const quotas = { max_users: num(f.nums.max_users), max_sites: num(f.nums.max_sites), max_databases: num(f.nums.max_databases) };
      if (f.id) {
        // 编辑时三个文字项送空字符串表示清除，送 null 是保持原样；数字项没有清除的写法
        await api.put(`/resellers/${f.id}`, { ...quotas, max_disk_mb: num(f.nums.max_disk_mb), max_email_accounts: num(f.nums.max_email_accounts), panel_name: f.panel_name.trim(), logo_url: f.logo_url.trim(), accent_color: f.accent_color.trim(), hide_branding: f.hide_branding });
        return t("分销商设置已保存", "Reseller saved");
      }
      const made = await api.post<{ id: string; email: string }>("/resellers", { user_id: f.user_id, ...quotas, panel_name: f.panel_name.trim() || null, logo_url: f.logo_url.trim() || null, accent_color: f.accent_color.trim() || null, hide_branding: f.hide_branding });
      // 以前当过分销商的账号，后端会恢复旧的配额和品牌，不理会这次填的
      const p = await api.get<Profile>(`/resellers/${made.id}`).catch(() => null);
      if (p && (p.max_users !== quotas.max_users || p.max_sites !== quotas.max_sites || p.max_databases !== quotas.max_databases || (p.panel_name || "") !== f.panel_name.trim())) {
        return t(`${made.email} 已恢复为分销商。他以前当过分销商，用的是当时保存的配额和品牌，这次填的没有生效，请点「编辑」核对。`, `${made.email} is a reseller again with the quotas and branding stored earlier; what you just entered was not applied, so check it with Edit.`);
      }
      return t(`${made.email} 已设为分销商，记得给他分配服务器`, `${made.email} is now a reseller; allocate a server next`);
    });
    if (done) {
      setForm(null);
      void load();
    }
  };

  const askRemove = (r: Row) => setAsk({
    title: t("取消分销商", "Remove reseller"), ok: t("取消代理", "Remove"),
    text: [
      t(`确定取消「${r.email}」的分销商身份吗？他会变成普通用户，并退出所有设备。`, `Remove ${r.email} as a reseller? The account becomes an ordinary user and is signed out everywhere.`),
      t(`他的配额和品牌设置会删除，分配的服务器全部收回，${r.used_users} 个下级账号不再归他管，也不再受配额限制。账号和网站都不会删除。`, `Quotas and branding are deleted, allocated servers are withdrawn, and the ${r.used_users} sub-account(s) are released from the reseller and its quotas. No account or site is deleted.`),
      t("以后可以重新设为分销商，但配额、服务器和下级账号的归属不会自动恢复。", "You can promote the account again, but quotas, servers and sub-accounts do not come back by themselves."),
    ],
    run: async () => {
      await api.delete(`/resellers/${r.id}`);
      void load();
      return t(`${r.email} 不再是分销商`, `${r.email} is no longer a reseller`);
    },
  });
  const askTake = (r: Row, a: Alloc) => setAsk({
    title: t("收回服务器", "Withdraw server"), ok: t("收回", "Withdraw"),
    text: [t(`确定不再让「${r.email}」使用服务器「${a.server_name}」吗？他的下级账号不能再在上面新建网站；已经建好的网站不受影响。以后可以重新分配。`, `Withdraw ${a.server_name} from ${r.email}? Sub-accounts can no longer create sites there; existing sites are not affected. You can allocate it again.`)],
    run: async () => {
      // 地址里是分销商资料的 id 和服务器 id；分配记录里的 reseller_id 是用户 id，不能用
      await api.delete(`/resellers/${r.id}/servers/${a.server_id}`);
      await loadAllocs(r);
      return t("服务器已收回", "Server withdrawn");
    },
  });

  const quota = (used: number, max: number | null) => <span className={max !== null && used >= max ? "text-danger-500" : undefined}>{used} / {max === null ? t("不限", "∞") : max}</span>;
  const columns: BtColumn<Row>[] = [
    { key: "email", title: t("账号", "Account"), sort: (r) => r.email, render: (r) => <button type="button" className="bt-link font-medium" onClick={() => { void openEdit(r); }}>{r.email}</button> },
    { key: "name", title: t("面板名称", "Panel name"), sort: (r) => r.panel_name || "", render: (r) => r.panel_name || "-" },
    { key: "users", title: t("用户（已用 / 上限）", "Users (used / max)"), sort: (r) => r.used_users, render: (r) => quota(r.used_users, r.max_users) },
    { key: "sites", title: t("网站", "Sites"), sort: (r) => r.used_sites, render: (r) => quota(r.used_sites, r.max_sites) },
    { key: "dbs", title: t("数据库", "Databases"), sort: (r) => r.used_databases, render: (r) => quota(r.used_databases, r.max_databases) },
    { key: "created", title: t("设为代理时间", "Since"), sort: (r) => r.created_at, render: (r) => localTime(r.created_at) },
    {
      key: "ops", title: t("操作", "Actions"), align: "right",
      render: (r) => <BtActions actions={[
        { label: t("服务器", "Servers"), onClick: () => openServers(r) },
        { label: t("编辑", "Edit"), onClick: () => { void openEdit(r); } },
        { label: t("取消代理", "Remove"), danger: true, onClick: () => askRemove(r) },
      ]} />,
    },
  ];
  const allocColumns: BtColumn<Alloc>[] = [
    { key: "name", title: t("服务器", "Server"), sort: (a) => a.server_name, render: (a) => a.server_name },
    { key: "at", title: t("分配时间", "Allocated"), sort: (a) => a.created_at, render: (a) => localTime(a.created_at) },
    { key: "ops", title: t("操作", "Actions"), align: "right", render: (a) => <BtActions actions={[{ label: t("收回", "Withdraw"), danger: true, onClick: () => { if (owner) askTake(owner, a); } }]} /> },
  ];

  const all = rows || [];
  const q = search.trim().toLowerCase();
  const shown = all.filter((r) => !q || r.email.toLowerCase().includes(q) || (r.panel_name || "").toLowerCase().includes(q));
  // 后端拒绝管理员和已经是分销商的账号；停用中的账号设为代理会顺带解除停用，也不列出来
  const eligible = (accounts || []).filter((u) => u.role !== "admin" && u.role !== "suspended" && !all.some((r) => r.user_id === u.id));
  const free = (servers || []).filter((s) => !(allocs || []).some((a) => a.server_id === s.id));
  const notices = (
    <>
      {error && <div className="mb-3"><BtNotice kind="error" onClose={() => setError("")}>{error}</BtNotice></div>}
      {ok && <div className="mb-3"><BtNotice kind="ok" onClose={() => setOk("")}>{ok}</BtNotice></div>}
    </>
  );
  const numRow = (key: NumKey, label: string) => form && (
    <BtRow label={label} hint={!numOk(form.nums[key]) ? <span className="text-danger-500">{t("请填 0 或正整数", "Enter 0 or a positive whole number")}</span> : form.had[key] && !form.nums[key].trim() ? t("留空会保持原来的数值，这里不能改回不限。", "Left blank, the stored number stays; it cannot be reset to unlimited here.") : undefined}>
      <input className="bt-input" style={{ width: 160 }} inputMode="numeric" value={form.nums[key]} onChange={(e) => setForm({ ...form, nums: { ...form.nums, [key]: e.target.value } })} placeholder={t("不限", "Unlimited")} />
    </BtRow>
  );

  return (
    <BtPage>
      <BtTabs tabs={[{ key: "list", label: t("分销商列表", "Resellers"), count: rows ? all.length : undefined }]} active="list" onChange={() => {}}
        right={<><Link className="bt-link" to="/users">{t("用户管理", "Users")}</Link><Link className="bt-link" to="/resellers?view=orig">{t("原版页面", "Original page")}</Link></>} />
      <BtCard>
        {loadError && <div className="mb-3"><BtNotice kind="error">{t("分销商列表加载失败：", "Failed to load resellers: ")}{loadError}</BtNotice></div>}
        {!form && !owner && notices}
        <BtToolbar>
          <BtBtn kind="primary" onClick={() => { setError(""); setForm(blank()); }}>{t("添加分销商", "Add reseller")}</BtBtn>
          <span className="flex-1" />
          <BtSearch value={search} onChange={setSearch} placeholder={t("请输入账号或面板名称", "Search resellers")} />
          <BtBtn onClick={() => { void load(); }}>{t("刷新", "Refresh")}</BtBtn>
        </BtToolbar>
        <BtTable rows={shown} columns={columns} rowKey={rowKey} loading={rows === null && !loadError} empty={rows === null ? t("加载失败", "Failed to load") : t("没有分销商", "No resellers")} />
        <ul className="bt-tips mt-3">
          <li>{t("分销商可以给自己的客户开账号，客户的网站和数据库数量计入分销商的配额。", "A reseller opens accounts for its own customers; their sites and databases count against the reseller's quotas.")}</li>
          <li>{t("分销商的下级账号只能在分配给他的服务器上建网站，一台都没分配就建不了。", "Sub-accounts can only create sites on servers allocated here; with none allocated they cannot create any.")}</li>
          <li>{t("停用中的分销商不在这个列表里，在「用户管理」里启用后会重新出现。", "A suspended reseller is not listed; restore it under Users and it reappears.")}</li>
        </ul>
      </BtCard>

      {form && (
        <BtDialog title={form.id ? t(`编辑分销商：${form.email}`, `Edit reseller: ${form.email}`) : t("添加分销商", "Add reseller")} width={640} onClose={() => setForm(null)}
          footer={<><BtBtn onClick={() => setForm(null)}>{t("取消", "Cancel")}</BtBtn><BtBtn kind="primary" disabled={!valid || busy} onClick={() => { void save(); }}>{busy ? t("保存中…", "Saving…") : t("确定", "OK")}</BtBtn></>}>
          {error && <div className="mb-4"><BtNotice kind="error">{error}</BtNotice></div>}
          {!form.id && (
            <BtRow label={t("账号", "Account")} required hint={accounts === null ? <span className="text-danger-500">{t("账号列表读不到，请关掉后点「刷新」重试。", "The account list could not be read; close this and refresh.")}</span> : t("从已有账号里选。管理员、停用中的账号和已经是分销商的不在列表里；要新开账号请先到「用户管理」添加。", "Pick an existing account. Admins, suspended accounts and current resellers are not listed; add new accounts under Users first.")}>
              <select className="bt-select" value={form.user_id} onChange={(e) => setForm({ ...form, user_id: e.target.value })}>
                <option value="">{t("请选择账号", "Choose an account")}</option>
                {eligible.map((u) => <option key={u.id} value={u.id}>{u.email}</option>)}
              </select>
            </BtRow>
          )}
          {numRow("max_users", t("用户上限", "Max users"))}
          {numRow("max_sites", t("网站上限", "Max sites"))}
          {numRow("max_databases", t("数据库上限", "Max databases"))}
          {form.id && (
            <>
              {numRow("max_disk_mb", t("磁盘（MB）", "Disk (MB)"))}
              {numRow("max_email_accounts", t("邮箱账号", "Mail accounts"))}
              <BtRow label=""><span className="bt-row-hint">{t("磁盘和邮箱账号这两项目前只记录，面板还不会按它限制。", "Disk and mail quotas are only recorded; the panel does not enforce them yet.")}</span></BtRow>
            </>
          )}
          <BtRow label={t("面板名称", "Panel name")} hint={t("下面几项品牌设置显示给他的下级账号，分销商自己登录看到的还是全局设置。清空就是取消。", "This branding is shown to the reseller's sub-accounts; the reseller still sees the global one. Clear a field to remove it.")}><input className="bt-input" maxLength={100} value={form.panel_name} onChange={(e) => setForm({ ...form, panel_name: e.target.value })} /></BtRow>
          <BtRow label={t("图标地址", "Logo URL")}><input className="bt-input" type="url" value={form.logo_url} onChange={(e) => setForm({ ...form, logo_url: e.target.value })} placeholder="https://example.com/logo.svg" /></BtRow>
          <BtRow label={t("主题色", "Accent colour")}><input className="bt-input font-mono" style={{ width: 160 }} value={form.accent_color} onChange={(e) => setForm({ ...form, accent_color: e.target.value })} placeholder="#17863a" /></BtRow>
          <BtRow label={t("隐藏品牌", "Hide branding")}>
            <label className="inline-flex items-center gap-2 pt-1.5 cursor-pointer"><input type="checkbox" checked={form.hide_branding} onChange={(e) => setForm({ ...form, hide_branding: e.target.checked })} style={{ accentColor: "#17863a" }} />{t("不显示面板自带的品牌", "Hide the panel's own branding")}</label>
          </BtRow>
        </BtDialog>
      )}

      {owner && (
        <BtDialog title={t(`分配服务器：${owner.email}`, `Servers: ${owner.email}`)} width={680} onClose={closeServers}>
          {notices}
          <BtToolbar>
            <select className="bt-select" value={pick} onChange={(e) => setPick(e.target.value)} aria-label={t("选择服务器", "Server")} disabled={allocs === null}>
              <option value="">{servers === null ? t("服务器列表读不到", "Server list unavailable") : free.length ? t("请选择服务器", "Choose a server") : t("没有可分配的服务器", "Nothing left to allocate")}</option>
              {free.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
            </select>
            <BtBtn kind="primary" disabled={!pick || busy || allocs === null} onClick={() => { void allocate(); }}>{t("分配", "Allocate")}</BtBtn>
          </BtToolbar>
          <BtTable rows={allocs || []} columns={allocColumns} rowKey={allocKey} loading={allocs === null && !error} empty={allocs === null ? t("加载失败", "Failed to load") : t("还没有分配服务器，他的下级账号建不了网站", "No servers allocated; sub-accounts cannot create sites")} />
        </BtDialog>
      )}

      {ask && (
        <BtConfirm title={ask.title} danger busy={busy} okText={ask.ok} onCancel={() => setAsk(null)} onOk={async () => { await act(ask.run); setAsk(null); }}>
          {ask.text.map((line) => <p key={line} className="mb-2">{line}</p>)}
        </BtConfirm>
      )}
    </BtPage>
  );
}
