/** 单点登录跳回来时，面板用一个短时 cookie 带一句话：出错原因、绑定成功，或两步验证的凭证。读一次就删。 */
export interface SsoNews { error?: string; ok?: string; twofa?: string }

export function takeSsoNews(): SsoNews | null {
  const raw = document.cookie.split("; ").find((c) => c.startsWith("dpp_sso_news="))?.slice("dpp_sso_news=".length);
  if (!raw) return null;
  document.cookie = "dpp_sso_news=; Path=/; Max-Age=0";
  try { return JSON.parse(decodeURIComponent(raw)) as SsoNews; } catch { return null; }
}
