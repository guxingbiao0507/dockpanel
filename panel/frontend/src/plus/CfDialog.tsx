import { useState } from "react";
import { api } from "../api";
import { longJob } from "./requests";
import { Btn, Card, Field, Notice, errText, inputCls, monoCls } from "./ui";

/** Publish to the user's own Cloudflare account. The token is sent for this
 *  one deploy and is not stored by the panel. */
export default function CfDialog({ kind, target, title, onClose }: { kind: "workers" | "pages"; target: string; title: string; onClose: () => void }) {
  const [token, setToken] = useState("");
  const [account, setAccount] = useState(() => localStorage.getItem("dpplus-cf-account") ?? "");
  const [project, setProject] = useState("");
  const [options, setOptions] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [done, setDone] = useState<{ url?: string; detail?: string } | null>(null);

  const go = async () => {
    setBusy(true); setError(""); setDone(null);
    try {
      let opts: unknown = {};
      if (options.trim()) { try { opts = JSON.parse(options); } catch { throw new Error("高级选项不是合法的 JSON"); } }
      localStorage.setItem("dpplus-cf-account", account.trim());
      const r = await longJob(api.post<{ url?: string; detail?: string }>(`/plus/${kind}/${target}/cloudflare`, { api_token: token.trim(), account_id: account.trim(), project: project.trim(), options: opts }));
      setDone(r);
    } catch (e) { setError(errText(e)); } finally { setBusy(false); }
  };

  return (
    <Card title={`发布到 Cloudflare · ${title}`} hint="用同一份代码发布到你自己的 Cloudflare 账户。API 令牌只用于这一次发布，面板不会保存。"
      actions={<><Btn kind="ghost" onClick={onClose}>关闭</Btn><Btn onClick={go} disabled={busy || !token || !account || (kind === "pages" && !project)}>{busy ? "发布中…" : "发布"}</Btn></>}>
      {error && <Notice kind="error">{error}</Notice>}
      {done && <Notice kind="ok">发布成功。{done.url && <a className="underline ml-1" href={done.url} target="_blank" rel="noreferrer" data-no-i18n>{done.url}</a>}</Notice>}
      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        <Field label="API 令牌" hint={kind === "pages" ? "需要「Cloudflare Pages：编辑」权限" : "需要「Workers 脚本：编辑」权限"}><input type="password" autoComplete="off" className={monoCls} value={token} onChange={(e) => setToken(e.target.value)} /></Field>
        <Field label="账户 ID" hint="Cloudflare 控制台右侧栏可以复制"><input className={monoCls} value={account} onChange={(e) => setAccount(e.target.value)} /></Field>
        {kind === "pages" && <Field label="Pages 项目名" hint="不存在会自动创建"><input className={inputCls} value={project} onChange={(e) => setProject(e.target.value)} /></Field>}
      </div>
      {kind === "workers" && <Field label="高级选项（JSON，可选）" hint={'绑定自定义域名或资源，例如 {"routes":[{"pattern":"api.example.com","custom_domain":true}],"kv":[{"binding":"CACHE","id":"…"}]}'}>
        <textarea className={monoCls} rows={3} spellCheck={false} value={options} onChange={(e) => setOptions(e.target.value)} /></Field>}
    </Card>
  );
}
