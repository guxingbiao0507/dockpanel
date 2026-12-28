// 登录页上的单点登录入口。OIDC、OAuth 2.0、SAML 是跳转按钮，LDAP 在这里直接填用户名和密码。
import { useEffect, useState, type FormEvent } from "react";
import { useT } from "./bt/kit";
import { takeSsoNews } from "./ssoNews";

interface Offered { slug: string; name: string; kind: "oidc" | "oauth2" | "saml" | "ldap" }

const field = "w-full px-3 py-2.5 border border-dark-500 rounded-lg focus:ring-2 focus:ring-accent-500 focus:border-accent-500 outline-none text-sm";
const button = "flex items-center justify-center w-full py-2.5 bg-dark-700 text-dark-50 rounded-lg font-medium text-sm hover:bg-dark-600 disabled:opacity-50 transition-colors border border-dark-500";

export default function SsoLogin({ hidden, onTwoFa, onError }: { hidden: boolean; onTwoFa: (token: string) => void; onError: (text: string) => void }) {
  const t = useT();
  const [list, setList] = useState<Offered[]>([]);
  const [open, setOpen] = useState("");
  const [user, setUser] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const news = takeSsoNews();
    if (news?.error) onError(news.error);
    if (news?.twofa) onTwoFa(news.twofa);
    // 原版的 Google / GitHub / GitLab 登录把两步验证的凭证放在地址里
    const q = new URLSearchParams(window.location.search);
    const token = q.get("oauth_2fa");
    if (token) {
      onTwoFa(token);
      window.history.replaceState(null, "", "/login");
    }
    fetch("/api/plus/sso").then((r) => (r.ok ? r.json() : { providers: [] })).then((d: { providers: Offered[] }) => setList(d.providers)).catch(() => {});
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const submit = async (e: FormEvent, slug: string) => {
    e.preventDefault();
    setBusy(true);
    onError("");
    try {
      const r = await fetch(`/api/plus/sso/${slug}/login`, { method: "POST", headers: { "Content-Type": "application/json", "X-Requested-With": "DockPanel" }, body: JSON.stringify({ username: user, password }) });
      const d = (await r.json().catch(() => ({}))) as { error?: string; requires_2fa?: boolean; temp_token?: string };
      if (!r.ok) throw new Error(d.error || t("登录失败", "Login failed"));
      if (d.requires_2fa && d.temp_token) onTwoFa(d.temp_token);
      else window.location.href = "/";
    } catch (x) {
      onError(x instanceof Error ? x.message : t("登录失败", "Login failed"));
    } finally {
      setPassword("");
      setBusy(false);
    }
  };

  if (hidden || list.length === 0) return null;
  return (
    <div className="mt-4" data-no-i18n>
      <div className="flex items-center gap-3 my-4">
        <div className="flex-1 h-px bg-dark-600" /><span className="text-xs text-dark-400">{t("单点登录", "Single sign-on")}</span><div className="flex-1 h-px bg-dark-600" />
      </div>
      <div className="flex flex-col gap-2">
        {list.map((p) => p.kind !== "ldap" ? <a key={p.slug} href={`/api/plus/sso/${p.slug}/start`} className={button}>{p.name}</a> : (
          <div key={p.slug}>
            <button type="button" aria-expanded={open === p.slug} className={button} onClick={() => { setOpen(open === p.slug ? "" : p.slug); setPassword(""); }}>{p.name}</button>
            {open === p.slug && (
              <form onSubmit={(e) => void submit(e, p.slug)} className="mt-2 bg-dark-800 rounded-lg border border-dark-600 p-4 space-y-3">
                <input aria-label={t("用户名", "User name")} placeholder={t(`${p.name} 用户名`, `${p.name} user name`)} className={field} autoComplete="username" autoFocus required value={user} onChange={(e) => setUser(e.target.value)} />
                <input aria-label={t("密码", "Password")} placeholder={t(`${p.name} 密码`, `${p.name} password`)} className={field} type="password" autoComplete="current-password" required value={password} onChange={(e) => setPassword(e.target.value)} />
                <button type="submit" disabled={busy} className="w-full py-2.5 bg-rust-500 text-white rounded-lg font-medium text-sm disabled:opacity-50">{busy ? t("登录中…", "Signing in…") : t("登录", "Sign in")}</button>
              </form>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}
