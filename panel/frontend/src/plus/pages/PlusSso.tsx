import { useState } from "react";
import { Link } from "react-router-dom";
import { api } from "../../api";
import ConfirmDialog from "../../components/ConfirmDialog";
import ParsedInput from "../ParsedInput";
import { LINES } from "../listText";
import { linkCls } from "../traffic";
import { Badge, Btn, Card, Field, Notice, Page, Toggle, errText, inputCls, monoCls, useLoad } from "../ui";

type Kind = "oidc" | "oauth2" | "saml" | "ldap";
interface Config {
  issuer: string; auth_url: string; token_url: string; userinfo_url: string; client_id: string; scopes: string;
  metadata_url: string; metadata_xml: string; sign_requests: boolean;
  url: string; starttls: boolean; bind_dn: string; base_dn: string; user_filter: string;
  ca_pem: string; allow_http: boolean; attr_id: string; attr_email: string; attr_groups: string;
  match_email: "off" | "verified" | "any"; create: boolean; allow_groups: string[]; admin_groups: string[]; role: string; sync_role: boolean;
}
interface Provider { id: string; slug: string; kind: Kind; name: string; enabled: boolean; config: Config; links: number; has_secret: boolean; unreadable: boolean }
interface Bound { id: string; user: string; role: string; subject: string; email: string | null; how: string; since: string; last_login: string | null }

const KIND: Record<Kind, string> = { oidc: "OpenID Connect", oauth2: "OAuth 2.0", saml: "SAML 2.0", ldap: "LDAP / AD" };
const HOW: Record<string, string> = { email: "按邮箱匹配", create: "自动创建", claim: "自动创建（邮箱未验证）", self: "本人绑定" };
const blank = (kind: Kind): Provider => ({
  id: "", slug: "", kind, name: "", enabled: true, links: 0, has_secret: false, unreadable: false,
  config: {
    issuer: "", auth_url: "", token_url: "", userinfo_url: "", client_id: "", scopes: kind === "oidc" ? "openid email profile" : "", metadata_url: "", metadata_xml: "", sign_requests: false,
    url: "", starttls: false, bind_dn: "", base_dn: "", user_filter: "", ca_pem: "", allow_http: false, attr_id: kind === "oauth2" ? "id" : "", attr_email: "", attr_groups: "",
    match_email: "off", create: false, allow_groups: [], admin_groups: [], role: "user", sync_role: false,
  },
});

function Copy({ label, value }: { label: string; value: string }) {
  const [done, setDone] = useState(false);
  return (
    <div className="flex flex-wrap items-center gap-2 text-sm"><span className="text-dark-200 w-36 shrink-0">{label}</span><code className="font-mono text-dark-50 break-all flex-1 min-w-0">{value}</code>
      <button type="button" className={linkCls} onClick={() => void navigator.clipboard.writeText(value).then(() => { setDone(true); setTimeout(() => setDone(false), 1500); })}>{done ? "已复制" : "复制"}</button></div>
  );
}

export default function PlusSso() {
  const list = useLoad(() => api.get<{ base_url: string; providers: Provider[] }>("/plus/sso-config"), []);
  const [edit, setEdit] = useState<Provider | null>(null);
  const [secret, setSecret] = useState("");
  const [error, setError] = useState("");
  const [msg, setMsg] = useState("");
  const [busy, setBusy] = useState("");
  const [removing, setRemoving] = useState<Provider | null>(null);
  const [testing, setTesting] = useState<{ p: Provider; user: string; found: string[] } | null>(null);
  const [bound, setBound] = useState<{ p: Provider; rows: Bound[] } | null>(null);
  const [url, setUrl] = useState("");

  const act = async (key: string, fn: () => Promise<string>) => {
    setBusy(key); setError(""); setMsg("");
    try { setMsg(await fn()); return true; } catch (e) { setError(errText(e)); return false; } finally { setBusy(""); }
  };
  const save = async () => {
    if (!edit) return;
    const body = { slug: edit.slug, kind: edit.kind, name: edit.name, enabled: edit.enabled, config: edit.config, secret: secret || null };
    if (await act("save", async () => {
      await (edit.id ? api.put(`/plus/sso-config/${edit.id}`, body) : api.post("/plus/sso-config", body));
      await list.reload();
      return "已保存。先点「测试」，再到「我的账号」绑定自己的账号试一次登录。";
    })) { setEdit(null); setSecret(""); }
  };
  const test = (p: Provider, user: string) => act("test", async () => {
    const r = await api.post<{ found: string[] }>(`/plus/sso-config/${p.id}/test`, { user });
    setTesting({ p, user, found: r.found });
    return "";
  });
  const showBound = async (p: Provider) => { setError(""); try { setBound({ p, rows: (await api.get<{ links: Bound[] }>(`/plus/sso-config/${p.id}/links`)).links }); } catch (e) { setError(errText(e)); } };
  const set = (patch: Partial<Config>) => edit && setEdit({ ...edit, config: { ...edit.config, ...patch } });
  const base = list.data?.base_url ?? "";
  const c = edit?.config;
  const own = `${base}/api/plus/sso/${edit?.slug || "标识"}`;
  const kind = edit?.kind;

  return (
    <Page title="单点登录" subtitle="让大家用公司的统一账号登录面板，支持 authentik、Keycloak、Azure AD、Okta、OpenLDAP、AD 等。面板自己的密码登录仍然保留，登录服务出故障时不会被锁在外面。"
      actions={<div className="flex flex-wrap gap-2">{(Object.keys(KIND) as Kind[]).map((k) => <Btn key={k} kind="ghost" onClick={() => { setEdit(blank(k)); setSecret(""); setMsg(""); setError(""); }}>+ {KIND[k]}</Btn>)}</div>}>
      {(error || list.error) && !edit && <Notice kind="error">{error || list.error}</Notice>}
      {msg && <Notice kind="ok">{msg}</Notice>}
      {list.data && !base && (
        <Notice kind="info">
          <div className="space-y-2"><p>还没有设置面板地址，登录服务不知道该跳回哪里。请填写大家平时打开面板用的完整地址。</p>
            <div className="flex flex-wrap gap-2"><input aria-label="面板地址" className={monoCls.replace("w-full ", "") + " w-80 max-w-full"} value={url || window.location.origin} onChange={(e) => setUrl(e.target.value)} />
              <Btn disabled={busy === "base"} onClick={() => void act("base", async () => { await api.put("/settings", { base_url: (url || window.location.origin).trim() }); await list.reload(); return "面板地址已保存。"; })}>保存</Btn></div></div>
        </Notice>
      )}

      {edit && c && (
        <Card dialog={() => setEdit(null)} title={`${edit.id ? "修改" : "添加"}：${KIND[edit.kind]}`} actions={<><Btn kind="ghost" onClick={() => setEdit(null)}>取消</Btn><Btn onClick={() => void save()} disabled={busy === "save"}>{busy === "save" ? "保存中…" : "保存"}</Btn></>}>
          {error && <Notice kind="error">{error}</Notice>}
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            <Field label="名称" hint="显示在登录页的按钮上"><input className={inputCls} value={edit.name} onChange={(e) => setEdit({ ...edit, name: e.target.value })} placeholder="例如：公司账号" /></Field>
            <Field label="标识" hint={edit.id ? "建好后不能改" : "用在回调地址里，建好后不能改"}><input className={monoCls} disabled={!!edit.id} value={edit.slug} onChange={(e) => setEdit({ ...edit, slug: e.target.value.toLowerCase().replace(/[^a-z0-9-]/g, "") })} placeholder="authentik" /></Field>
            {kind === "oidc" && <Field label="Issuer 地址" hint="authentik 里叫「OpenID 配置颁发者」；粘贴以 openid-configuration 结尾的地址也可以"><input className={monoCls} value={c.issuer} onChange={(e) => set({ issuer: e.target.value })} placeholder="https://sso.example.com/application/o/panel/" /></Field>}
            {kind === "oauth2" && <>
              <Field label="授权地址"><input className={monoCls} value={c.auth_url} onChange={(e) => set({ auth_url: e.target.value })} placeholder="https://sso.example.com/oauth/authorize" /></Field>
              <Field label="令牌地址"><input className={monoCls} value={c.token_url} onChange={(e) => set({ token_url: e.target.value })} placeholder="https://sso.example.com/oauth/token" /></Field>
              <Field label="用户信息地址"><input className={monoCls} value={c.userinfo_url} onChange={(e) => set({ userinfo_url: e.target.value })} placeholder="https://sso.example.com/api/user" /></Field>
            </>}
            {(kind === "oidc" || kind === "oauth2") && <>
              <Field label="Client ID"><input className={monoCls} value={c.client_id} onChange={(e) => set({ client_id: e.target.value })} /></Field>
              <Field label="Client Secret" hint={edit.has_secret ? "已保存；留空表示不修改" : undefined}><input className={monoCls} type="password" autoComplete="new-password" value={secret} onChange={(e) => setSecret(e.target.value)} /></Field>
              <Field label="Scopes" hint="用空格分开"><input className={monoCls} value={c.scopes} onChange={(e) => set({ scopes: e.target.value })} /></Field>
            </>}
            {kind === "saml" && <Field label="IdP 元数据地址" hint="填了下面的元数据内容时，以内容为准"><input className={monoCls} value={c.metadata_url} onChange={(e) => set({ metadata_url: e.target.value })} placeholder="https://sso.example.com/.../metadata/" /></Field>}
            {kind === "ldap" && <>
              <Field label="LDAP 地址"><input className={monoCls} value={c.url} onChange={(e) => set({ url: e.target.value })} placeholder="ldaps://ldap.example.com:636" /></Field>
              <Field label="Base DN"><input className={monoCls} value={c.base_dn} onChange={(e) => set({ base_dn: e.target.value })} placeholder="ou=users,dc=example,dc=com" /></Field>
              <Field label="查询账号 DN" hint="用来查找用户，只读权限就够"><input className={monoCls} value={c.bind_dn} onChange={(e) => set({ bind_dn: e.target.value })} placeholder="cn=reader,dc=example,dc=com" /></Field>
              <Field label="查询账号密码" hint={edit.has_secret ? "已保存；留空表示不修改" : undefined}><input className={monoCls} type="password" autoComplete="new-password" value={secret} onChange={(e) => setSecret(e.target.value)} /></Field>
              <Field label="用户过滤条件" hint="留空使用默认；{user} 会换成登录时填的用户名"><input className={monoCls} value={c.user_filter} onChange={(e) => set({ user_filter: e.target.value })} placeholder="(&(objectClass=person)(uid={user}))" /></Field>
            </>}
          </div>
          {kind === "saml" && <>
            <Field label="IdP 元数据内容（可选）" hint="面板访问不到 IdP 时，把元数据 XML 粘贴在这里"><textarea className={monoCls} rows={3} spellCheck={false} value={c.metadata_xml} onChange={(e) => set({ metadata_xml: e.target.value })} /></Field>
            <Toggle checked={c.sign_requests} onChange={(v) => set({ sign_requests: v })} label="给登录请求签名（对方要求时才需要，证书在下面的元数据里）" />
          </>}
          {kind === "ldap" && c.url.startsWith("ldap://") && <Toggle checked={c.starttls} onChange={(v) => set({ starttls: v })} label="用 StartTLS 加密" />}
          {kind !== "ldap" && (
            <div className="rounded-lg border border-dark-600 px-4 py-3 space-y-1.5">
              <p className="text-sm text-dark-200">在登录服务那边填写：</p>
              {kind === "saml" ? <><Copy label="ACS 地址" value={`${own}/acs`} /><Copy label="Entity ID / 受众" value={`${own}/metadata`} /><Copy label="面板的元数据" value={`${own}/metadata`} /></> : <Copy label="回调地址" value={`${own}/callback`} />}
            </div>
          )}

          <h3 className="text-dark-50 font-semibold text-sm">谁能登录</h3>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            <Field label="面板里已有相同邮箱的账号时" hint="管理员账号不会按邮箱匹配，必须本人在「我的账号」里绑定">
              <select className={inputCls} value={c.match_email} onChange={(e) => set({ match_email: e.target.value as Config["match_email"] })}>
                <option value="off">不匹配，由本人登录后绑定（最安全）</option>
                {(kind === "oidc" || kind === "oauth2") && <option value="verified">对方说明邮箱已验证时，直接进入该账号</option>}
                <option value="any">直接进入该账号：我信任这个服务的全部邮箱</option>
              </select>
            </Field>
            <Field label="面板里没有账号时">
              <select className={inputCls} value={c.create ? c.role : "no"} onChange={(e) => set(e.target.value === "no" ? { create: false } : { create: true, role: e.target.value })}>
                <option value="no">拒绝登录</option><option value="user">自动创建普通用户</option><option value="client">自动创建客户账号</option>
              </select>
            </Field>
            <Field label="允许登录的用户组" hint="每行一个；留空表示不限"><ParsedInput className={monoCls} rows={2} value={c.allow_groups} onChange={(v) => set({ allow_groups: v })} shape={LINES} /></Field>
            <Field label="管理员组" hint={kind === "ldap" ? "每行一个；自动创建时，属于这些组的人成为管理员。请写完整 DN，只写组名会匹配到任何部门里的同名组" : "每行一个；自动创建时，属于这些组的人成为管理员"}><ParsedInput className={monoCls} rows={2} value={c.admin_groups} onChange={(v) => set({ admin_groups: v })} shape={LINES} /></Field>
          </div>
          <Toggle checked={c.sync_role} onChange={(v) => set({ sync_role: v })} label="每次登录按用户组更新角色：进了管理员组就升为管理员，离开就降回普通账号" />

          <details className="text-sm"><summary className="cursor-pointer text-dark-200">高级：字段名、私有证书</summary>
            <div className="grid grid-cols-1 md:grid-cols-2 gap-3 mt-3">
              {kind !== "oidc" && <Field label="唯一标识字段" hint={kind === "saml" ? "留空用 NameID" : kind === "ldap" ? "留空自动选 entryUUID、objectGUID、uid 等" : "换人不会重复、改名不会变的字段"}><input className={monoCls} value={c.attr_id} onChange={(e) => set({ attr_id: e.target.value })} /></Field>}
              <Field label="邮箱字段" hint="留空自动识别"><input className={monoCls} value={c.attr_email} onChange={(e) => set({ attr_email: e.target.value })} /></Field>
              <Field label="用户组字段" hint={kind === "oidc" || kind === "oauth2" ? "留空用 groups；嵌套的写成 realm_access.roles" : "留空自动识别"}><input className={monoCls} value={c.attr_groups} onChange={(e) => set({ attr_groups: e.target.value })} /></Field>
            </div>
            <div className="mt-3 space-y-3">
              <Field label="CA 证书（PEM）" hint="登录服务用的是自己签发的证书时填写"><textarea className={monoCls} rows={3} spellCheck={false} value={c.ca_pem} onChange={(e) => set({ ca_pem: e.target.value })} placeholder="-----BEGIN CERTIFICATE-----" /></Field>
              <Toggle checked={c.allow_http} onChange={(v) => set({ allow_http: v })} label="允许不加密的连接（http、ldap）。只用于内网测试：途中能改动数据的人可以冒充任何用户" />
            </div>
          </details>
          <Toggle checked={edit.enabled} onChange={(v) => setEdit({ ...edit, enabled: v })} label="启用。关掉后登录页不再显示，已经绑定的人也不能用它登录，并会立即下线" />
        </Card>
      )}

      {testing && (
        <Card dialog={() => { setTesting(null); setError(""); }} title={`测试：${testing.p.name}`} actions={<Btn kind="ghost" onClick={() => setTesting(null)}>关闭</Btn>}>
          <ul className="text-sm text-dark-100 space-y-1 break-all">{testing.found.map((l) => <li key={l}>{l}</li>)}</ul>
          {error && <Notice kind="error">{error}</Notice>}
          {testing.p.kind === "ldap" && (
            <form className="flex flex-wrap gap-2" onSubmit={(e) => { e.preventDefault(); void test(testing.p, testing.user); }}>
              <input aria-label="要查找的用户名" className={inputCls.replace("w-full ", "") + " w-64"} placeholder="再查找一个用户名试试" value={testing.user} onChange={(e) => setTesting({ ...testing, user: e.target.value })} /><Btn kind="ghost" type="submit" disabled={!testing.user || busy === "test"}>查找</Btn>
            </form>
          )}
        </Card>
      )}
      {bound && (
        <Card dialog={() => setBound(null)} title={`已绑定的账号：${bound.p.name}`} actions={<Btn kind="ghost" onClick={() => setBound(null)}>关闭</Btn>}>
          <table className="w-full text-sm"><thead><tr className="text-left text-dark-200 border-b border-dark-600 [&>th]:py-2 [&>th]:pr-4"><th>面板账号</th><th>对方的邮箱</th><th>来源</th><th>上次登录</th><th>操作</th></tr></thead>
            <tbody>{bound.rows.map((b) => (
              <tr key={b.id} className="border-b border-dark-600 text-dark-100 [&>td]:py-2 [&>td]:pr-4"><td>{b.user}{b.role === "admin" && <> <Badge tone="warn">管理员</Badge></>}</td><td title={b.subject}>{b.email || "—"}</td><td>{HOW[b.how] || b.how}</td><td>{b.last_login ? new Date(b.last_login).toLocaleString() : "—"}</td>
                <td><button type="button" className={linkCls} onClick={() => void act("unlink", async () => { await api.delete(`/plus/sso-link/${b.id}`); setBound({ ...bound, rows: bound.rows.filter((x) => x.id !== b.id) }); await list.reload(); return `已解除 ${b.user} 的绑定，并退出它的全部登录。${bound.p.config.match_email !== "off" && b.role !== "admin" ? "这个登录方式开着按邮箱匹配，他再次登录会重新绑定；要彻底拦住，请到用户管理停用这个账号。" : ""}`; })}>解除并下线</button></td></tr>
            ))}{bound.rows.length === 0 && <tr><td colSpan={5} className="py-6 text-center text-dark-300">还没有人绑定</td></tr>}</tbody></table>
        </Card>
      )}

      <Card>
        <table className="w-full text-sm"><thead><tr className="text-left text-dark-200 border-b border-dark-600 [&>th]:py-2 [&>th]:pr-4"><th>名称</th><th>类型</th><th>标识</th><th>状态</th><th>已绑定</th><th>操作</th></tr></thead>
          <tbody>
            {(list.data?.providers ?? []).map((p) => (
              <tr key={p.id} className="border-b border-dark-600 text-dark-100 [&>td]:py-2.5 [&>td]:pr-4">
                <td className="text-dark-50">{p.name}</td><td>{KIND[p.kind]}</td><td className="font-mono">{p.slug}</td>
                <td>{p.unreadable ? <Badge tone="bad">密钥读不出，请重新填写</Badge> : p.enabled ? <Badge tone="ok">已启用</Badge> : <Badge tone="mute">已停用</Badge>}</td>
                <td><button type="button" className={linkCls} onClick={() => void showBound(p)}>{p.links} 个账号</button></td>
                <td className="whitespace-nowrap space-x-3">
                  <button type="button" className={linkCls} disabled={busy === "test"} onClick={() => void test(p, "")}>测试</button>
                  <button type="button" className={linkCls} onClick={() => { setEdit(p); setSecret(""); setError(""); setMsg(""); }}>修改</button>
                  <button type="button" className={linkCls} onClick={() => setRemoving(p)}>删除</button>
                </td>
              </tr>
            ))}
            {list.data?.providers.length === 0 && <tr><td colSpan={6} className="py-8 text-center text-dark-300">还没有添加。点上面的按钮选一种格式；能选的话优先用 OpenID Connect。</td></tr>}
          </tbody></table>
      </Card>
      <ul className="text-sm text-dark-300 list-disc pl-5 space-y-1">
        <li>管理员想用单点登录：先用密码登录，到<Link className={linkCls} to="/account">我的账号</Link>里绑定一次。</li>
        <li>面板的 IP 白名单、停用账号、管理员审批、锁定状态对单点登录同样有效；开了两步验证的账号仍然要输入验证码。</li>
        <li>在登录服务那边停用某人后，已经登录的会话最多还能用 2 小时；要立刻退出，在「已绑定」里点「解除并下线」。</li>
        <li>Google、GitHub、GitLab 登录是原版功能，在面板设置里配置。</li>
      </ul>
      {removing && <ConfirmDialog label={`删除「${removing.name}」？${removing.links} 个账号会失去这种登录方式并立即下线；其中自动创建的账号没有密码，要用「忘记密码」设置后才能登录。账号和数据不会删除。`} confirmLabel="删除" onCancel={() => setRemoving(null)} onConfirm={() => { const p = removing; setRemoving(null); void act("remove", async () => { await api.delete(`/plus/sso-config/${p.id}`); await list.reload(); return `已删除「${p.name}」。`; }); }} />}
    </Page>
  );
}
