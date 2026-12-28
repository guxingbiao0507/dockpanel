// 「我的账号」里的单点登录绑定，两种界面共用。没有配置单点登录时什么都不显示。
import { useEffect, useState } from "react";
import { api, ApiError } from "../api";
import { useT } from "./bt/kit";
import { Btn, Card, Field, Notice, errText, inputCls, useLoad } from "./ui";
import { takeSsoNews } from "./ssoNews";

interface Mine { slug: string; name: string; kind: string; enabled: boolean; linked: { email: string | null; since: string; last_login: string | null } | null }

export default function SsoLinks({ className }: { className?: string }) {
  const t = useT();
  const list = useLoad(() => api.get<{ providers: Mine[] }>("/plus/sso-mine"), []);
  const [msg, setMsg] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [adding, setAdding] = useState<Mine | null>(null);
  const [removing, setRemoving] = useState("");
  const [ask, setAsk] = useState<string[]>([]);
  const empty = { username: "", password: "", current_password: "", code: "" };
  const [form, setForm] = useState(empty);

  useEffect(() => {
    const news = takeSsoNews();
    if (news?.error) setError(news.error);
    if (news?.ok) setMsg(news.ok);
  }, []);

  const link = async (p: Mine, form: typeof empty) => {
    setBusy(true); setError(""); setMsg("");
    try {
      const body = Object.fromEntries(Object.entries(form).filter(([, v]) => v));
      const r = await api.post<{ url?: string; html?: string; ok?: boolean }>(`/plus/sso/${p.slug}/link`, body);
      if (r.url) { window.location.href = r.url; return; }
      if (r.html) { document.open(); document.write(r.html); document.close(); return; }
      setAdding(null); setForm(empty); setAsk([]); setMsg(t(`已绑定${p.name}。`, `${p.name} linked.`)); await list.reload();
    } catch (e) {
      if (e instanceof ApiError && e.code === "reauth_required") {
        const methods = (e.body?.methods as string[] | undefined) ?? [];
        // 第一次只是来问要什么证明；填过还来问，才是填错了
        if (form.current_password || form.code) setError(t("当前密码或验证码不对。", "Wrong password or code."));
        else if (methods.includes("oauth")) setError(t("为了安全，请退出后重新登录一次，5 分钟内再来绑定。", "For security, sign in again and link within 5 minutes."));
        setAsk(methods); setAdding(p);
      } else setError(errText(e));
    } finally { setBusy(false); }
  };
  const begin = (p: Mine) => { setForm(empty); setAsk([]); setError(""); if (p.kind === "ldap") setAdding(p); else void link(p, empty); };
  const unlink = async (p: Mine) => {
    setBusy(true); setError(""); setMsg("");
    try { await api.delete(`/plus/sso/${p.slug}/link`); setMsg(t(`已解除${p.name}的绑定。`, `${p.name} unlinked.`)); await list.reload(); } catch (e) { setError(errText(e)); } finally { setBusy(false); setRemoving(""); }
  };

  const rows = list.data?.providers ?? [];
  if (rows.length === 0 && !msg && !error) return null;
  const set = (k: keyof typeof empty) => (e: { target: { value: string } }) => setForm({ ...form, [k]: e.target.value });
  return (
    <div data-no-i18n className={className}>
      <Card title={t("单点登录", "Single sign-on")} hint={t("绑定后，可以直接用公司账号登录这个面板账号。修改或重置面板密码会清除这里自己添加的绑定。", "Once linked, you can sign in to this account with it. Changing the panel password removes links you added here.")}>
        {error && !adding && <Notice kind="error">{error}</Notice>}
        {msg && <Notice kind="ok">{msg}</Notice>}
        {rows.map((p) => (
          <div key={p.slug} className="flex flex-wrap items-center gap-3 text-sm">
            <b className="text-dark-50 min-w-28">{p.name}</b>
            <span className="text-dark-200 flex-1">{p.linked ? `${t("已绑定", "Linked")}${p.linked.email ? ` · ${p.linked.email}` : ""}${p.linked.last_login ? ` · ${t("上次登录", "last used")} ${new Date(p.linked.last_login).toLocaleString()}` : ""}` : t("未绑定", "Not linked")}{!p.enabled && ` · ${t("已停用", "disabled")}`}</span>
            {!p.linked ? <Btn kind="ghost" disabled={busy} onClick={() => begin(p)}>{t("绑定", "Link")}</Btn>
              : removing === p.slug ? <><Btn kind="danger" disabled={busy} onClick={() => void unlink(p)}>{t("确定解除", "Confirm")}</Btn><Btn kind="ghost" onClick={() => setRemoving("")}>{t("取消", "Cancel")}</Btn></>
                : <Btn kind="ghost" onClick={() => setRemoving(p.slug)}>{t("解除绑定", "Unlink")}</Btn>}
          </div>
        ))}
      </Card>
      {adding && (
        <Card dialog={() => setAdding(null)} title={t(`绑定${adding.name}`, `Link ${adding.name}`)} actions={<><Btn kind="ghost" onClick={() => setAdding(null)}>{t("取消", "Cancel")}</Btn><Btn disabled={busy} onClick={() => void link(adding, form)}>{t("继续", "Continue")}</Btn></>}>
          {error && <Notice kind="error">{error}</Notice>}
          {adding.kind === "ldap" && <>
            <Field label={t("用户名", "User name")}><input className={inputCls} autoComplete="off" value={form.username} onChange={set("username")} /></Field>
            <Field label={t("密码", "Password")}><input className={inputCls} type="password" autoComplete="off" value={form.password} onChange={set("password")} /></Field>
          </>}
          {ask.length > 0 && !ask.includes("oauth") && <p className="text-sm text-dark-200">{t("先确认是你本人：", "Confirm it is you:")}{ask.length > 1 && t("下面两项填一项即可。", " either one will do.")}</p>}
          {ask.includes("password") && <Field label={t("面板的当前密码", "Current panel password")}><input className={inputCls} type="password" autoComplete="current-password" value={form.current_password} onChange={set("current_password")} /></Field>}
          {ask.includes("totp") && <Field label={t("两步验证码", "Two-factor code")}><input className={inputCls} autoComplete="one-time-code" value={form.code} onChange={set("code")} /></Field>}
        </Card>
      )}
    </div>
  );
}
