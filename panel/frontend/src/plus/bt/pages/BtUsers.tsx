// 宝塔式的「用户管理」页：账号表格、添加用户、改角色、停用、重置密码、重置两步验证、删除。
// 数据和操作走原版的 /api/users；分销商的配额和品牌在「分销商管理」页（/resellers）。
import { useCallback, useEffect, useState } from "react";
import { Link, Navigate } from "react-router-dom";
import { api } from "../../../api";
import { useAuth } from "../../../context/AuthContext";
import {
  BtActions, BtBtn, BtCard, BtConfirm, BtDialog, BtNotice, BtPage, BtRow, BtSearch, BtState, BtTable, BtTabs, BtToolbar,
  errText, localTime, useT, type BtColumn,
} from "../kit";

interface Row { id: string; email: string; role: string; created_at: string; site_count: number; totp_enabled: boolean }
interface Ask { title: string; text: string[]; ok: string; run: () => Promise<string> }
type Form =
  | { kind: "add"; email: string; password: string; role: string }
  | { kind: "role"; row: Row; role: string }
  | { kind: "password"; row: Row; password: string };

const rowKey = (r: Row) => r.id;

/** 给别人设密码用的输入框：默认遮住，可以显示出来核对，也可以随机生成。 */
export function PwInput({ value, onChange, autoFocus }: { value: string; onChange: (v: string) => void; autoFocus?: boolean }) {
  const t = useT();
  const [show, setShow] = useState(false);
  const make = () => {
    const chars = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789";
    onChange(Array.from(crypto.getRandomValues(new Uint32Array(16)), (n) => chars[n % chars.length]).join(""));
    setShow(true);
  };
  return (
    <span className="flex gap-2">
      <input className="bt-input font-mono" type={show ? "text" : "password"} autoComplete="new-password" autoFocus={autoFocus} value={value} onChange={(e) => onChange(e.target.value)} placeholder={t("至少 8 位", "At least 8 characters")} />
      <BtBtn onClick={() => setShow(!show)}>{show ? t("遮住", "Hide") : t("显示", "Show")}</BtBtn>
      <BtBtn onClick={make}>{t("随机生成", "Generate")}</BtBtn>
    </span>
  );
}

export default function BtUsers() {
  const t = useT();
  const { user } = useAuth();
  const isAdmin = user?.role === "admin";
  const [rows, setRows] = useState<Row[] | null>(null);
  const [loadError, setLoadError] = useState("");
  const [search, setSearch] = useState("");
  const [role, setRole] = useState("");
  const [error, setError] = useState("");
  const [ok, setOk] = useState("");
  const [busy, setBusy] = useState(false);
  const [form, setForm] = useState<Form | null>(null);
  const [ask, setAsk] = useState<Ask | null>(null);

  const load = useCallback(async () => {
    try {
      setRows(await api.get<Row[]>("/users"));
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
      await load();
      setBusy(false);
    }
  };
  const roleName = (r: string) => ({ admin: t("管理员", "Admin"), reseller: t("分销商", "Reseller"), user: t("普通用户", "User"), client: t("客户", "Client"), suspended: t("已停用", "Suspended") })[r] || r;
  const isSelf = (r: Row) => r.id === user.id;
  // 后端不让管理员动另一位管理员的账号（改角色、停用、重置密码、删除都是 403），只有重置两步验证例外
  const locked = (r: Row) => isSelf(r) || r.role === "admin";

  const valid = !form ? false : form.kind === "add" ? form.email.includes("@") && form.password.length >= 8 : form.kind === "password" ? form.password.length >= 8 && form.password.length <= 128 : form.role !== form.row.role;
  const save = async () => {
    if (!form || !valid || busy) return;
    const f = form;
    const done = await act(async () => {
      if (f.kind === "add") {
        await api.post("/users", { email: f.email.trim(), password: f.password, role: f.role });
        return t(`用户 ${f.email.trim()} 已添加`, `${f.email.trim()} added`);
      }
      if (f.kind === "role") {
        await api.put(`/users/${f.row.id}`, { role: f.role });
        return t(`${f.row.email} 的角色已改为${roleName(f.role)}，需要重新登录`, `${f.row.email} is now ${roleName(f.role)} and must log in again`);
      }
      await api.post(`/users/${f.row.id}/reset-password`, { password: f.password });
      return t(`${f.row.email} 的密码已重置`, `Password of ${f.row.email} reset`);
    });
    if (done) setForm(null);
  };

  const toggle = (r: Row) => api.post<{ suspended: boolean; role: string }>(`/users/${r.id}/toggle-suspend`);
  const askToggle = (r: Row) => {
    const off = r.role === "suspended";
    setAsk({
      title: off ? t("启用账号", "Restore account") : t("停用账号", "Suspend account"),
      ok: off ? t("启用", "Restore") : t("停用", "Suspend"),
      text: off
        ? [t(`确定启用「${r.email}」吗？会恢复停用前的角色，之后可以重新登录。`, `Restore ${r.email}? The role held before the suspension is given back.`)]
        : [t(`确定停用「${r.email}」吗？`, `Suspend ${r.email}?`), t("立即退出所有设备，不能登录，API 密钥也用不了。网站和数据都保留，网站继续正常访问；随时可以重新启用。", "Signed out everywhere, no login, API keys refused. Sites and data stay and sites keep serving; you can restore the account at any time.")],
      run: async () => {
        const d = await toggle(r);
        return d.suspended ? t(`${r.email} 已停用`, `${r.email} suspended`) : t(`${r.email} 已启用，角色为${roleName(d.role)}`, `${r.email} restored as ${roleName(d.role)}`);
      },
    });
  };
  /** 批量停用或启用：跳过自己、其他管理员和已经是目标状态的行，逐个执行，失败的写出原因 */
  const batchToggle = (picked: Row[], suspend: boolean) => {
    const list = picked.filter((r) => !locked(r) && (r.role === "suspended") !== suspend);
    if (list.length === 0) {
      setOk("");
      setError(t("勾选的账号里没有可以这样操作的（自己和其他管理员会跳过）", "None of the selected accounts qualify (you and other admins are skipped)"));
      return;
    }
    setAsk({
      title: suspend ? t("批量停用", "Suspend selected") : t("批量启用", "Restore selected"),
      ok: suspend ? t("停用", "Suspend") : t("启用", "Restore"),
      text: [
        t(`将${suspend ? "停用" : "启用"} ${list.length} 个账号：${list.map((r) => r.email).join("、")}`, `${suspend ? "Suspend" : "Restore"} ${list.length} account(s): ${list.map((r) => r.email).join(", ")}`),
        suspend ? t("停用后立即退出所有设备，不能登录；网站和数据保留，可以重新启用。", "They are signed out and cannot log in; sites and data stay, and they can be restored.") : t("恢复停用前的角色。", "Each gets back the role held before."),
      ],
      run: async () => {
        const failed: string[] = [];
        for (const r of list) await toggle(r).catch((e) => failed.push(`${r.email}: ${errText(e)}`));
        if (failed.length) throw new Error(t(`${list.length - failed.length} 个成功，${failed.length} 个失败：`, `${list.length - failed.length} done, ${failed.length} failed: `) + failed.join("; "));
        return t(`${list.length} 个账号已处理`, `${list.length} account(s) updated`);
      },
    });
  };
  const askReset2fa = (r: Row) => setAsk({
    title: t("重置两步验证", "Reset two-factor"), ok: t("重置", "Reset"),
    text: [
      t(`确定关闭「${r.email}」的两步验证吗？验证器绑定和剩余的恢复码都会清除，之后只凭密码就能登录，请让对方尽快重新绑定。`, `Turn off two-factor for ${r.email}? The enrolment and recovery codes are erased; the password alone will then sign in until they enrol again.`),
      t("同时会退出所有设备，并删除这个账号的全部通行密钥和 API 密钥，用到这些 API 密钥的脚本会失效。不能恢复。", "Every session is signed out and all passkeys and API keys of the account are deleted, so scripts using those keys stop working. This cannot be undone."),
      t("请先确认是本人提出的要求。", "Make sure the request really came from the account holder."),
    ],
    run: async () => {
      await api.post(`/users/${r.id}/reset-2fa`);
      return t(`${r.email} 的两步验证已重置`, `Two-factor of ${r.email} reset`);
    },
  });
  const askDelete = (r: Row) => setAsk({
    title: t("删除用户", "Delete user"), ok: t("删除", "Delete"),
    text: [
      t(`确定删除用户「${r.email}」吗？面板里属于他的网站${r.site_count ? `（${r.site_count} 个）` : ""}、数据库、备份、监控、密钥等记录会一起删除，不能恢复。`, `Delete ${r.email}? The panel's records of their sites${r.site_count ? ` (${r.site_count})` : ""}, databases, backups, monitors and secrets go too. This cannot be undone.`),
      t("服务器上的网站文件和正在运行的服务不会被清理。要保留网站，请先在网站设置里转移给别人；要彻底清理，请先删除网站。", "Files and running services on the server are not cleaned up. Transfer the sites first to keep them, or delete the sites first to clean up."),
      t("他名下登记的服务器节点会转到你名下。", "Server nodes registered under the account are handed to you."),
      ...(r.role === "reseller" ? [t("他是分销商：下级账号会保留，但不再属于任何分销商。", "This is a reseller: sub-accounts stay but no longer belong to any reseller.")] : []),
    ],
    run: async () => {
      const d = await api.delete<{ reassigned_servers?: string[] }>(`/users/${r.id}`);
      const moved = d.reassigned_servers || [];
      return t(`用户 ${r.email} 已删除`, `${r.email} deleted`) + (moved.length ? t(`，节点 ${moved.join("、")} 已转到你名下`, `; nodes now yours: ${moved.join(", ")}`) : "");
    },
  });

  const columns: BtColumn<Row>[] = [
    { key: "email", title: t("邮箱", "Email"), sort: (r) => r.email, render: (r) => <span className="inline-flex items-center gap-2"><span className="font-medium">{r.email}</span>{isSelf(r) && <span className="bt-tag">{t("当前账号", "You")}</span>}</span> },
    { key: "role", title: t("角色", "Role"), sort: (r) => r.role, render: (r) => r.role === "reseller" ? <Link className="bt-link" to="/resellers" title={t("配额、品牌和服务器在分销商管理里设置", "Quotas, branding and servers are managed under Resellers")}>{roleName(r.role)}</Link> : r.role === "suspended" ? "-" : roleName(r.role) },
    { key: "status", title: t("状态", "Status"), sort: (r) => (r.role === "suspended" ? 1 : 0), render: (r) => <BtState on={r.role !== "suspended"} onText={t("正常", "Active")} offText={t("已停用", "Suspended")} onClick={locked(r) ? undefined : () => askToggle(r)} title={t("点击切换", "Click to toggle")} /> },
    { key: "2fa", title: t("两步验证", "Two-factor"), sort: (r) => (r.totp_enabled ? 1 : 0), render: (r) => (r.totp_enabled ? t("已开启", "On") : <span className="text-dark-300">{t("未开启", "Off")}</span>) },
    { key: "sites", title: t("网站数", "Sites"), sort: (r) => r.site_count, render: (r) => r.site_count },
    { key: "created", title: t("创建时间", "Created"), sort: (r) => r.created_at, render: (r) => localTime(r.created_at) },
    {
      key: "ops", title: t("操作", "Actions"), align: "right",
      render: (r) => {
        const reset = r.totp_enabled && !isSelf(r) ? [{ label: t("重置两步验证", "Reset 2FA"), onClick: () => askReset2fa(r) }] : [];
        if (isSelf(r)) return <BtActions actions={[{ label: t("我的账号", "My account"), to: "/account" }]} />;
        if (r.role === "admin") return reset.length ? <BtActions actions={reset} /> : <span className="text-dark-300" title={t("管理员之间不能互相修改", "Administrators cannot modify each other")}>-</span>;
        return <BtActions actions={[
          // 分销商不能在这里改角色：这个接口只写角色，不管分销商资料，会留下没有主人的配额记录
          ...(r.role === "reseller" ? [{ label: t("代理设置", "Reseller"), to: "/resellers" }] : [{ label: t("改角色", "Role"), onClick: () => { setError(""); setForm({ kind: "role", row: r, role: r.role === "suspended" ? "user" : r.role }); } }]),
          { label: t("重置密码", "Password"), onClick: () => { setError(""); setForm({ kind: "password", row: r, password: "" }); } },
          ...reset,
          { label: t("删除", "Delete"), danger: true, onClick: () => askDelete(r) },
        ]} />;
      },
    },
  ];

  const q = search.trim().toLowerCase();
  const all = rows || [];
  const shown = all.filter((r) => (!role || r.role === role) && (!q || r.email.toLowerCase().includes(q)));
  const roleSelect = (value: string, set: (v: string) => void) => (
    <select className="bt-select" value={value} onChange={(e) => set(e.target.value)} aria-label={t("角色", "Role")}>
      {["user", "client", "admin"].map((r) => <option key={r} value={r}>{roleName(r)}</option>)}
    </select>
  );
  const roleHint = t("管理员：全部权限。普通用户：管理自己的网站。客户：只能管理转移给他的网站，不能新建。", "Admin: full access. User: manages own sites. Client: only sites transferred to it, cannot create any.");

  return (
    <BtPage>
      <BtTabs tabs={[{ key: "users", label: t("用户列表", "Users"), count: rows ? all.length : undefined }]} active="users" onChange={() => {}}
        right={<><Link className="bt-link" to="/resellers">{t("分销商管理", "Resellers")}</Link><Link className="bt-link" to="/users?view=orig">{t("原版页面", "Original page")}</Link></>} />
      <BtCard>
        {loadError && <div className="mb-3"><BtNotice kind="error">{t("用户列表加载失败：", "Failed to load users: ")}{loadError}</BtNotice></div>}
        {error && !form && <div className="mb-3"><BtNotice kind="error" onClose={() => setError("")}>{error}</BtNotice></div>}
        {ok && <div className="mb-3"><BtNotice kind="ok" onClose={() => setOk("")}>{ok}</BtNotice></div>}
        <BtToolbar>
          <BtBtn kind="primary" onClick={() => { setError(""); setForm({ kind: "add", email: "", password: "", role: "user" }); }}>{t("添加用户", "Add user")}</BtBtn>
          <span className="flex-1" />
          <select className="bt-select" value={role} onChange={(e) => setRole(e.target.value)} aria-label={t("按角色筛选", "Filter by role")}>
            <option value="">{t("全部角色", "All roles")}</option>
            {["admin", "reseller", "user", "client", "suspended"].map((r) => <option key={r} value={r}>{roleName(r)}</option>)}
          </select>
          <BtSearch value={search} onChange={setSearch} placeholder={t("请输入邮箱", "Search by email")} />
          <BtBtn onClick={() => { void load(); }}>{t("刷新", "Refresh")}</BtBtn>
        </BtToolbar>
        <BtTable rows={shown} columns={columns} rowKey={rowKey} loading={rows === null && !loadError} empty={rows === null ? t("加载失败", "Failed to load") : t("没有符合条件的用户", "No matching users")}
          batch={[
            { key: "suspend", label: t("停用", "Suspend"), run: (p) => batchToggle(p, true) },
            { key: "restore", label: t("启用", "Restore"), run: (p) => batchToggle(p, false) },
          ]} />
        <ul className="bt-tips mt-3">
          <li>{roleHint}</li>
          <li>{t("要让一个账号成为分销商：先在这里添加，再到「分销商管理」里把他设为分销商并填配额。", "To make a reseller, add the account here, then promote it under Resellers with its quotas.")}</li>
          <li>{t("自己的密码和两步验证在「我的账号」里改；管理员之间不能互相改角色、停用、重置密码或删除，只能重置两步验证。", "Change your own password and two-factor under My account. Administrators cannot modify each other, except to reset two-factor.")}</li>
        </ul>
      </BtCard>

      {form && (
        <BtDialog width={600} onClose={() => setForm(null)}
          title={form.kind === "add" ? t("添加用户", "Add user") : form.kind === "role" ? t(`修改角色：${form.row.email}`, `Change role: ${form.row.email}`) : t(`重置密码：${form.row.email}`, `Reset password: ${form.row.email}`)}
          footer={<><BtBtn onClick={() => setForm(null)}>{t("取消", "Cancel")}</BtBtn><BtBtn kind="primary" disabled={!valid || busy} onClick={() => { void save(); }}>{busy ? t("保存中…", "Saving…") : t("确定", "OK")}</BtBtn></>}>
          {error && <div className="mb-4"><BtNotice kind="error">{error}</BtNotice></div>}
          {form.kind === "add" && (
            <>
              <BtRow label={t("邮箱", "Email")} required hint={t("登录时用。面板配置了发信邮箱的话，会给他发一封开通通知，里面不含密码。", "Used to log in. A welcome mail without the password is sent if SMTP is set up.")}><input className="bt-input" type="email" autoComplete="off" autoFocus value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} placeholder="user@example.com" /></BtRow>
              <BtRow label={t("密码", "Password")} required hint={t("保存后不能再查看，请先记下来交给对方。", "It cannot be viewed later; note it down first.")}><PwInput value={form.password} onChange={(v) => setForm({ ...form, password: v })} /></BtRow>
              <BtRow label={t("角色", "Role")} hint={roleHint}><span>{roleSelect(form.role, (v) => setForm({ ...form, role: v }))}</span></BtRow>
            </>
          )}
          {form.kind === "role" && (
            <BtRow label={t("角色", "Role")} hint={<>{roleHint}<br />{form.row.role === "suspended" ? t("这个账号现在是停用状态：在这里定角色会同时解除停用。一般用「启用」就行，它会恢复原来的角色；只有提示原角色丢失时才需要这样做。如果他停用前是分销商，请用「启用」。", "The account is suspended: setting a role here also lifts the suspension. Prefer Restore, which gives back the previous role; use this only when that role was lost. Always use Restore for a former reseller.") : t("改完立即生效，他会退出所有设备，需要重新登录。", "Takes effect at once; the account is signed out everywhere.")}</>}>
              <span>{roleSelect(form.role, (v) => setForm({ ...form, role: v }))}</span>
            </BtRow>
          )}
          {form.kind === "password" && (
            <BtRow label={t("新密码", "New password")} required hint={t("重置后他会退出所有设备，账号的全部通行密钥和 API 密钥也会一起删除，用到这些密钥的脚本会失效。8 到 128 位。", "Signs the account out everywhere and deletes all its passkeys and API keys, so scripts using them stop working. 8 to 128 characters.")}>
              <PwInput autoFocus value={form.password} onChange={(v) => setForm({ ...form, password: v })} />
            </BtRow>
          )}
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
