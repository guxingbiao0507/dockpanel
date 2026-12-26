// 宝塔式的「我的账号」页，所有角色可用：两步验证、通行密钥、登录密码、登录会话、API 密钥、导出我的数据。
// 一行一项，具体内容在弹窗里。接口都只作用于当前登录的账号；全员下线在「面板设置」里。
import { useCallback, useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { api, ApiError } from "../../../api";
import { useAuth } from "../../../context/AuthContext";
import {
  BtActions, BtBtn, BtCard, BtConfirm, BtDialog, BtNotice, BtPage, BtRow, BtTable, BtTabs, BtToolbar,
  errText, localTime, useT, type BtColumn,
} from "../kit";

interface TwoFa { enabled: boolean; enforced?: boolean; recovery_codes_remaining?: number }
interface Passkey { id: string; name: string; created_at: string; uvCapable: boolean }
interface Session { id: string; ip_address: string | null; user_agent: string | null; created_at: string; last_seen_at: string; is_current: boolean }
interface ApiKey { id: string; name: string; key_prefix: string; last_used_at: string | null; created_at: string }
interface Ask { title: string; text: string[]; ok: string; run: () => Promise<string> }
interface Reauth { methods: string[]; provider?: string; wrong: boolean }
interface CreateOptions { challenge: string; user: { id: string; name: string; displayName: string }; excludeCredentials?: { id: string; type: string }[]; [key: string]: unknown }
type Dialog = "setup" | "disable" | "renew" | "codes" | "passkeys" | "addkey" | "password" | "sessions" | "apikeys" | null;

const idKey = (r: { id: string }) => r.id;
// 恢复码比验证器的 6 位码长：现在是 16 位，早期版本发的是 8 位，都还有效
const codeReady = (v: string) => v.length === 6 || v.length === 8 || v.length === 16;
const cleanCode = (v: string) => v.replace(/[^0-9a-fA-F]/g, "").toLowerCase().slice(0, 16);

const fromB64 = (s: string) => {
  const raw = atob((s + "=".repeat((4 - (s.length % 4)) % 4)).replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from(raw, (c) => c.charCodeAt(0)).buffer;
};
const toB64 = (buf: ArrayBuffer) => btoa(Array.from(new Uint8Array(buf), (n) => String.fromCharCode(n)).join("")).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

/** 登记通行密钥：向后端要参数 → 浏览器弹出系统对话框 → 把结果交回后端。流程和原版卡片一致。 */
async function registerPasskey(name: string, proof: { current_password?: string; code?: string }): Promise<void> {
  const { publicKey: o } = await api.post<{ publicKey: CreateOptions }>("/auth/passkey/register/begin", proof);
  const publicKey = {
    ...o,
    challenge: fromB64(o.challenge),
    user: { ...o.user, id: fromB64(o.user.id) },
    excludeCredentials: o.excludeCredentials?.map((c) => ({ ...c, id: fromB64(c.id) })),
  } as unknown as PublicKeyCredentialCreationOptions;
  const cred = (await navigator.credentials.create({ publicKey })) as PublicKeyCredential;
  const res = cred.response as AuthenticatorAttestationResponse;
  await api.post("/auth/passkey/register/complete", {
    id: cred.id,
    rawId: toB64(cred.rawId),
    response: { attestationObject: toB64(res.attestationObject), clientDataJson: toB64(res.clientDataJSON) },
    name,
    transports: typeof res.getTransports === "function" ? res.getTransports() : undefined,
  });
}

export default function BtAccount() {
  const t = useT();
  const { user } = useAuth();
  const [twofa, setTwofa] = useState<TwoFa | null>(null);
  const [passkeys, setPasskeys] = useState<Passkey[] | null>(null);
  const [sessions, setSessions] = useState<Session[] | null>(null);
  const [keys, setKeys] = useState<ApiKey[] | null>(null);
  const [failed, setFailed] = useState({ twofa: "", passkeys: "", sessions: "", keys: "" });
  const [dialog, setDialog] = useState<Dialog>(null);
  const [error, setError] = useState("");
  const [ok, setOk] = useState("");
  const [busy, setBusy] = useState(false);
  const [ask, setAsk] = useState<Ask | null>(null);
  const [setup, setSetup] = useState<{ secret: string; qr_svg: string } | null>(null);
  const [code, setCode] = useState("");
  const [codes, setCodes] = useState<string[]>([]);
  const [pw, setPw] = useState({ current: "", next: "", again: "" });
  const [name, setName] = useState("");
  const [rename, setRename] = useState<{ id: string; name: string } | null>(null);
  const [reauth, setReauth] = useState<Reauth | null>(null);
  const [proof, setProof] = useState({ password: "", code: "" });
  const [newKey, setNewKey] = useState("");
  const [canPasskey] = useState(() => !!window.PublicKeyCredential);

  const load = useCallback(async () => {
    const [a, b, c, d] = await Promise.allSettled([
      api.get<TwoFa>("/auth/2fa/status"),
      api.get<{ passkeys: Passkey[] }>("/auth/passkeys"),
      api.get<{ sessions: Session[] }>("/auth/sessions"),
      api.get<ApiKey[]>("/api-keys"),
    ]);
    if (a.status === "fulfilled") setTwofa(a.value);
    if (b.status === "fulfilled") setPasskeys(b.value.passkeys || []);
    if (c.status === "fulfilled") setSessions(c.value.sessions);
    if (d.status === "fulfilled") setKeys(d.value);
    const why = (r: PromiseSettledResult<unknown>) => (r.status === "rejected" ? errText(r.reason) : "");
    setFailed({ twofa: why(a), passkeys: why(b), sessions: why(c), keys: why(d) });
  }, []);
  const uid = user?.id;
  useEffect(() => {
    if (uid) void load();
  }, [uid, load]);

  if (!user) return null;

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
  /** 打开或关掉弹窗时，把里面填过的密码、验证码和绑定密钥都清掉 */
  const show = (d: Dialog, keep = false) => {
    if (!keep) {
      setError("");
      setOk("");
    }
    setCode("");
    setSetup(null);
    setPw({ current: "", next: "", again: "" });
    setProof({ password: "", code: "" });
    setReauth(null);
    setRename(null);
    setNewKey("");
    setName("");
    setDialog(d);
  };
  const copy = (text: string, done: string) => act(async () => {
    if (!navigator.clipboard) throw new Error(t("浏览器不允许复制（面板不是用 HTTPS 打开的），请手动选中复制", "The browser blocks copying (the panel is not on HTTPS); select and copy by hand"));
    await navigator.clipboard.writeText(text);
    return done;
  });

  /* 两步验证 */
  const startSetup = () => {
    show(null);
    void act(async () => {
      const s = await api.post<{ secret: string; qr_svg: string }>("/auth/2fa/setup");
      setSetup(s);
      setDialog("setup");
      return "";
    });
  };
  const giveCodes = (list: string[], done: string) => {
    show("codes");
    setCodes(list);
    setOk(done);
    void load();
  };
  const enable = async () => {
    if (code.length !== 6 || busy) return;
    const r: { codes?: string[] } = {};
    if (await act(async () => { r.codes = (await api.post<{ recovery_codes: string[] }>("/auth/2fa/enable", { code })).recovery_codes; return ""; })) giveCodes(r.codes || [], t("两步验证已开启", "Two-factor enabled"));
  };
  const renew = async () => {
    if (!codeReady(code) || busy) return;
    const r: { codes?: string[] } = {};
    if (await act(async () => { r.codes = (await api.post<{ recovery_codes: string[] }>("/auth/2fa/recovery-codes", { code })).recovery_codes; return ""; })) giveCodes(r.codes || [], t("新的恢复码已生成，旧的全部作废", "New recovery codes issued; the old set no longer works"));
  };
  const disable = async () => {
    if (!codeReady(code) || busy) return;
    if (await act(async () => { await api.post("/auth/2fa/disable", { code }); return t("两步验证已关闭", "Two-factor disabled"); })) {
      setCodes([]);
      show(null, true);
      void load();
    }
  };

  /* 登录密码 */
  const pwOk = !!pw.current && pw.next.length >= 8 && pw.next === pw.again;
  const changePw = async () => {
    if (!pwOk || busy) return;
    if (await act(async () => {
      await api.post("/auth/change-password", { current_password: pw.current, new_password: pw.next });
      return t("密码已修改，其他设备已退出，通行密钥和 API 密钥已清空", "Password changed; other devices signed out, passkeys and API keys removed");
    })) {
      show(null, true);
      void load();
    }
  };

  /* 通行密钥 */
  const addPasskey = async () => {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      await registerPasskey(name.trim() || t("我的通行密钥", "My passkey"), { current_password: proof.password || undefined, code: proof.code || undefined });
      show("passkeys");
      setOk(t("通行密钥已添加", "Passkey added"));
      void load();
    } catch (e) {
      if (e instanceof ApiError && e.code === "reauth_required") {
        // 不算出错：后端在说明这个账号能用什么证明身份，填好后再点一次就会带上
        const b = (e.body ?? {}) as { methods?: string[]; provider?: string | null };
        setReauth({ methods: b.methods ?? [], provider: b.provider ?? undefined, wrong: !!(proof.password || proof.code) });
      } else if (e instanceof DOMException && e.name === "NotAllowedError") {
        setError(t("没有完成：已取消或等待超时", "Not completed: cancelled or timed out"));
      } else if (e instanceof DOMException && e.name === "InvalidStateError") {
        setError(t("这个设备已经登记过了", "This authenticator is already registered"));
      } else {
        setError(errText(e));
      }
    } finally {
      setBusy(false);
    }
  };
  const saveName = async (p: Passkey) => {
    const next = rename?.name.trim();
    if (!next || next === p.name) {
      setRename(null);
      return;
    }
    if (await act(async () => { await api.put(`/auth/passkeys/${p.id}`, { name: next }); await load(); return t("已改名", "Renamed"); })) setRename(null);
  };

  const createKey = () => act(async () => {
    const r = await api.post<{ key: string }>("/api-keys", { name: name.trim() || "API Key" });
    setNewKey(r.key);
    setName("");
    await load();
    return "";
  });
  const exportData = () => act(async () => {
    const d = await api.get<Record<string, unknown>>("/auth/export-my-data");
    const url = URL.createObjectURL(new Blob([JSON.stringify(d, null, 2)], { type: "application/json" }));
    const a = document.createElement("a");
    a.href = url;
    a.download = "my-account-data.json";
    a.click();
    URL.revokeObjectURL(url);
    return t("数据已导出", "Data exported");
  });

  const passkeyColumns: BtColumn<Passkey>[] = [
    {
      key: "name", title: t("名称", "Name"), sort: (p) => p.name,
      render: (p) => rename?.id === p.id ? (
        <span className="inline-flex items-center gap-2">
          <input className="bt-input" style={{ width: 160 }} autoFocus maxLength={80} value={rename.name} onChange={(e) => setRename({ id: p.id, name: e.target.value })} onKeyDown={(e) => { if (e.key === "Enter") void saveName(p); if (e.key === "Escape") { e.stopPropagation(); setRename(null); } }} aria-label={t("名称", "Name")} />
          <BtActions actions={[{ label: t("保存", "Save"), disabled: busy, onClick: () => { void saveName(p); } }, { label: t("取消", "Cancel"), onClick: () => setRename(null) }]} />
        </span>
      ) : p.name,
    },
    { key: "uv", title: t("验证方式", "Verification"), render: (p) => (p.uvCapable ? <span className="bt-tag" title={t("登录时要输 PIN、按指纹或刷脸，相当于完整的两步验证", "Needs a PIN, fingerprint or face to sign in; counts as a full second factor")}>{t("验证本人", "Verified")}</span> : <span className="text-dark-300" title={t("只要拿着设备就能登录。想更安全，请删除后换一个支持 PIN 或指纹的重新登记", "Signs in on possession alone. For stronger protection, register one that supports a PIN or biometrics")}>{t("只验证持有", "Possession only")}</span>) },
    { key: "at", title: t("添加时间", "Added"), sort: (p) => p.created_at, render: (p) => localTime(p.created_at) },
    {
      key: "ops", title: t("操作", "Actions"), align: "right",
      render: (p) => <BtActions actions={[
        { label: t("改名", "Rename"), onClick: () => setRename({ id: p.id, name: p.name }) },
        { label: t("删除", "Delete"), danger: true, onClick: () => setAsk({
          title: t("删除通行密钥", "Delete passkey"), ok: t("删除", "Delete"),
          text: [t(`确定删除通行密钥「${p.name}」吗？之后不能再用它登录，不能恢复，要用时需要重新登记。`, `Delete the passkey ${p.name}? It can no longer sign in; register it again if you need it.`)],
          run: async () => { await api.delete(`/auth/passkeys/${p.id}`); await load(); return t("通行密钥已删除", "Passkey deleted"); },
        }) },
      ]} />,
    },
  ];
  const sessionColumns: BtColumn<Session>[] = [
    { key: "ip", title: "IP", sort: (s) => s.ip_address || "", render: (s) => <span className="inline-flex items-center gap-2"><span className="font-mono">{s.ip_address || t("未知", "unknown")}</span>{s.is_current && <span className="bt-tag">{t("本机", "This device")}</span>}</span> },
    { key: "ua", title: t("浏览器", "Client"), render: (s) => <span className="inline-block max-w-72 truncate align-bottom" title={s.user_agent || undefined}>{s.user_agent || t("未知", "unknown")}</span> },
    { key: "in", title: t("登录时间", "Signed in"), sort: (s) => s.created_at, render: (s) => localTime(s.created_at) },
    { key: "seen", title: t("最近活动", "Last seen"), sort: (s) => s.last_seen_at, render: (s) => localTime(s.last_seen_at) },
    {
      key: "ops", title: t("操作", "Actions"), align: "right",
      render: (s) => (s.is_current ? "-" : <BtActions actions={[{ label: t("下线", "Sign out"), danger: true, onClick: () => setAsk({
        title: t("让设备下线", "Sign out device"), ok: t("下线", "Sign out"),
        text: [t(`确定让 ${s.ip_address || "未知地址"} 上的登录立即失效吗？那台设备需要重新登录。`, `End the session from ${s.ip_address || "an unknown address"} now? That device has to log in again.`), t("如果不是你本人登录的，请接着修改密码。", "If it was not you, change your password next.")],
        run: async () => { await api.delete(`/auth/sessions/${s.id}`); await load(); return t("已下线", "Signed out"); },
      }) }]} />),
    },
  ];
  const keyColumns: BtColumn<ApiKey>[] = [
    { key: "name", title: t("名称", "Name"), sort: (k) => k.name, render: (k) => k.name },
    { key: "prefix", title: t("密钥开头", "Prefix"), render: (k) => <span className="font-mono">{k.key_prefix}…</span> },
    { key: "used", title: t("最近使用", "Last used"), sort: (k) => k.last_used_at || "", render: (k) => (k.last_used_at ? localTime(k.last_used_at) : t("没用过", "Never")) },
    { key: "at", title: t("生成时间", "Issued"), sort: (k) => k.created_at, render: (k) => localTime(k.created_at) },
    {
      key: "ops", title: t("操作", "Actions"), align: "right",
      render: (k) => <BtActions actions={[
        { label: t("更换", "Rotate"), onClick: () => setAsk({
          title: t("更换 API 密钥", "Rotate API key"), ok: t("更换", "Rotate"),
          text: [t(`确定更换「${k.name}」吗？旧密钥立即失效，正在用它的脚本和工具要换成新密钥才能继续用。`, `Rotate ${k.name}? The old key stops working at once; scripts and tools using it need the new one.`)],
          run: async () => { const r = await api.post<{ key: string }>(`/api-keys/${k.id}/rotate`); setNewKey(r.key); await load(); return ""; },
        }) },
        { label: t("删除", "Delete"), danger: true, onClick: () => setAsk({
          title: t("删除 API 密钥", "Delete API key"), ok: t("删除", "Delete"),
          text: [t(`确定删除「${k.name}」吗？密钥立即失效，不能恢复，正在用它的脚本和工具会连不上面板。`, `Delete ${k.name}? It stops working at once and cannot be restored; scripts and tools using it lose access.`)],
          run: async () => { await api.delete(`/api-keys/${k.id}`); await load(); return t("API 密钥已删除", "API key deleted"); },
        }) },
      ]} />,
    },
  ];

  const role = { admin: t("管理员", "Admin"), reseller: t("分销商", "Reseller"), user: t("普通用户", "User"), client: t("客户", "Client") }[user.role] || user.role;
  const left = twofa?.recovery_codes_remaining;
  const leftText = left === undefined ? "" : left === 0
    ? t("恢复码已用完。如果验证器丢了，只能找管理员重置，请现在就重新生成一组。", "No recovery codes left. If you lose the authenticator only an administrator can help; issue a new set now.")
    : t(`还剩 ${left} 个恢复码。`, `${left} recovery code(s) left.`);
  /** 一项的数值：读取失败写出原因，不显示成 0 */
  const count = (list: unknown[] | null, why: string, text: (n: number) => string) => (list ? text(list.length) : why ? <span className="text-danger-500">{t("读取失败：", "Failed to load: ")}{why}</span> : t("加载中…", "Loading…"));
  const notices = (
    <>
      {error && <div className="mb-3"><BtNotice kind="error" onClose={() => setError("")}>{error}</BtNotice></div>}
      {ok && <div className="mb-3"><BtNotice kind="ok" onClose={() => setOk("")}>{ok}</BtNotice></div>}
    </>
  );
  const line = "flex flex-wrap items-center gap-3";
  const codeInput = (onEnter: () => void) => (
    <input className="bt-input font-mono" style={{ width: 220 }} autoFocus autoCapitalize="none" autoCorrect="off" autoComplete="one-time-code" spellCheck={false} value={code} onChange={(e) => setCode(cleanCode(e.target.value))} onKeyDown={(e) => { if (e.key === "Enter") onEnter(); }} placeholder={t("6 位验证码或恢复码", "6-digit or recovery code")} aria-label={t("验证码或恢复码", "Code or recovery code")} />
  );
  const codeHint = t("验证器里的 6 位数字，或者一个没用过的恢复码。同一个验证码只能用一次，刚用过的请等下一个。", "The 6 digits from your authenticator, or an unused recovery code. Each code works once, so wait for the next one if you just used it.");

  return (
    <BtPage>
      <BtTabs tabs={[{ key: "account", label: t("我的账号", "My account") }]} active="account" onChange={() => {}}
        right={<Link className="bt-link" to="/account?view=orig">{t("原版页面", "Original page")}</Link>} />
      <BtCard className="bt-form">
        {!dialog && notices}
        {twofa?.enforced && !twofa.enabled && <div className="mb-3"><BtNotice kind="info">{t("管理员要求所有账号开启两步验证，请尽快设置。", "The administrator requires two-factor on every account; please set it up.")}</BtNotice></div>}
        <section className="bt-section">
          <h2 className="bt-section-title mb-4">{t("账号与登录", "Sign-in")}</h2>
          <div style={{ maxWidth: 860 }}>
            <BtRow label={t("当前账号", "Account")}><span className="pt-1.5 inline-flex items-center gap-2">{user.email}<span className="bt-tag">{role}</span></span></BtRow>
            <BtRow label={t("登录密码", "Password")}><span className={line}><span>{t("已隐藏", "Hidden")}</span><BtBtn onClick={() => show("password")}>{t("修改密码", "Change password")}</BtBtn></span></BtRow>
            <BtRow label={t("两步验证", "Two-factor")} hint={twofa?.enabled ? <span className={left === 0 ? "text-danger-500" : undefined}>{leftText}</span> : t("开启后，用密码登录时还要输入手机验证器里的 6 位数字。", "Password logins also ask for the 6 digits from an authenticator app.")}>
              {twofa ? (
                <span className={line}>
                  <span className={`bt-state ${twofa.enabled ? "on" : "off"}`}>● {twofa.enabled ? t("已开启", "On") : t("未开启", "Off")}</span>
                  {twofa.enabled ? (
                    <>
                      <BtBtn onClick={() => show("renew")}>{t("重新生成恢复码", "New recovery codes")}</BtBtn>
                      {codes.length > 0 && <BtBtn onClick={() => show("codes")}>{t("再看一次刚才的恢复码", "Show the codes again")}</BtBtn>}
                      <BtBtn kind="danger" onClick={() => show("disable")}>{t("关闭", "Turn off")}</BtBtn>
                    </>
                  ) : <BtBtn kind="primary" disabled={busy} onClick={startSetup}>{t("开启", "Turn on")}</BtBtn>}
                </span>
              ) : <span className="pt-1.5">{count(null, failed.twofa, () => "")}</span>}
            </BtRow>
            <BtRow label={t("通行密钥", "Passkeys")} hint={t("用指纹、面容、PIN 或安全钥匙直接登录，不用输密码，也不会再问两步验证。", "Sign in with a fingerprint, face, PIN or security key; no password or two-factor prompt.")}>
              <span className={line}><span>{count(passkeys, failed.passkeys, (n) => t(`${n} 个`, `${n}`))}</span><BtBtn onClick={() => show("passkeys")}>{t("管理", "Manage")}</BtBtn></span>
            </BtRow>
            <BtRow label={t("登录会话", "Sessions")} hint={t("正在登录这个账号的设备。", "Devices signed in to this account.")}>
              <span className={line}><span>{count(sessions, failed.sessions, (n) => t(`${n} 台设备`, `${n} device(s)`))}</span><BtBtn onClick={() => show("sessions")}>{t("查看", "View")}</BtBtn></span>
            </BtRow>
          </div>
        </section>
        <section className="bt-section">
          <h2 className="bt-section-title mb-4">{t("接口与数据", "API & data")}</h2>
          <div style={{ maxWidth: 860 }}>
            <BtRow label={t("API 密钥", "API keys")} hint={t("给脚本、命令行工具和 MCP 用，权限和你的账号一样，请当成密码保管。", "For scripts, the CLI and MCP. Same access as your account; treat them like passwords.")}>
              <span className={line}><span>{count(keys, failed.keys, (n) => t(`${n} 个`, `${n}`))}</span><BtBtn onClick={() => show("apikeys")}>{t("管理", "Manage")}</BtBtn></span>
            </BtRow>
            <BtRow label={t("我的数据", "My data")} hint={t("账号信息、网站列表、最近 100 条操作、登录会话和通行密钥名称，不含密码和密钥，导出为 JSON 文件。", "Account details, site list, the last 100 actions, sessions and passkey names as JSON; no passwords or keys.")}>
              <span className={line}><BtBtn disabled={busy} onClick={() => { void exportData(); }}>{t("导出", "Export")}</BtBtn></span>
            </BtRow>
          </div>
        </section>
      </BtCard>

      {dialog === "setup" && setup && (
        <BtDialog title={t("开启两步验证", "Turn on two-factor")} width={560} onClose={() => show(null)}
          footer={<><BtBtn onClick={() => show(null)}>{t("取消", "Cancel")}</BtBtn><BtBtn kind="primary" disabled={code.length !== 6 || busy} onClick={() => { void enable(); }}>{busy ? t("验证中…", "Checking…") : t("验证并开启", "Verify & turn on")}</BtBtn></>}>
          {notices}
          <BtRow label={t("扫码", "Scan")} hint={t("用手机上的验证器扫描，例如 Google Authenticator、Microsoft Authenticator、1Password。", "Scan with an authenticator such as Google Authenticator, Microsoft Authenticator or 1Password.")}>
            {/* 二维码当图片显示，SVG 里就算带脚本也不会执行 */}
            <img src={`data:image/svg+xml;base64,${btoa(unescape(encodeURIComponent(setup.qr_svg)))}`} alt={t("两步验证二维码", "Two-factor QR code")} width={200} height={200} />
          </BtRow>
          <BtRow label={t("手动输入", "Manual entry")} hint={t("扫不了码时，把这串密钥填进验证器。不要给别人看。", "Type this key into the app if you cannot scan. Keep it private.")}><span className="font-mono break-all pt-1.5">{setup.secret}</span></BtRow>
          <BtRow label={t("验证码", "Code")} required><input className="bt-input font-mono" style={{ width: 160 }} autoFocus inputMode="numeric" autoComplete="one-time-code" value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, "").slice(0, 6))} onKeyDown={(e) => { if (e.key === "Enter") void enable(); }} placeholder={t("6 位数字", "6 digits")} /></BtRow>
        </BtDialog>
      )}

      {dialog === "renew" && (
        <BtDialog title={t("重新生成恢复码", "New recovery codes")} width={520} onClose={() => show(null)}
          footer={<><BtBtn onClick={() => show(null)}>{t("取消", "Cancel")}</BtBtn><BtBtn kind="primary" disabled={!codeReady(code) || busy} onClick={() => { void renew(); }}>{busy ? t("处理中…", "Working…") : t("重新生成", "Issue new codes")}</BtBtn></>}>
          {notices}
          <p className="mb-4 leading-6">{t("会生成一组新的恢复码，以前的立即全部作废。验证器不用重新绑定。", "Issues a new set; every earlier code stops working at once. Your authenticator stays enrolled.")}</p>
          <BtRow label={t("验证码", "Code")} required hint={codeHint}>{codeInput(() => { void renew(); })}</BtRow>
        </BtDialog>
      )}

      {dialog === "disable" && (
        <BtDialog title={t("关闭两步验证", "Turn off two-factor")} width={520} onClose={() => show(null)}
          footer={<><BtBtn onClick={() => show(null)}>{t("取消", "Cancel")}</BtBtn><BtBtn kind="danger" disabled={!codeReady(code) || busy} onClick={() => { void disable(); }}>{busy ? t("处理中…", "Working…") : t("关闭两步验证", "Turn off")}</BtBtn></>}>
          {notices}
          <p className="mb-4 leading-6">{t("关闭后只凭密码就能登录，验证器绑定和全部恢复码都会作废；以后再开启需要重新扫码。验证器丢了的，可以用恢复码关闭，再重新绑定。", "The password alone will then sign in. The enrolment and all recovery codes are erased, and turning it on again means scanning a new code. If you lost the authenticator, use a recovery code here and enrol again.")}</p>
          <BtRow label={t("验证码", "Code")} required hint={codeHint}>{codeInput(() => { void disable(); })}</BtRow>
        </BtDialog>
      )}

      {dialog === "codes" && (
        <BtDialog title={t("保存恢复码", "Save your recovery codes")} width={560} onClose={() => show(null)}
          footer={<><BtBtn onClick={() => { void copy(codes.join("\n"), t("恢复码已复制", "Codes copied")); }}>{t("复制全部", "Copy all")}</BtBtn><BtBtn kind="primary" onClick={() => show(null)}>{t("我已保存", "I saved them")}</BtBtn></>}>
          {notices}
          <pre className="bt-pre">{codes.join("\n")}</pre>
          <ul className="bt-tips mt-3">
            <li>{t("手机丢了、验证器用不了时，用恢复码代替验证码登录，每个只能用一次。", "If your phone is lost, use one of these instead of a code; each works once.")}</li>
            <li>{t("离开或刷新这个页面后就不能再查看了，请现在保存到安全的地方。", "They cannot be viewed again once you leave or reload this page. Store them somewhere safe now.")}</li>
          </ul>
        </BtDialog>
      )}

      {dialog === "password" && (
        <BtDialog title={t("修改密码", "Change password")} width={560} onClose={() => show(null)}
          footer={<><BtBtn onClick={() => show(null)}>{t("取消", "Cancel")}</BtBtn><BtBtn kind="primary" disabled={!pwOk || busy} onClick={() => { void changePw(); }}>{busy ? t("保存中…", "Saving…") : t("修改密码", "Change password")}</BtBtn></>}>
          {notices}
          <BtRow label={t("当前密码", "Current")} required><input className="bt-input" type="password" autoFocus autoComplete="current-password" value={pw.current} onChange={(e) => setPw({ ...pw, current: e.target.value })} /></BtRow>
          <BtRow label={t("新密码", "New")} required hint={t("至少 8 位。", "At least 8 characters.")}><input className="bt-input" type="password" autoComplete="new-password" value={pw.next} onChange={(e) => setPw({ ...pw, next: e.target.value })} /></BtRow>
          <BtRow label={t("再输一次", "Repeat")} required hint={pw.again && pw.again !== pw.next ? <span className="text-danger-500">{t("两次输入的不一样", "The two do not match")}</span> : undefined}><input className="bt-input" type="password" autoComplete="new-password" value={pw.again} onChange={(e) => setPw({ ...pw, again: e.target.value })} onKeyDown={(e) => { if (e.key === "Enter") void changePw(); }} /></BtRow>
          <ul className="bt-tips">
            <li>{t("改完后其他设备全部退出，当前这台不受影响。", "Every other device is signed out; this one stays signed in.")}</li>
            <li className="text-danger-500">{t(`你的全部通行密钥${passkeys?.length ? `（${passkeys.length} 个）` : ""}和 API 密钥${keys?.length ? `（${keys.length} 个）` : ""}会一起删除，用到它们的脚本会失效，需要重新添加。不能恢复。`, `All your passkeys${passkeys?.length ? ` (${passkeys.length})` : ""} and API keys${keys?.length ? ` (${keys.length})` : ""} are deleted as well; scripts using them stop working and you have to add them again. This cannot be undone.`)}</li>
            <li>{t("用第三方账号登录、没有设过密码的，不能在这里改。", "Accounts that sign in through an identity provider have no password to change here.")}</li>
          </ul>
        </BtDialog>
      )}

      {(dialog === "passkeys" || dialog === "addkey") && (
        <BtDialog title={t("通行密钥", "Passkeys")} width={760} onClose={() => show(null)}>
          {dialog === "passkeys" && notices}
          {failed.passkeys && <div className="mb-3"><BtNotice kind="error">{t("读取失败：", "Failed to load: ")}{failed.passkeys}</BtNotice></div>}
          {!canPasskey && <div className="mb-3"><BtNotice kind="info">{window.isSecureContext ? t("这个浏览器不支持通行密钥。", "This browser does not support passkeys.") : t("通行密钥要用 HTTPS 加域名打开面板才能添加。", "Passkeys need the panel to be opened over HTTPS with a domain name.")}</BtNotice></div>}
          <BtToolbar>
            <BtBtn kind="primary" disabled={!canPasskey || passkeys === null || passkeys.length >= 10} title={passkeys && passkeys.length >= 10 ? t("每个账号最多 10 个", "10 per account at most") : undefined} onClick={() => show("addkey")}>{t("添加通行密钥", "Add passkey")}</BtBtn>
          </BtToolbar>
          <BtTable rows={passkeys || []} columns={passkeyColumns} rowKey={idKey} loading={passkeys === null && !failed.passkeys} empty={passkeys === null ? t("加载失败", "Failed to load") : t("还没有通行密钥", "No passkeys")} />
        </BtDialog>
      )}

      {dialog === "addkey" && (
        <BtDialog title={t("添加通行密钥", "Add passkey")} width={540} onClose={() => show("passkeys")}
          footer={<><BtBtn onClick={() => show("passkeys")}>{t("取消", "Cancel")}</BtBtn>{!reauth?.methods.includes("oauth") && <BtBtn kind="primary" disabled={busy || (!!reauth && !proof.password && !codeReady(proof.code))} onClick={() => { void addPasskey(); }}>{busy ? t("等待设备确认…", "Waiting for the device…") : t("添加", "Add")}</BtBtn>}</>}>
          {error && <div className="mb-3"><BtNotice kind="error" onClose={() => setError("")}>{error}</BtNotice></div>}
          <BtRow label={t("名称", "Name")} hint={t("方便以后认出是哪台设备，例如「办公室电脑」。", "Something to recognise the device by, such as Office laptop.")}><input className="bt-input" autoFocus maxLength={80} value={name} onChange={(e) => setName(e.target.value)} placeholder={t("我的通行密钥", "My passkey")} /></BtRow>
          {reauth && (
            <>
              <div className="mb-4">
                <BtNotice kind={reauth.wrong ? "error" : "info"}>
                  {reauth.wrong ? t("密码或验证码不对，请重新填写。", "Wrong password or code; try again.")
                    : reauth.methods.includes("oauth") ? t("为了安全，添加前请用第三方账号重新登录一次，登录后会回到这个页面。", "For security, sign in again with your identity provider first; you come back to this page afterwards.")
                      : reauth.methods.length > 1 ? t("添加前请确认是你本人：填当前密码，或者填验证码，二选一。", "Confirm it is you: enter either your password or a code.")
                        : t("添加前请先确认是你本人。", "Confirm it is you first.")}
                </BtNotice>
              </div>
              {reauth.methods.includes("password") && <BtRow label={t("当前密码", "Password")}><input className="bt-input" type="password" autoComplete="current-password" value={proof.password} onChange={(e) => setProof({ ...proof, password: e.target.value })} onKeyDown={(e) => { if (e.key === "Enter" && proof.password) void addPasskey(); }} /></BtRow>}
              {reauth.methods.includes("totp") && <BtRow label={t("验证码", "Code")} hint={codeHint}><input className="bt-input font-mono" style={{ width: 220 }} autoCapitalize="none" autoCorrect="off" autoComplete="one-time-code" spellCheck={false} value={proof.code} onChange={(e) => setProof({ ...proof, code: cleanCode(e.target.value) })} /></BtRow>}
              {reauth.methods.includes("oauth") && (
                <BtRow label="">
                  <BtBtn kind="primary" onClick={() => {
                    // 第三方登录回来会落在首页，AuthContext 看到这个标记再送回本页
                    sessionStorage.setItem("dp:passkey-return", "1");
                    window.location.href = `/api/auth/oauth/${encodeURIComponent(reauth.provider ?? "")}`;
                  }}>{t("重新登录", "Sign in again")}{reauth.provider ? `（${reauth.provider}）` : ""}</BtBtn>
                </BtRow>
              )}
            </>
          )}
        </BtDialog>
      )}

      {dialog === "sessions" && (
        <BtDialog title={t("登录会话", "Sessions")} width={900} onClose={() => show(null)}>
          {notices}
          {failed.sessions && <div className="mb-3"><BtNotice kind="error">{t("读取失败：", "Failed to load: ")}{failed.sessions}</BtNotice></div>}
          <BtToolbar><BtBtn onClick={() => { void load(); }}>{t("刷新", "Refresh")}</BtBtn></BtToolbar>
          <BtTable rows={sessions || []} columns={sessionColumns} rowKey={idKey} loading={sessions === null && !failed.sessions} empty={sessions === null ? t("加载失败", "Failed to load") : t("没有会话记录", "No sessions recorded")} />
          <ul className="bt-tips mt-3"><li>{t("看到不认识的设备：先让它下线，再修改密码。", "If you do not recognise a device, sign it out and then change your password.")}</li></ul>
        </BtDialog>
      )}

      {dialog === "apikeys" && (
        <BtDialog title={t("API 密钥", "API keys")} width={860} onClose={() => show(null)}>
          {notices}
          {failed.keys && <div className="mb-3"><BtNotice kind="error">{t("读取失败：", "Failed to load: ")}{failed.keys}</BtNotice></div>}
          <BtToolbar>
            <input className="bt-input" style={{ width: 220 }} maxLength={100} value={name} onChange={(e) => setName(e.target.value)} placeholder={t("给密钥起个名称", "Key name")} aria-label={t("密钥名称", "Key name")} />
            <BtBtn kind="primary" disabled={busy || keys === null || keys.length >= 10} title={keys && keys.length >= 10 ? t("每个账号最多 10 个", "10 per account at most") : undefined} onClick={() => { void createKey(); }}>{t("创建密钥", "Create key")}</BtBtn>
          </BtToolbar>
          <BtTable rows={keys || []} columns={keyColumns} rowKey={idKey} loading={keys === null && !failed.keys} empty={keys === null ? t("加载失败", "Failed to load") : t("还没有 API 密钥", "No API keys")} />
        </BtDialog>
      )}

      {newKey && (
        <BtDialog title={t("新的 API 密钥", "Your new API key")} width={600} onClose={() => setNewKey("")}
          footer={<><BtBtn onClick={() => { void copy(newKey, t("密钥已复制", "Key copied")); }}>{t("复制", "Copy")}</BtBtn><BtBtn kind="primary" onClick={() => setNewKey("")}>{t("我已保存", "I saved it")}</BtBtn></>}>
          {notices}
          <pre className="bt-pre">{newKey}</pre>
          <ul className="bt-tips mt-3"><li>{t("密钥只显示这一次，关掉后不能再查看。它的权限和你的账号一样，不要发给别人。", "Shown only this once. It has the same access as your account, so keep it private.")}</li></ul>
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
