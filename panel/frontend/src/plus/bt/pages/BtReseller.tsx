// 宝塔式的分销商自用页：/reseller 是概况（配额、分到的服务器），/reseller/users 是我的用户。
// 两个地址共用这一个组件，切页签就是换地址。数据走原版的 /api/reseller/*，只含自己名下的内容。
import { useCallback, useEffect, useState } from "react";
import { Link, Navigate, useLocation, useNavigate } from "react-router-dom";
import { api } from "../../../api";
import { useAuth } from "../../../context/AuthContext";
import {
  BtActions, BtBtn, BtCard, BtConfirm, BtDialog, BtGauge, BtNotice, BtPage, BtRow, BtSearch, BtTable, BtTabs, BtToolbar,
  errText, localTime, useT, type BtColumn,
} from "../kit";
import { PwInput } from "./BtUsers";

interface Dash { panel_name: string | null; used_users: number; max_users: number | null; used_sites: number; max_sites: number | null; used_databases: number; max_databases: number | null; server_count: number }
interface Server { id: string; name: string; status: string; ip_address: string | null }
interface Row { id: string; email: string; role: string; created_at: string; site_count: number }

const serverKey = (s: Server) => s.id;
const rowKey = (r: Row) => r.id;

function ResellerPage() {
  const t = useT();
  const { user } = useAuth();
  const { pathname } = useLocation();
  const navigate = useNavigate();
  const isAdmin = user?.role === "admin";
  const tab = /^\/reseller\/users\/?$/.test(pathname) ? "users" : "overview";
  const [dash, setDash] = useState<Dash | null>(null);
  const [servers, setServers] = useState<Server[] | null>(null);
  const [rows, setRows] = useState<Row[] | null>(null);
  const [failed, setFailed] = useState({ dash: "", servers: "", users: "" });
  const [search, setSearch] = useState("");
  const [error, setError] = useState("");
  const [ok, setOk] = useState("");
  const [busy, setBusy] = useState(false);
  const [form, setForm] = useState<{ row: Row | null; email: string; password: string } | null>(null);
  const [removing, setRemoving] = useState<Row | null>(null);

  const load = useCallback(async () => {
    const [a, b, c] = await Promise.allSettled([api.get<Dash>("/reseller/dashboard"), api.get<Server[]>("/reseller/servers"), api.get<Row[]>("/reseller/users")]);
    if (a.status === "fulfilled") setDash(a.value);
    if (b.status === "fulfilled") setServers(b.value);
    if (c.status === "fulfilled") setRows(c.value);
    const why = (r: PromiseSettledResult<unknown>) => (r.status === "rejected" ? errText(r.reason) : "");
    setFailed({ dash: why(a), servers: why(b), users: why(c) });
  }, []);
  const ready = !!user && !isAdmin;
  useEffect(() => {
    if (ready) void load();
  }, [ready, load]);

  if (!user) return null;
  // 这两页只回答「我自己名下」的内容。管理员没有名下的租户，送去能用的那一页
  if (isAdmin) return <Navigate to={tab === "users" ? "/users" : "/resellers"} replace />;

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
      await load();
      setBusy(false);
    }
  };
  const valid = !!form && form.password.length >= 8 && (!!form.row || form.email.includes("@"));
  const save = async () => {
    if (!form || !valid || busy) return;
    const f = form;
    const done = await act(async () => {
      if (f.row) {
        await api.put(`/reseller/users/${f.row.id}`, { password: f.password });
        return t(`${f.row.email} 的密码已重置`, `Password of ${f.row.email} reset`);
      }
      await api.post("/reseller/users", { email: f.email.trim(), password: f.password });
      return t(`用户 ${f.email.trim()} 已添加`, `${f.email.trim()} added`);
    });
    if (done) setForm(null);
  };

  const serverColumns: BtColumn<Server>[] = [
    { key: "name", title: t("服务器", "Server"), sort: (s) => s.name, render: (s) => s.name },
    { key: "ip", title: "IP", render: (s) => <span className="font-mono">{s.ip_address || t("本机", "local")}</span> },
    { key: "status", title: t("状态", "Status"), sort: (s) => s.status, render: (s) => (s.status === "online" ? <span className="bt-state on">● {t("在线", "Online")}</span> : <span className="bt-state off">● {s.status === "offline" ? t("离线", "Offline") : s.status}</span>) },
  ];
  const columns: BtColumn<Row>[] = [
    { key: "email", title: t("邮箱", "Email"), sort: (r) => r.email, render: (r) => <span className="font-medium">{r.email}</span> },
    { key: "status", title: t("状态", "Status"), sort: (r) => r.role, render: (r) => (r.role === "suspended" ? <span className="bt-state off" title={t("被管理员停用，只有管理员能恢复", "Suspended by an administrator, who alone can restore it")}>{t("已停用", "Suspended")}</span> : r.role === "client" ? t("正常（客户，不能新建网站）", "Active (client, cannot create sites)") : t("正常", "Active")) },
    { key: "sites", title: t("网站数", "Sites"), sort: (r) => r.site_count, render: (r) => r.site_count },
    { key: "created", title: t("创建时间", "Created"), sort: (r) => r.created_at, render: (r) => localTime(r.created_at) },
    {
      key: "ops", title: t("操作", "Actions"), align: "right",
      render: (r) => <BtActions actions={[
        { label: t("重置密码", "Reset password"), onClick: () => { setError(""); setForm({ row: r, email: r.email, password: "" }); } },
        { label: t("删除", "Delete"), danger: true, onClick: () => { setError(""); setRemoving(r); } },
      ]} />,
    },
  ];
  const gauge = (label: string, used: number, max: number | null) => max === null
    ? <div className="bt-stat"><div className="text-sm text-dark-300">{label}</div><div className="bt-stat-num">{used}</div><div className="text-dark-300">{t("不限数量", "Unlimited")}</div></div>
    : <BtGauge label={label} pct={max ? (used / max) * 100 : 100} detail={`${used} / ${max}`} />;
  const q = search.trim().toLowerCase();
  const all = rows || [];
  const full = !!dash && dash.max_users !== null && dash.used_users >= dash.max_users;
  const fail = (what: string, text: string) => text && <div className="mb-3"><BtNotice kind="error">{what}{text}</BtNotice></div>;

  return (
    <BtPage>
      <BtTabs
        tabs={[{ key: "overview", label: t("代理概况", "Overview") }, { key: "users", label: t("我的用户", "My users"), count: rows ? all.length : undefined }]}
        active={tab}
        onChange={(k) => { setError(""); setOk(""); navigate(k === "users" ? "/reseller/users" : "/reseller"); }}
        right={<Link className="bt-link" to={`${pathname}?view=orig`}>{t("原版页面", "Original page")}</Link>} />

      {tab === "overview" && (
        <>
          <BtCard>
            {fail(t("概况加载失败：", "Failed to load the overview: "), failed.dash)}
            <h2 className="bt-section-title mb-4">{dash?.panel_name || t("配额使用", "Quotas")}</h2>
            {dash ? (
              <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                {gauge(t("用户", "Users"), dash.used_users, dash.max_users)}
                {gauge(t("网站", "Sites"), dash.used_sites, dash.max_sites)}
                {gauge(t("数据库", "Databases"), dash.used_databases, dash.max_databases)}
              </div>
            ) : !failed.dash && <div className="bt-empty">{t("加载中…", "Loading…")}</div>}
            <div className="flex flex-wrap gap-2 mt-4">
              <Link className="bt-btn bt-btn-primary" to="/reseller/users">{t("管理用户", "Manage users")}</Link>
              <Link className="bt-btn bt-btn-default" to="/sites">{t("查看网站", "View sites")}</Link>
              <BtBtn onClick={() => { void load(); }}>{t("刷新", "Refresh")}</BtBtn>
            </div>
          </BtCard>
          <BtCard>
            {fail(t("服务器列表加载失败：", "Failed to load servers: "), failed.servers)}
            <h2 className="bt-section-title mb-4">{t("分到的服务器", "Allocated servers")}{dash ? t(`（${dash.server_count} 台）`, ` (${dash.server_count})`) : ""}</h2>
            <BtTable rows={servers || []} columns={serverColumns} rowKey={serverKey} loading={servers === null && !failed.servers} empty={servers === null ? t("加载失败", "Failed to load") : t("还没有分到服务器，请联系管理员", "No servers allocated yet; contact your administrator")} />
            <ul className="bt-tips mt-3">
              <li>{t("你的用户只能在这些服务器上新建网站。配额和服务器由管理员调整。", "Your users can only create sites on these servers. Quotas and servers are set by the administrator.")}</li>
            </ul>
          </BtCard>
        </>
      )}

      {tab === "users" && (
        <BtCard>
          {fail(t("用户列表加载失败：", "Failed to load users: "), failed.users)}
          {error && !form && <div className="mb-3"><BtNotice kind="error" onClose={() => setError("")}>{error}</BtNotice></div>}
          {ok && <div className="mb-3"><BtNotice kind="ok" onClose={() => setOk("")}>{ok}</BtNotice></div>}
          <BtToolbar>
            <BtBtn kind="primary" disabled={full} title={full ? t("用户数已到上限，请联系管理员增加配额", "User quota reached; ask the administrator to raise it") : undefined} onClick={() => { setError(""); setForm({ row: null, email: "", password: "" }); }}>{t("添加用户", "Add user")}</BtBtn>
            {dash && <span className="text-dark-300">{t(`已用 ${dash.used_users} / ${dash.max_users ?? "不限"}`, `${dash.used_users} / ${dash.max_users ?? "unlimited"} used`)}</span>}
            <span className="flex-1" />
            <BtSearch value={search} onChange={setSearch} placeholder={t("请输入邮箱", "Search by email")} />
            <BtBtn onClick={() => { void load(); }}>{t("刷新", "Refresh")}</BtBtn>
          </BtToolbar>
          <BtTable rows={all.filter((r) => !q || r.email.toLowerCase().includes(q))} columns={columns} rowKey={rowKey} loading={rows === null && !failed.users} empty={rows === null ? t("加载失败", "Failed to load") : q ? t("没有符合条件的用户", "No matching users") : t("还没有用户，点「添加用户」开第一个", "No users yet; add the first one")} />
          <ul className="bt-tips mt-3">
            <li>{t("这里添加的都是普通用户，可以管理自己的网站和数据库，数量计入你的配额。", "Accounts added here are ordinary users; their sites and databases count against your quotas.")}</li>
          </ul>
        </BtCard>
      )}

      {form && (
        <BtDialog title={form.row ? t(`重置密码：${form.row.email}`, `Reset password: ${form.row.email}`) : t("添加用户", "Add user")} width={600} onClose={() => setForm(null)}
          footer={<><BtBtn onClick={() => setForm(null)}>{t("取消", "Cancel")}</BtBtn><BtBtn kind="primary" disabled={!valid || busy} onClick={() => { void save(); }}>{busy ? t("保存中…", "Saving…") : t("确定", "OK")}</BtBtn></>}>
          {error && <div className="mb-4"><BtNotice kind="error">{error}</BtNotice></div>}
          {!form.row && <BtRow label={t("邮箱", "Email")} required hint={t("对方用它登录。面板不会发通知邮件，请自己把账号和密码告诉对方。", "Used to log in. No mail is sent, so pass the credentials on yourself.")}><input className="bt-input" type="email" autoComplete="off" autoFocus value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} placeholder="user@example.com" /></BtRow>}
          <BtRow label={form.row ? t("新密码", "New password") : t("密码", "Password")} required hint={form.row ? t("重置后他会退出所有设备，账号的全部通行密钥和 API 密钥也会一起删除，用到这些密钥的脚本会失效。", "Signs the account out everywhere and deletes all its passkeys and API keys, so scripts using them stop working.") : t("保存后不能再查看，请先记下来。", "It cannot be viewed later; note it down first.")}>
            <PwInput autoFocus={!!form.row} value={form.password} onChange={(v) => setForm({ ...form, password: v })} />
          </BtRow>
        </BtDialog>
      )}

      {removing && (
        <BtConfirm title={t("删除用户", "Delete user")} danger busy={busy} okText={t("删除", "Delete")} onCancel={() => setRemoving(null)}
          onOk={async () => {
            const r = removing;
            await act(async () => { await api.delete(`/reseller/users/${r.id}`); return t(`用户 ${r.email} 已删除`, `${r.email} deleted`); });
            setRemoving(null);
          }}>
          <p className="mb-2">{t(`确定删除用户「${removing.email}」吗？面板里属于他的网站${removing.site_count ? `（${removing.site_count} 个）` : ""}、数据库、备份等记录会一起删除，不能恢复。`, `Delete ${removing.email}? The panel's records of their sites${removing.site_count ? ` (${removing.site_count})` : ""}, databases and backups go too. This cannot be undone.`)}</p>
          <p>{t("服务器上的网站文件和正在运行的服务不会被清理；要彻底清理，请先让他把网站删掉，再删账号。", "Files and running services on the server are not cleaned up; have the sites deleted first if you want them gone.")}</p>
        </BtConfirm>
      )}
    </BtPage>
  );
}

export default function BtReseller() {
  const { user } = useAuth();
  // 接口只给分销商和管理员用，其他角色直接回首页，不显示一串读取失败
  if (user && user.role !== "admin" && user.role !== "reseller") return <Navigate to="/" replace />;
  return <ResellerPage />;
}
