// 宝塔式的「Git 部署」页：项目表格、添加/编辑弹窗、部署进度、项目详情（历史与回滚、运行日志、
// 预览环境、部署密钥、Webhook）、部署审批。数据和操作走原版的 /api/git-deploys 和 /api/deploy-approvals。
import { useCallback, useEffect, useState, type ReactNode } from "react";
import { Link, Navigate } from "react-router-dom";
import { api } from "../../../api";
import ProvisionLog from "../../../components/ProvisionLog";
import { useAuth } from "../../../context/AuthContext";
import {
  BtActions, BtBtn, BtCard, BtConfirm, BtDialog, BtNotice, BtPage, BtRow, BtSearch, BtState, BtTable, BtTabs, BtToolbar,
  errText, localTime, useT, type BtColumn,
} from "../kit";

type TlsMode = "none" | "acme" | "provided";
interface Deploy {
  id: string; name: string; repo_url: string; branch: string; dockerfile: string; container_port: number; host_port: number;
  domain: string | null; env_vars: Record<string, unknown>; auto_deploy: boolean; webhook_secret: string; deploy_key_public: string | null;
  container_id: string | null; status: string; memory_mb: number | null; cpu_percent: number | null; ssl_email: string | null;
  /** 旧版面板写的行是 null，这时看有没有填 ssl_email */
  tls_mode: TlsMode | null;
  tls_certificate: string | null; pre_build_cmd: string | null; post_deploy_cmd: string | null; build_args: Record<string, unknown>;
  build_context: string; last_deploy: string | null; last_commit: string | null; created_at: string; updated_at: string;
  github_token: string | null; deploy_cron: string | null; deploy_protected: boolean; build_method: string; preview_ttl_hours: number;
  history_retention: number; custom_nginx: string | null; max_upload_mb: number | null; volumes: string[];
}
interface History { id: string; commit_hash: string; commit_message: string | null; image_tag: string; status: string; output: string | null; triggered_by: string; duration_ms: number | null; created_at: string }
interface Preview { id: string; branch: string; host_port: number; domain: string | null; status: string; commit_hash: string | null; created_at: string }
interface Approval { id: string; deploy_id: string; requested_by: string; requested_by_email: string; deploy_name: string; repo_url: string; branch: string; created_at: string }
interface Cert { id: string; alias: string; dns_names: string[] }
interface Pair { key: string; value: string }
interface Form {
  id: string | null; name: string; repo: string; branch: string; dockerfile: string; context: string; port: string;
  domain: string; tls: TlsMode; email: string; cert: string; env: Pair[]; volumes: string[]; args: Pair[]; preBuild: string; postDeploy: string;
  auto: boolean; isProtected: boolean; cron: string; token: string; hasToken: boolean; previewTtl: string; keep: string;
  memory: string; cpu: string; upload: string; nginx: string;
}
interface Ai { loading: boolean; text?: string; error?: string; provider?: string }
interface Ask { title: string; text: string; ok: string; done: string; safe?: boolean; run: () => Promise<unknown> }

const rowKey = (r: { id: string }) => r.id;
const short = (hash: string | null) => (hash ? hash.slice(0, 8) : "-");
const tlsOf = (d: Deploy): TlsMode => d.tls_mode ?? (d.ssl_email ? "acme" : "none");
const pairs = (o: Record<string, unknown> | null): Pair[] => Object.entries(o || {}).map(([key, value]) => ({ key, value: String(value) }));
const unpair = (list: Pair[]) => Object.fromEntries(list.filter((p) => p.key.trim()).map((p) => [p.key.trim(), p.value]));
/** 仓库地址里可能带着令牌（https://令牌@host/…），显示时遮掉。审批里看到的是别人的项目，更不能露出来。 */
const maskRepo = (url: string) => url.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/]*@/i, "$1•••@");
const repoName = (url: string) => maskRepo(url).replace(/^https?:\/\//, "").replace(/\.git$/, "");
/** 后端允许 30 分钟没动静的「构建中」重新部署，所以卡住的不算正在构建 */
const building = (d: Deploy) => d.status === "building" && Date.now() - Date.parse(d.updated_at) < 30 * 60 * 1000;
/** 只有构建成功并留有镜像的记录能回滚；Compose 项目没有自己的镜像 */
const canRollback = (h: History) => h.status === "success" && h.image_tag.startsWith("dockpanel-git-") && !h.image_tag.includes("/");
const blank = (): Form => ({
  id: null, name: "", repo: "", branch: "main", dockerfile: "Dockerfile", context: ".", port: "3000", domain: "", tls: "none", email: "", cert: "",
  env: [], volumes: [], args: [], preBuild: "", postDeploy: "", auto: false, isProtected: false, cron: "", token: "", hasToken: false,
  previewTtl: "24", keep: "0", memory: "", cpu: "", upload: "0", nginx: "",
});
const formOf = (d: Deploy): Form => ({
  id: d.id, name: d.name, repo: d.repo_url, branch: d.branch, dockerfile: d.dockerfile, context: d.build_context || ".", port: String(d.container_port),
  domain: d.domain || "", tls: tlsOf(d), email: d.ssl_email || "", cert: d.tls_certificate || "", env: pairs(d.env_vars), volumes: d.volumes || [], args: pairs(d.build_args),
  preBuild: d.pre_build_cmd || "", postDeploy: d.post_deploy_cmd || "", auto: d.auto_deploy, isProtected: d.deploy_protected, cron: d.deploy_cron || "",
  token: "", hasToken: !!d.github_token, previewTtl: String(d.preview_ttl_hours ?? 24), keep: String(d.history_retention ?? 0),
  memory: d.memory_mb ? String(d.memory_mb) : "", cpu: d.cpu_percent ? String(d.cpu_percent) : "", upload: String(d.max_upload_mb ?? 0), nginx: d.custom_nginx || "",
});
const int = (s: string) => parseInt(s, 10) || 0;
const bodyOf = (f: Form) => ({
  name: f.name.trim(), repo_url: f.repo.trim(), branch: f.branch.trim() || "main", dockerfile: f.dockerfile.trim() || "Dockerfile", container_port: int(f.port) || 3000,
  // 选填项原样传，空的也传空字符串：传 null 后端当作「不改」，就永远清不掉了
  domain: f.domain.trim(), tls_mode: f.tls, ssl_email: f.tls === "acme" ? f.email.trim() : "", tls_certificate: f.tls === "provided" ? f.cert : "",
  env_vars: unpair(f.env), build_args: unpair(f.args), volumes: f.volumes.map((v) => v.trim()).filter(Boolean),
  build_context: f.context.trim() || ".", pre_build_cmd: f.preBuild.trim(), post_deploy_cmd: f.postDeploy.trim(),
  auto_deploy: f.auto, deploy_protected: f.isProtected, deploy_cron: f.cron.trim(),
  // 令牌相反：后端不把旧令牌还给页面，空着就是不改
  github_token: f.token.trim() || null,
  preview_ttl_hours: int(f.previewTtl), history_retention: int(f.keep), custom_nginx: f.nginx.trim(), max_upload_mb: int(f.upload),
  // 后端对这两项不管传没传都直接写入，漏传会把已有的限制清掉
  memory_mb: int(f.memory) || null, cpu_percent: int(f.cpu) || null,
});
const parseEnv = (text: string): Pair[] => text.split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#")).map((l) => {
  const eq = l.indexOf("=");
  return eq < 0 ? { key: l, value: "" } : { key: l.slice(0, eq).trim(), value: l.slice(eq + 1).trim().replace(/^["']|["']$/g, "") };
}).filter((p) => p.key);

function Check({ checked, onChange, children }: { checked: boolean; onChange: (v: boolean) => void; children: ReactNode }) {
  return <label className="inline-flex items-center gap-2 pt-1.5 cursor-pointer select-none"><input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} style={{ accentColor: "#17863a" }} />{children}</label>;
}

function PairRows({ list, onChange, secret }: { list: Pair[]; onChange: (v: Pair[]) => void; secret?: boolean }) {
  const t = useT();
  const [show, setShow] = useState(!secret);
  const set = (i: number, p: Partial<Pair>) => onChange(list.map((x, j) => (j === i ? { ...x, ...p } : x)));
  return (
    <>
      {list.map((p, i) => (
        <span key={i} className="flex items-center gap-2">
          <input className="bt-input font-mono" value={p.key} onChange={(e) => set(i, { key: e.target.value })} placeholder="KEY" aria-label={t("名称", "Key")} />
          <span>=</span>
          <input className="bt-input font-mono" type={show ? "text" : "password"} autoComplete="new-password" value={p.value} onChange={(e) => set(i, { value: e.target.value })} aria-label={t("值", "Value")} />
          <button type="button" className="bt-link bt-link-danger shrink-0" onClick={() => onChange(list.filter((_, j) => j !== i))}>{t("删除", "Remove")}</button>
        </span>
      ))}
      <span className="flex items-center gap-4 pt-1.5">
        <button type="button" className="bt-link" onClick={() => onChange([...list, { key: "", value: "" }])}>+ {t("添加一行", "Add")}</button>
        {secret && list.length > 0 && <button type="button" className="bt-link" onClick={() => setShow(!show)}>{show ? t("隐藏值", "Hide values") : t("显示值", "Show values")}</button>}
      </span>
    </>
  );
}

/** 添加和编辑共用的弹窗，内容多，左边分几类 */
function DeployForm({ initial, onClose, onSaved }: { initial: Form; onClose: () => void; onSaved: (msg: string) => void }) {
  const t = useT();
  const [f, setF] = useState(initial);
  const [part, setPart] = useState("base");
  const [paste, setPaste] = useState<string | null>(null);
  const [showRepo, setShowRepo] = useState(false);
  const [certs, setCerts] = useState<Cert[] | null>(null);
  const [certsErr, setCertsErr] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const up = (p: Partial<Form>) => setF((old) => ({ ...old, ...p }));
  const editing = !!initial.id;

  // 失败时留在 null，下次再选「已登记的证书」会重新取；写成空列表就会一直显示「没有证书」
  const wantCerts = f.tls === "provided" && !!f.domain.trim();
  useEffect(() => {
    if (!wantCerts) return;
    let gone = false;
    api.get<Cert[]>("/tls-certificates").then((d) => { if (!gone) { setCerts(d); setCertsErr(""); } }).catch((e) => { if (!gone) setCertsErr(errText(e)); });
    return () => { gone = true; };
  }, [wantCerts]);

  const keep = int(f.keep);
  const problem = !f.name.trim() || !/^[a-zA-Z0-9][a-zA-Z0-9-]{0,63}$/.test(f.name.trim()) && !editing ? t("请填写项目名称：字母、数字和短横线，字母或数字开头", "Enter a name: letters, digits and hyphens, starting with a letter or digit")
    : !f.repo.trim() ? t("请填写仓库地址", "Enter the repository URL")
    : !(int(f.port) > 0 && int(f.port) < 65536) ? t("容器端口要在 1 到 65535 之间", "Container port must be 1 to 65535")
    : f.tls === "acme" && !f.email.trim() ? t("申请证书要填联系邮箱", "Let's Encrypt needs a contact email")
    : f.tls === "provided" && !f.cert ? t("请选择一个已登记的证书", "Choose a registered certificate")
    : keep !== 0 && (keep < 5 || keep > 10000) ? t("历史保留条数填 0（全部保留），或 5 到 10000", "History to keep must be 0 (all) or 5 to 10000")
    : int(f.cpu) > 100 ? t("CPU 限制要在 1 到 100 之间", "CPU limit must be 1 to 100") : "";

  const save = async () => {
    setBusy(true);
    setError("");
    try {
      if (f.id) await api.put(`/git-deploys/${f.id}`, bodyOf(f));
      else await api.post("/git-deploys", bodyOf(f));
      onSaved(f.id ? t(`${f.name} 已保存，构建和运行方面的改动在下次部署时生效`, `${f.name} saved; build and runtime changes apply on the next deploy`) : t(`项目 ${f.name} 已添加，点「部署」开始第一次构建`, `${f.name} added; press Deploy to build it`));
    } catch (e) {
      setError(errText(e));
      setBusy(false);
    }
  };
  const setDomain = (domain: string) => up(domain.trim() ? { domain } : { domain, tls: "none", email: "", cert: "" });
  const hasCred = /^[a-z][a-z0-9+.-]*:\/\/[^/]*@/i.test(f.repo) && !/^ssh:/i.test(f.repo);
  const parts: [string, string][] = [["base", t("基本信息", "Basics")], ["domain", t("域名与 HTTPS", "Domain & HTTPS")], ["env", t("环境变量", "Environment")], ["volumes", t("持久目录", "Volumes")], ["build", t("构建", "Build")], ["auto", t("自动部署", "Automation")], ["more", t("限制与高级", "Limits & more")]];

  return (
    <BtDialog title={editing ? t(`编辑项目：${initial.name}`, `Edit ${initial.name}`) : t("添加 Git 项目", "Add Git project")} width={860} onClose={onClose}
      footer={<><span className="mr-auto self-center text-xs text-dark-300">{problem}</span><BtBtn onClick={onClose}>{t("取消", "Cancel")}</BtBtn><BtBtn kind="primary" disabled={busy || !!problem} onClick={() => { void save(); }}>{busy ? t("保存中…", "Saving…") : t("确定", "OK")}</BtBtn></>}>
      <div className="bt-side-tabs">
        <nav>{parts.map(([k, label]) => <button key={k} type="button" className={part === k ? "active" : undefined} onClick={() => setPart(k)}>{label}</button>)}</nav>
        <section>
          {error && <div className="mb-4"><BtNotice kind="error">{error}</BtNotice></div>}
          {part === "base" && (
            <>
              <BtRow label={t("项目名称", "Name")} required hint={editing ? t("名称建好后不能改。", "The name cannot be changed.") : t("只能用字母、数字和短横线，建好后不能改。", "Letters, digits and hyphens; fixed once created.")}><input className="bt-input" autoFocus={!editing} disabled={editing} value={f.name} onChange={(e) => up({ name: e.target.value.replace(/[^a-zA-Z0-9-]/g, "") })} placeholder="my-app" /></BtRow>
              <BtRow label={t("仓库地址", "Repository")} required hint={hasCred ? t("地址里带着账号或令牌，会原样保存在面板里。私有仓库更建议用部署密钥（SSH 地址）。", "The URL carries credentials that are stored as is. For private repositories prefer a deploy key with an SSH URL.") : t("私有仓库用 SSH 地址，添加项目后在「详情 → 部署密钥」里生成密钥，加到仓库里。", "For private repositories use an SSH URL and generate a deploy key under Details.")}>
                <span className="flex items-center gap-3">
                  <input className="bt-input font-mono" type={hasCred && !showRepo ? "password" : "text"} autoComplete="off" value={f.repo} onChange={(e) => up({ repo: e.target.value })} placeholder="https://git.example.com/user/repo.git" />
                  {hasCred && <button type="button" className="bt-link shrink-0" onClick={() => setShowRepo(!showRepo)}>{showRepo ? t("隐藏", "Hide") : t("显示", "Show")}</button>}
                </span>
              </BtRow>
              <BtRow label={t("分支", "Branch")}><input className="bt-input" value={f.branch} onChange={(e) => up({ branch: e.target.value })} placeholder="main" /></BtRow>
              <BtRow label={t("容器端口", "Container port")} required hint={t("程序在容器里监听的端口；对外的端口由面板分配（7000–7999）。", "The port your app listens on inside the container; the host port is assigned (7000–7999).")}><input className="bt-input" type="number" min={1} max={65535} value={f.port} onChange={(e) => up({ port: e.target.value })} /></BtRow>
            </>
          )}
          {part === "domain" && (
            <>
              <BtRow label={t("域名", "Domain")} hint={editing && initial.domain ? t("可以换成别的域名（旧域名的配置和证书会一起撤掉），但不能清空。", "You may change it (the old vhost and certificate are removed) but not clear it.") : t("选填。填了以后由面板配置反向代理。", "Optional; the panel sets up the reverse proxy.")}><input className="bt-input" value={f.domain} onChange={(e) => setDomain(e.target.value)} placeholder="app.example.com" /></BtRow>
              {f.domain.trim() && (
                <BtRow label="HTTPS">
                  <select className="bt-select" value={f.tls} onChange={(e) => { const tls = e.target.value as TlsMode; up({ tls, ...(tls !== "acme" ? { email: "" } : {}), ...(tls !== "provided" ? { cert: "" } : {}) }); }}>
                    <option value="none">{t("不启用（HTTP，或由上游处理 HTTPS）", "Off: plain HTTP, or TLS ends upstream")}</option>
                    <option value="acme">{t("自动申请 Let's Encrypt 证书", "Let's Encrypt certificate")}</option>
                    <option value="provided">{t("使用已登记的证书", "Registered certificate")}</option>
                  </select>
                </BtRow>
              )}
              {f.domain.trim() && f.tls === "acme" && <BtRow label={t("联系邮箱", "Contact email")} required hint={t("第一次部署时自动申请，域名要先解析到这台服务器。", "Requested on the first deploy; the domain must already point here.")}><input className="bt-input" type="email" value={f.email} onChange={(e) => up({ email: e.target.value })} placeholder="admin@example.com" /></BtRow>}
              {wantCerts && (
                <BtRow label={t("证书", "Certificate")} required hint={certsErr ? <span className="text-danger-500">{t(`证书列表加载失败：${certsErr}`, `Could not load certificates: ${certsErr}`)}</span> : certs?.length === 0 ? t("这台服务器上还没有登记证书，先到「监控 → 证书」登记。", "No certificates registered here yet; add one under Monitoring → Certificates.") : t("证书必须包含上面的域名，否则部署后会退回 HTTP。", "It must cover the domain above, or the deploy falls back to HTTP.")}>
                  <select className="bt-select" value={f.cert} onChange={(e) => up({ cert: e.target.value })}>
                    <option value="">{certs === null && !certsErr ? t("加载中…", "Loading…") : t("请选择证书", "Choose a certificate")}</option>
                    {/* 列表没取到时也要留着现在用的那张，否则一保存就换掉了 */}
                    {f.cert && !certs?.some((c) => c.alias === f.cert) && <option value={f.cert}>{f.cert}</option>}
                    {certs?.map((c) => <option key={c.id} value={c.alias}>{c.alias}{c.dns_names.length ? `（${c.dns_names.join(", ")}）` : ""}</option>)}
                  </select>
                </BtRow>
              )}
            </>
          )}
          {part === "env" && (
            paste !== null ? (
              <>
                <textarea className="bt-input bt-code" rows={12} autoFocus value={paste} onChange={(e) => setPaste(e.target.value)} placeholder={"KEY=value\nPORT=3000"} aria-label=".env" />
                <div className="flex gap-3 mt-3">
                  <BtBtn kind="primary" disabled={parseEnv(paste).length === 0} onClick={() => { up({ env: Object.entries({ ...unpair(f.env), ...unpair(parseEnv(paste)) }).map(([key, value]) => ({ key, value })) }); setPaste(null); }}>{t(`合并 ${parseEnv(paste).length} 项`, `Merge ${parseEnv(paste).length}`)}</BtBtn>
                  <BtBtn onClick={() => setPaste(null)}>{t("返回", "Back")}</BtBtn>
                </div>
                <ul className="bt-tips mt-3"><li>{t("同名的会被新值覆盖，其他的保留。", "Same names are replaced; the rest stay.")}</li></ul>
              </>
            ) : (
              <>
                <BtRow label={t("环境变量", "Variables")}>
                  <PairRows list={f.env} onChange={(env) => up({ env })} secret />
                  <span><button type="button" className="bt-link" onClick={() => setPaste("")}>{t("粘贴 .env 内容", "Paste .env")}</button></span>
                </BtRow>
                <ul className="bt-tips"><li>{t("改了以后要重新部署才生效。", "Changes apply on the next deploy.")}</li></ul>
              </>
            )
          )}
          {part === "volumes" && (
            <>
              <BtRow label={t("持久目录", "Volumes")} hint={t("只填容器里的路径，例如 /data，最多 10 个；存在服务器哪里由面板管理。", "Container paths only, e.g. /data, up to 10; the panel manages the host side.")}>
                {f.volumes.map((v, i) => (
                  <span key={i} className="flex items-center gap-3">
                    <input className="bt-input font-mono" value={v} onChange={(e) => up({ volumes: f.volumes.map((x, j) => (j === i ? e.target.value : x)) })} placeholder="/data" aria-label={t("容器路径", "Container path")} />
                    <button type="button" className="bt-link bt-link-danger shrink-0" onClick={() => up({ volumes: f.volumes.filter((_, j) => j !== i) })}>{t("删除", "Remove")}</button>
                  </span>
                ))}
                <span className="pt-1.5"><button type="button" className="bt-link" disabled={f.volumes.length >= 10} onClick={() => up({ volumes: [...f.volumes, ""] })}>+ {t("添加一行", "Add")}</button></span>
              </BtRow>
              <ul className="bt-tips">
                <li>{t("每次部署都会换一个新容器。没有放在持久目录里的文件（上传的文件、SQLite 数据库等）下次部署就没了。", "Every deploy replaces the container. Files outside a volume (uploads, SQLite databases) are lost on the next deploy.")}</li>
                <li>{t("新加的目录在下次部署时生效，容器里那个目录现有的内容会带过去。Docker Compose 项目的数据卷以它自己的 compose 文件为准。", "New paths apply on the next deploy and carry over what the running container has there. Compose projects use the volumes in their own file.")}</li>
              </ul>
            </>
          )}
          {part === "build" && (
            <>
              <BtRow label="Dockerfile" hint={t("仓库里没有时，面板按项目类型自动生成；仓库里有 Compose 文件时按 Compose 部署。", "Generated for you when missing; a Compose file in the repository is deployed with Compose.")}><input className="bt-input font-mono" value={f.dockerfile} onChange={(e) => up({ dockerfile: e.target.value })} placeholder="Dockerfile" /></BtRow>
              <BtRow label={t("构建目录", "Build context")} hint={t("相对仓库根目录的子目录，不能用 .. 或以 / 开头。", "A subdirectory of the repository; no .. and no leading /.")}><input className="bt-input font-mono" value={f.context} onChange={(e) => up({ context: e.target.value })} placeholder="." /></BtRow>
              <BtRow label={t("构建前命令", "Pre-build command")} hint={t("只在面板自动生成 Dockerfile 时有用，会成为其中的安装步骤；只支持 npm install、composer install 这类常见安装命令。", "Used only when the panel generates the Dockerfile; common install commands such as npm install only.")}><input className="bt-input font-mono" value={f.preBuild} onChange={(e) => up({ preBuild: e.target.value })} placeholder="npm install" /></BtRow>
              <BtRow label={t("部署后命令", "Post-deploy command")} hint={t("部署完成后在容器里执行，例如数据库迁移。只能是一条命令，不能用 && ; | $ 这些符号。", "Runs inside the container after a deploy, e.g. migrations. A single command without && ; | or $.")}><input className="bt-input font-mono" value={f.postDeploy} onChange={(e) => up({ postDeploy: e.target.value })} placeholder="php artisan migrate --force" /></BtRow>
              <BtRow label={t("构建参数", "Build arguments")} hint={t("作为 --build-arg 传给 docker build；会留在镜像记录里，不要放密码。", "Passed as --build-arg and kept in the image history, so no secrets.")}><PairRows list={f.args} onChange={(args) => up({ args })} /></BtRow>
            </>
          )}
          {part === "auto" && (
            <>
              <BtRow label={t("推送时部署", "Deploy on push")} hint={t("开启后在「详情 → Webhook」里复制地址，填到代码仓库的推送事件里。推送到其他分支会建预览环境。", "Copy the URL from Details → Webhook into your Git provider's push events. Pushes to other branches create previews.")}><Check checked={f.auto} onChange={(auto) => up({ auto })}>{t("收到推送后自动部署", "Deploy when commits are pushed")}</Check></BtRow>
              <BtRow label={t("定时部署", "Schedule")} hint={t("cron 格式：分 时 日 月 周，按 UTC 时间，比北京时间晚 8 小时。留空表示不定时。", "Cron: minute hour day month weekday, in UTC. Blank turns it off.")}><input className="bt-input font-mono" value={f.cron} onChange={(e) => up({ cron: e.target.value })} placeholder="0 3 * * *" /></BtRow>
              <BtRow label={t("部署审批", "Approval")} hint={t("点「部署」只会提交申请，要由另一位管理员同意才开始，自己不能批自己的。推送、定时和回滚不受限制。只有一位管理员时不要开启。", "Deploy only files a request that a different administrator must approve; nobody approves their own. Push, scheduled and rollback deploys are not covered. Do not enable it with a single administrator.")}><Check checked={f.isProtected} onChange={(isProtected) => up({ isProtected })}>{t("部署前需要另一位管理员同意", "Require another administrator's approval")}</Check></BtRow>
              <BtRow label={t("GitHub 令牌", "GitHub token")} hint={f.hasToken ? t("已保存一个令牌，不会显示；留空表示不改。", "A token is stored and never shown; leave blank to keep it.") : t("选填，部署后把结果写回 GitHub 的提交状态。", "Optional; reports the result as a GitHub commit status.")}><input className="bt-input" type="password" autoComplete="new-password" value={f.token} onChange={(e) => up({ token: e.target.value })} /></BtRow>
              <BtRow label={t("预览保留", "Preview TTL")} hint={t("小时。到时间自动删除预览环境，0 表示不自动删。", "Hours until a preview is removed; 0 keeps it.")}><input className="bt-input" type="number" min={0} value={f.previewTtl} onChange={(e) => up({ previewTtl: e.target.value })} /></BtRow>
            </>
          )}
          {part === "more" && (
            <>
              <BtRow label={t("内存限制", "Memory limit")} hint={t("MB，留空不限制。下次部署时生效。", "MB; blank for no limit. Applies on the next deploy.")}><input className="bt-input" type="number" min={0} value={f.memory} onChange={(e) => up({ memory: e.target.value })} /></BtRow>
              <BtRow label={t("CPU 限制", "CPU limit")} hint={t("1 到 100，100 表示一个核心；留空不限制。下次部署时生效。", "1 to 100, where 100 is one core; blank for no limit. Applies on the next deploy.")}><input className="bt-input" type="number" min={0} max={100} value={f.cpu} onChange={(e) => up({ cpu: e.target.value })} /></BtRow>
              <BtRow label={t("历史保留", "Keep history")} hint={t("条数，0 表示全部保留，否则至少 5 条。", "Entries; 0 keeps all, otherwise at least 5.")}><input className="bt-input" type="number" min={0} max={10000} value={f.keep} onChange={(e) => up({ keep: e.target.value })} /></BtRow>
              <BtRow label={t("上传上限", "Upload limit")} hint={t("MB，0 表示默认 64 MB，最大 10240。保存后马上生效。", "MB; 0 means the 64 MB default, up to 10240. Applies on save.")}><input className="bt-input" type="number" min={0} max={10240} value={f.upload} onChange={(e) => up({ upload: e.target.value })} /></BtRow>
              <BtRow label={t("Nginx 指令", "Nginx directives")} hint={t("一行一条，分号结尾。保存后马上生效，Nginx 不接受时整次保存都不会生效。上传大小用上面那一项设置。", "One per line, ending in ;. Applies on save; if nginx rejects them nothing is saved. Set the upload size above.")}><textarea className="bt-input bt-code" rows={5} value={f.nginx} onChange={(e) => up({ nginx: e.target.value })} placeholder="proxy_read_timeout 300s;" /></BtRow>
            </>
          )}
        </section>
      </div>
    </BtDialog>
  );
}

export default function BtGitDeploys() {
  const t = useT();
  const { user } = useAuth();
  const isAdmin = user?.role === "admin";
  const [tab, setTab] = useState("projects");
  const [deploys, setDeploys] = useState<Deploy[] | null>(null);
  const [approvals, setApprovals] = useState<Approval[] | null>(null);
  const [listErr, setListErr] = useState("");
  const [approvalsErr, setApprovalsErr] = useState("");
  const [search, setSearch] = useState("");
  const [error, setError] = useState("");
  const [ok, setOk] = useState("");
  const [busy, setBusy] = useState("");
  const [form, setForm] = useState<Form | null>(null);
  const [ask, setAsk] = useState<Ask | null>(null);
  const [progress, setProgress] = useState<{ id: string; title: string } | null>(null);
  const [detailId, setDetailId] = useState("");
  const [part, setPart] = useState("info");
  // 详情里的三份数据都带着项目 id，切换项目后不会显示上一个项目的
  const [history, setHistory] = useState<{ id: string; rows: History[]; err: string } | null>(null);
  const [previews, setPreviews] = useState<{ id: string; rows: Preview[]; err: string } | null>(null);
  const [logs, setLogs] = useState<{ id: string; text: string; err: string } | null>(null);
  const [rev, setRev] = useState(0);
  const [output, setOutput] = useState<History | null>(null);
  const [ai, setAi] = useState<Record<string, Ai>>({});
  const [showHook, setShowHook] = useState(false);

  const load = useCallback(async () => {
    await Promise.all([
      api.get<Deploy[]>("/git-deploys").then((d) => { setDeploys(d); setListErr(""); }).catch((e) => { setDeploys((old) => old || []); setListErr(errText(e)); }),
      // 审批不跟项目走：列出这位管理员管的机器上所有待批的申请，申请人的项目多半不在他自己的列表里
      api.get<Approval[]>("/deploy-approvals").then((d) => { setApprovals(d); setApprovalsErr(""); }).catch((e) => { setApprovals((old) => old || []); setApprovalsErr(errText(e)); }),
    ]);
  }, []);
  useEffect(() => { if (isAdmin) void load(); }, [isAdmin, load]);

  // 有项目在构建时每 5 秒刷新一次，推送和定时触发的部署也能看到结果
  const anyBuilding = !!deploys?.some(building);
  useEffect(() => {
    if (!anyBuilding) return;
    const timer = setInterval(() => { void load(); }, 5000);
    return () => clearInterval(timer);
  }, [anyBuilding, load]);

  const d = deploys?.find((x) => x.id === detailId);
  const openId = d?.id || "";
  const openStatus = d?.status;
  useEffect(() => {
    if (!openId || (part !== "history" && part !== "previews" && part !== "logs")) return;
    let gone = false;
    if (part === "history") api.get<History[]>(`/git-deploys/${openId}/history`).then((rows) => { if (!gone) setHistory({ id: openId, rows, err: "" }); }).catch((e) => { if (!gone) setHistory({ id: openId, rows: [], err: errText(e) }); });
    if (part === "previews") api.get<Preview[]>(`/git-deploys/${openId}/previews`).then((rows) => { if (!gone) setPreviews({ id: openId, rows, err: "" }); }).catch((e) => { if (!gone) setPreviews({ id: openId, rows: [], err: errText(e) }); });
    if (part === "logs") api.get<{ logs: string }>(`/git-deploys/${openId}/logs`).then((r) => { if (!gone) setLogs({ id: openId, text: r.logs, err: "" }); }).catch((e) => { if (!gone) setLogs({ id: openId, text: "", err: errText(e) }); });
    return () => { gone = true; };
  }, [openId, openStatus, part, rev]);

  if (!user) return null;
  if (!isAdmin) return <Navigate to="/" replace />;

  const reload = async () => {
    setRev((n) => n + 1);
    await load();
  };
  const act = async (key: string, fn: () => Promise<string | void>, done = "") => {
    setBusy(key);
    setError("");
    setOk("");
    try {
      setOk((await fn()) || done);
    } catch (e) {
      setError(errText(e));
    } finally {
      await reload();
      setBusy("");
    }
  };
  const copy = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setError("");
      setOk(t("已复制", "Copied"));
    } catch {
      // 用 http 打开面板时浏览器不给剪贴板
      setOk("");
      setError(t("浏览器不允许复制，请点「显示」后手动选中复制。", "The browser blocked copying; show it and copy it by hand."));
    }
  };
  const open = (id: string, p = "info") => {
    setDetailId(id);
    setPart(p);
    setShowHook(false);
    setError("");
    setOk("");
  };

  // 开了审批的项目返回的是 202 和一句说明，没有 deploy_id：申请提交了，但没有开始部署。
  // 列表可能是旧的（别的管理员刚打开审批），所以不管这一行怎么显示，都按返回内容判断。
  const start = async (x: Deploy): Promise<string> => {
    const r = await api.post<{ deploy_id?: string }>(`/git-deploys/${x.id}/deploy`);
    if (!r.deploy_id) return t(`「${x.name}」的部署申请在等另一位管理员同意，现在还没有部署。`, `The deploy request for ${x.name} is waiting for another administrator; nothing has been deployed yet.`);
    setProgress({ id: r.deploy_id, title: t(`正在部署 ${x.name}`, `Deploying ${x.name}`) });
    return "";
  };
  const deploy = (x: Deploy) => {
    if (!x.deploy_protected) return void act(`deploy:${x.id}`, () => start(x));
    setAsk({ title: t("提交部署申请", "Request a deploy"), ok: t("提交申请", "Submit"), done: "", safe: true, run: () => start(x),
      text: t(`「${x.name}」开启了部署审批。这一步只提交申请，不会立即部署；另一位管理员同意后才开始。`, `${x.name} requires approval. This files a request; the deploy starts only after another administrator approves it.`) });
  };
  const lifecycle = (x: Deploy, what: "stop" | "restart") => setAsk({
    title: what === "stop" ? t("停止项目", "Stop project") : t("重启项目", "Restart project"), ok: what === "stop" ? t("停止", "Stop") : t("重启", "Restart"),
    done: what === "stop" ? t(`${x.name} 已停止`, `${x.name} stopped`) : t(`${x.name} 已重启`, `${x.name} restarted`),
    text: what === "stop"
      ? t(`确定停止「${x.name}」吗？停止后访问不了，容器和数据都保留，随时可以再启动。`, `Stop ${x.name}? It goes offline; the container and data are kept and you can start it again.`)
      : t(`确定重启「${x.name}」吗？重启的几秒到十几秒里访问不了。重启用的是现在的容器，不会拉取新代码，也不会用上改过的环境变量。`, `Restart ${x.name}? It is offline for a few seconds. The current container is reused: no new code and no changed variables.`),
    run: () => api.post(`/git-deploys/${x.id}/${what}`),
  });
  const run = (x: Deploy) => { void act(`start:${x.id}`, () => api.post(`/git-deploys/${x.id}/start`).then(() => {}), t(`${x.name} 已启动`, `${x.name} started`)); };
  const remove = (x: Deploy) => setAsk({
    title: t("删除项目", "Delete project"), ok: t("删除", "Delete"), done: t(`项目 ${x.name} 已删除`, `${x.name} deleted`),
    text: t(`确定删除项目「${x.name}」吗？它的容器、预览环境、域名配置和证书、部署历史会一起删除${x.volumes?.length ? "，持久目录里的数据也会删除" : ""}，不能恢复。代码仓库不受影响。`, `Delete ${x.name}? Its container, previews, vhost and certificate, and deploy history are removed${x.volumes?.length ? ", together with the data in its volumes" : ""}. This cannot be undone. The Git repository is not touched.`),
    run: async () => {
      await api.delete(`/git-deploys/${x.id}`);
      if (detailId === x.id) setDetailId("");
    },
  });
  const rollback = (x: Deploy, h: History) => setAsk({
    title: t("回滚", "Roll back"), ok: t("回滚", "Roll back"), done: "",
    text: t(`确定把「${x.name}」回滚到 ${short(h.commit_hash)}（${localTime(h.created_at)}）吗？会用那次的镜像换掉现在的容器；环境变量、域名等仍用现在的设置，持久目录和数据库里的数据不会回到当时。想回来可以再回滚或重新部署。${x.deploy_protected ? "回滚不需要审批，确定后立即执行。" : ""}`, `Roll ${x.name} back to ${short(h.commit_hash)} (${localTime(h.created_at)})? That image replaces the current container. Variables and domain stay as they are now, and data in volumes or databases is not rewound. You can roll back again or redeploy.${x.deploy_protected ? " Rollbacks need no approval and run at once." : ""}`),
    run: async () => {
      const r = await api.post<{ deploy_id?: string }>(`/git-deploys/${x.id}/rollback/${h.id}`);
      if (r.deploy_id) setProgress({ id: r.deploy_id, title: t(`正在回滚 ${x.name}`, `Rolling back ${x.name}`) });
    },
  });
  const removePreview = (x: Deploy, p: Preview) => setAsk({
    title: t("删除预览环境", "Delete preview"), ok: t("删除", "Delete"), done: t("预览环境已删除", "Preview deleted"),
    text: t(`确定删除分支「${p.branch}」的预览环境吗？它的容器和域名配置会删除，正式项目不受影响。再次推送这个分支会重新建一个。`, `Delete the preview of ${p.branch}? Its container and vhost are removed; the project itself is not affected. Pushing the branch again creates a new one.`),
    run: () => api.delete(`/git-deploys/${x.id}/previews/${p.id}`),
  });
  const keygen = async (x: Deploy) => { await api.post(`/git-deploys/${x.id}/keygen`); };
  const explain = async (x: Deploy, h: History) => {
    setAi((old) => ({ ...old, [h.id]: { loading: true } }));
    try {
      const r = await api.post<{ explanation: string; provider: string }>(`/git-deploys/${x.id}/history/${h.id}/explain`);
      setAi((old) => ({ ...old, [h.id]: { loading: false, text: r.explanation, provider: r.provider } }));
    } catch (e) {
      setAi((old) => ({ ...old, [h.id]: { loading: false, error: errText(e) } }));
    }
  };
  const resolve = (a: Approval, action: "approve" | "reject") => {
    const own = a.requested_by === user.id;
    setAsk({
      title: action === "approve" ? t("同意部署", "Approve deploy") : own ? t("撤回申请", "Withdraw request") : t("拒绝部署", "Reject deploy"),
      ok: action === "approve" ? t("同意并部署", "Approve & deploy") : own ? t("撤回", "Withdraw") : t("拒绝", "Reject"), safe: action === "approve",
      done: action === "approve" ? t(`已同意，${a.deploy_name} 开始部署`, `Approved; ${a.deploy_name} is deploying`) : own ? t("申请已撤回", "Request withdrawn") : t("申请已拒绝", "Request rejected"),
      text: action === "approve"
        ? t(`确定同意 ${a.requested_by_email} 部署「${a.deploy_name}」（${repoName(a.repo_url)}，分支 ${a.branch}）吗？同意后立即构建并替换正在运行的版本。`, `Approve ${a.requested_by_email}'s deploy of ${a.deploy_name} (${repoName(a.repo_url)}, branch ${a.branch})? It builds and replaces the running version right away.`)
        : own ? t(`确定撤回「${a.deploy_name}」的部署申请吗？以后可以重新提交。`, `Withdraw your deploy request for ${a.deploy_name}? You can file a new one.`)
        : t(`确定拒绝「${a.deploy_name}」的部署申请吗？拒绝后不能改回同意，对方要重新提交。`, `Reject the deploy of ${a.deploy_name}? This is final; the requester has to ask again.`),
      run: async () => {
        const r = await api.post<{ deploy_id?: string }>(`/deploy-approvals/${a.id}/${action}`);
        // 同意以后进度日志归同意的人看
        if (r.deploy_id) setProgress({ id: r.deploy_id, title: t(`正在部署 ${a.deploy_name}`, `Deploying ${a.deploy_name}`) });
      },
    });
  };

  const isCompose = (x: Deploy) => x.build_method === "compose";
  const statusOf = (x: Deploy) => {
    if (x.status === "building") return <span className="bt-state text-warn-500">● {building(x) ? t("构建中", "Building") : t("构建中断", "Build stalled")}</span>;
    if (x.status === "failed") return <button type="button" className="bt-state off" onClick={() => open(x.id, "history")} title={t("点击查看部署历史", "Click for the deploy history")}>● {t("部署失败", "Failed")}</button>;
    if (x.status === "running" || x.status === "stopped") {
      const on = x.status === "running";
      return <BtState on={on} onText={t("运行中", "Running")} offText={t("已停止", "Stopped")} title={isCompose(x) ? t("Docker Compose 项目，请到 Docker 页启停", "A Compose project; manage it on the Docker page") : on ? t("点击停止", "Click to stop") : t("点击启动", "Click to start")} onClick={isCompose(x) || busy ? undefined : () => (on ? lifecycle(x, "stop") : run(x))} />;
    }
    return <span className="text-dark-300">{x.status === "pending" ? t("还没部署", "Not deployed") : x.status}</span>;
  };
  const resultOf = (s: string) => (s === "success" ? <span className="text-rust-400">{t("成功", "Success")}</span> : s === "failed" ? <span className="text-danger-500">{t("失败", "Failed")}</span> : s);
  const by = (s: string) => ({ manual: t("手动", "Manual"), approved: t("审批通过", "Approved"), webhook: t("推送", "Push"), scheduled: t("定时", "Schedule"), rollback: t("回滚", "Rollback"), "auto-rollback": t("崩溃后自动回滚", "Auto rollback") }[s] || s);

  const columns: BtColumn<Deploy>[] = [
    { key: "name", title: t("项目名称", "Project"), sort: (x) => x.name, render: (x) => <span className="inline-flex items-center gap-2"><button type="button" className="bt-link font-medium" onClick={() => open(x.id)}>{x.name}</button>{x.deploy_protected && <span className="bt-tag" title={t("部署要由另一位管理员同意", "Deploys need another administrator's approval")}>{t("需审批", "Protected")}</span>}</span> },
    { key: "status", title: t("状态", "Status"), sort: (x) => x.status, render: statusOf },
    { key: "repo", title: t("仓库", "Repository"), sort: (x) => repoName(x.repo_url), render: (x) => <span className="inline-block max-w-72 truncate align-middle" title={maskRepo(x.repo_url)}>{repoName(x.repo_url)}</span> },
    { key: "branch", title: t("分支", "Branch"), sort: (x) => x.branch, render: (x) => x.branch },
    { key: "domain", title: t("域名", "Domain"), sort: (x) => x.domain || "", render: (x) => (x.domain ? <a className="bt-link" href={`${tlsOf(x) === "none" ? "http" : "https"}://${x.domain}`} target="_blank" rel="noopener noreferrer">{x.domain}</a> : <span className="text-dark-300">{t(`端口 ${x.host_port}`, `Port ${x.host_port}`)}</span>) },
    { key: "last", title: t("最近部署", "Last deploy"), sort: (x) => x.last_deploy || "", render: (x) => <span>{localTime(x.last_deploy)}{x.last_commit && <span className="ml-2 font-mono text-dark-300">{short(x.last_commit)}</span>}</span> },
    {
      key: "ops", title: t("操作", "Actions"), align: "right",
      render: (x) => <BtActions actions={[
        { label: building(x) || busy === `deploy:${x.id}` ? t("部署中", "Deploying") : t("部署", "Deploy"), disabled: building(x) || !!busy, onClick: () => deploy(x) },
        { label: t("历史", "History"), onClick: () => open(x.id, "history") },
        { label: t("日志", "Logs"), onClick: () => open(x.id, "logs") },
        { label: t("详情", "Details"), onClick: () => open(x.id) },
        { label: t("编辑", "Edit"), onClick: () => setForm(formOf(x)) },
        { label: t("删除", "Delete"), danger: true, onClick: () => remove(x) },
      ]} />,
    },
  ];
  const approvalColumns: BtColumn<Approval>[] = [
    { key: "name", title: t("项目", "Project"), sort: (a) => a.deploy_name, render: (a) => <span className="font-medium text-dark-50">{a.deploy_name}</span> },
    { key: "who", title: t("申请人", "Requested by"), sort: (a) => a.requested_by_email, render: (a) => a.requested_by_email },
    { key: "repo", title: t("仓库", "Repository"), render: (a) => repoName(a.repo_url) },
    { key: "branch", title: t("分支", "Branch"), render: (a) => a.branch },
    { key: "time", title: t("申请时间", "Requested"), sort: (a) => a.created_at, render: (a) => localTime(a.created_at) },
    {
      key: "ops", title: t("操作", "Actions"), align: "right",
      // 自己的申请不能自己批，但能撤回：只有一位管理员时这是唯一的出路
      render: (a) => (a.requested_by === user.id
        ? <span className="inline-flex items-center gap-3"><span className="text-dark-300">{t("你提交的，等另一位管理员处理", "Yours; waiting for another administrator")}</span><BtActions actions={[{ label: t("撤回", "Withdraw"), danger: true, onClick: () => resolve(a, "reject") }]} /></span>
        : <BtActions actions={[{ label: t("同意", "Approve"), onClick: () => resolve(a, "approve") }, { label: t("拒绝", "Reject"), danger: true, onClick: () => resolve(a, "reject") }]} />),
    },
  ];
  const historyColumns = (x: Deploy): BtColumn<History>[] => [
    { key: "status", title: t("结果", "Result"), sort: (h) => h.status, render: (h) => resultOf(h.status) },
    { key: "commit", title: t("提交", "Commit"), render: (h) => <span className="inline-flex items-center gap-2"><span className="font-mono">{short(h.commit_hash)}</span><span className="inline-block max-w-64 truncate" title={h.commit_message || undefined}>{h.commit_message}</span></span> },
    { key: "by", title: t("触发方式", "Trigger"), sort: (h) => h.triggered_by, render: (h) => by(h.triggered_by) },
    { key: "took", title: t("用时", "Duration"), sort: (h) => h.duration_ms ?? -1, render: (h) => (h.duration_ms != null ? t(`${(h.duration_ms / 1000).toFixed(1)} 秒`, `${(h.duration_ms / 1000).toFixed(1)}s`) : "-") },
    { key: "time", title: t("时间", "Time"), sort: (h) => h.created_at, render: (h) => localTime(h.created_at) },
    {
      key: "ops", title: t("操作", "Actions"), align: "right",
      render: (h) => <BtActions actions={[
        ...(canRollback(h) ? [{ label: t("回滚", "Roll back"), danger: true, disabled: building(x), onClick: () => rollback(x, h) }] : []),
        { label: t("输出", "Output"), disabled: !h.output, title: h.output ? undefined : t("这次没有留下输出", "No output was kept"), onClick: () => setOutput(h) },
      ]} />,
    },
  ];
  const previewColumns = (x: Deploy): BtColumn<Preview>[] => [
    { key: "branch", title: t("分支", "Branch"), sort: (p) => p.branch, render: (p) => p.branch },
    { key: "status", title: t("状态", "Status"), render: (p) => ({ running: <span className="text-rust-400">{t("运行中", "Running")}</span>, failed: <span className="text-danger-500">{t("失败", "Failed")}</span>, deploying: <span className="text-warn-500">{t("部署中", "Deploying")}</span> }[p.status] || p.status) },
    { key: "commit", title: t("提交", "Commit"), render: (p) => <span className="font-mono">{short(p.commit_hash)}</span> },
    { key: "addr", title: t("访问地址", "Address"), render: (p) => (p.domain ? <a className="bt-link" href={`http://${p.domain}`} target="_blank" rel="noopener noreferrer">{p.domain}</a> : t(`端口 ${p.host_port}`, `Port ${p.host_port}`)) },
    { key: "time", title: t("创建时间", "Created"), sort: (p) => p.created_at, render: (p) => localTime(p.created_at) },
    { key: "ops", title: t("操作", "Actions"), align: "right", render: (p) => <BtActions actions={[{ label: t("删除", "Delete"), danger: true, onClick: () => removePreview(x, p) }]} /> },
  ];

  const failed = (msg: string) => t(`加载失败：${msg}`, `Failed to load: ${msg}`);
  const q = search.trim().toLowerCase();
  const rows = (deploys || []).filter((x) => !q || `${x.name} ${x.domain || ""} ${repoName(x.repo_url)}`.toLowerCase().includes(q));
  const waiting = (approvals || []).filter((a) => a.requested_by !== user.id).length;
  const hist = history?.id === openId ? history : null;
  const prev = previews?.id === openId ? previews : null;
  const log = logs?.id === openId ? logs : null;
  const hook = d ? `${window.location.origin}/api/webhooks/git/${d.id}/${d.webhook_secret}` : "";
  const notices = (
    <>
      {error && <div className="mb-3"><BtNotice kind="error" onClose={() => setError("")}>{error}</BtNotice></div>}
      {ok && <div className="mb-3"><BtNotice kind="ok" onClose={() => setOk("")}>{ok}</BtNotice></div>}
    </>
  );
  const field = (label: string, value: ReactNode) => <div key={label} className="py-1.5 flex gap-3"><span className="w-28 shrink-0 text-dark-300">{label}</span><span className="min-w-0 break-all">{value}</span></div>;
  const methods: Record<string, string> = { nixpacks: "Nixpacks", "auto-detect": t("自动识别", "Auto-detect"), compose: "Docker Compose", dockerfile: "Dockerfile" };
  const parts: [string, string][] = [["info", t("项目信息", "Overview")], ["history", t("部署历史", "History")], ["logs", t("运行日志", "Logs")], ["previews", t("预览环境", "Previews")], ["key", t("部署密钥", "Deploy key")], ["hook", "Webhook"]];

  return (
    <BtPage>
      <BtTabs active={tab} onChange={(k) => { setTab(k); setError(""); setOk(""); }}
        tabs={[{ key: "projects", label: t("Git 项目", "Projects"), count: deploys?.length }, { key: "approvals", label: t("部署审批", "Approvals"), count: approvals?.length }]}
        right={<Link className="bt-link" to="/git-deploys?view=orig">{t("原版页面", "Original page")}</Link>} />
      <BtCard>
        {!d && notices}
        {tab === "projects" && (
          <>
            {waiting > 0 && <div className="mb-3"><BtNotice kind="info">{t(`有 ${waiting} 个部署申请等你处理。`, `${waiting} deploy request(s) are waiting for you.`)} <button type="button" className="bt-link" onClick={() => setTab("approvals")}>{t("去处理", "Review")}</button></BtNotice></div>}
            {listErr && <div className="mb-3"><BtNotice kind="error">{failed(listErr)}</BtNotice></div>}
            <BtToolbar>
              <BtBtn kind="primary" onClick={() => setForm(blank())}>{t("添加项目", "Add project")}</BtBtn>
              <span className="flex-1" />
              <BtSearch value={search} onChange={setSearch} placeholder={t("请输入项目名、域名或仓库", "Search projects")} />
              <BtBtn disabled={busy === "refresh"} onClick={() => { void act("refresh", async () => {}); }}>{t("刷新", "Refresh")}</BtBtn>
            </BtToolbar>
            <BtTable rows={rows} columns={columns} rowKey={rowKey} loading={deploys === null} empty={listErr ? t("没有取到项目列表", "Projects unavailable") : q ? undefined : t("还没有 Git 项目，点「添加项目」开始", "No projects yet; add one to start")} />
            <ul className="bt-tips mt-3">
              <li>{t("部署会拉取代码、构建 Docker 镜像，再用新容器换掉旧的；构建失败时旧版本继续运行。", "A deploy pulls the code, builds an image and swaps the container. If the build fails the old version keeps running.")}</li>
              <li>{t("这里只列出你自己添加的、当前节点上的项目。", "Only your own projects on the current node are listed.")}</li>
            </ul>
          </>
        )}
        {tab === "approvals" && (
          <>
            {approvalsErr && <div className="mb-3"><BtNotice kind="error">{failed(approvalsErr)}</BtNotice></div>}
            <BtToolbar><span className="flex-1" /><BtBtn disabled={busy === "refresh"} onClick={() => { void act("refresh", async () => {}); }}>{t("刷新", "Refresh")}</BtBtn></BtToolbar>
            <BtTable rows={approvals || []} columns={approvalColumns} rowKey={rowKey} loading={approvals === null} empty={approvalsErr ? t("没有取到申请列表", "Requests unavailable") : t("没有等待处理的申请", "No pending requests")} />
            <ul className="bt-tips mt-3"><li>{t("开启了部署审批的项目，要由申请人以外的管理员同意才会部署。", "Protected projects deploy only after an administrator other than the requester approves.")}</li></ul>
          </>
        )}
      </BtCard>

      {d && (
        <BtDialog title={t(`项目详情：${d.name}`, `Project: ${d.name}`)} width={1040} onClose={() => { setDetailId(""); setError(""); setOk(""); }}>
          <div className="bt-side-tabs">
            <nav>{parts.map(([k, label]) => <button key={k} type="button" className={part === k ? "active" : undefined} onClick={() => { setPart(k); setError(""); setOk(""); }}>{label}</button>)}</nav>
            <section>
              {notices}
              {part === "info" && (
                <>
                  <BtToolbar>
                    <BtBtn kind="primary" disabled={building(d) || !!busy} onClick={() => deploy(d)}>{building(d) ? t("部署中…", "Deploying…") : t("部署", "Deploy")}</BtBtn>
                    {!isCompose(d) && d.status === "running" && <><BtBtn disabled={!!busy} onClick={() => lifecycle(d, "restart")}>{t("重启", "Restart")}</BtBtn><BtBtn disabled={!!busy} onClick={() => lifecycle(d, "stop")}>{t("停止", "Stop")}</BtBtn></>}
                    {!isCompose(d) && d.status === "stopped" && <BtBtn disabled={!!busy} onClick={() => run(d)}>{t("启动", "Start")}</BtBtn>}
                    <BtBtn onClick={() => setForm(formOf(d))}>{t("编辑", "Edit")}</BtBtn>
                    <span className="flex-1" />
                    <BtBtn kind="danger" onClick={() => remove(d)}>{t("删除", "Delete")}</BtBtn>
                  </BtToolbar>
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-x-8">
                    {field(t("状态", "Status"), statusOf(d))}
                    {field(t("仓库", "Repository"), maskRepo(d.repo_url))}
                    {field(t("分支", "Branch"), d.branch)}
                    {field(t("最近提交", "Last commit"), short(d.last_commit))}
                    {field(t("最近部署", "Last deploy"), localTime(d.last_deploy))}
                    {field(t("域名", "Domain"), d.domain || "-")}
                    {field("HTTPS", tlsOf(d) === "provided" ? t(`已登记的证书（${d.tls_certificate || "-"}）`, `Registered certificate (${d.tls_certificate || "-"})`) : tlsOf(d) === "acme" ? `Let's Encrypt（${d.ssl_email || "-"}）` : t("未启用", "Off"))}
                    {field(t("端口", "Ports"), t(`服务器 ${d.host_port} → 容器 ${d.container_port}`, `host ${d.host_port} → container ${d.container_port}`))}
                    {field(t("构建方式", "Build method"), methods[d.build_method] || d.build_method)}
                    {field("Dockerfile", d.dockerfile)}
                    {field(t("构建目录", "Build context"), d.build_context || ".")}
                    {field(t("构建前命令", "Pre-build"), d.pre_build_cmd || "-")}
                    {field(t("部署后命令", "Post-deploy"), d.post_deploy_cmd || "-")}
                    {field(t("推送时部署", "Deploy on push"), d.auto_deploy ? t("开启", "On") : t("关闭", "Off"))}
                    {field(t("定时部署", "Schedule"), d.deploy_cron ? `${d.deploy_cron} (UTC)` : "-")}
                    {field(t("部署审批", "Approval"), d.deploy_protected ? t("需要另一位管理员同意", "Another administrator must approve") : t("关闭", "Off"))}
                    {field(t("GitHub 令牌", "GitHub token"), d.github_token ? t("已保存", "Stored") : t("没有", "None"))}
                    {field(t("内存限制", "Memory limit"), d.memory_mb ? `${d.memory_mb} MB` : t("不限制", "None"))}
                    {field(t("CPU 限制", "CPU limit"), d.cpu_percent ? `${d.cpu_percent}%` : t("不限制", "None"))}
                    {field(t("预览保留", "Preview TTL"), d.preview_ttl_hours > 0 ? t(`${d.preview_ttl_hours} 小时`, `${d.preview_ttl_hours}h`) : t("不自动删除", "Kept"))}
                    {field(t("历史保留", "History kept"), d.history_retention > 0 ? t(`最近 ${d.history_retention} 条`, `Last ${d.history_retention}`) : t("全部", "All"))}
                    {field(t("持久目录", "Volumes"), d.volumes?.length ? d.volumes.join("、") : t("没有", "None"))}
                    {field(t("环境变量", "Variables"), Object.keys(d.env_vars || {}).join("、") || t("没有", "None"))}
                    {field(t("构建参数", "Build arguments"), pairs(d.build_args).map((p) => `${p.key}=${p.value}`).join("、") || t("没有", "None"))}
                  </div>
                </>
              )}
              {part === "history" && (
                <>
                  {hist?.err && <div className="mb-3"><BtNotice kind="error">{failed(hist.err)}</BtNotice></div>}
                  <BtTable rows={hist?.rows || []} columns={historyColumns(d)} rowKey={rowKey} loading={!hist} empty={hist?.err ? t("没有取到历史", "History unavailable") : t("还没有部署过", "Not deployed yet")} />
                  <ul className="bt-tips mt-3"><li>{t("最多显示最近 50 条。能回滚的是构建成功并留有镜像的记录；那次的镜像如果在 Docker 页被清理掉了，就回不去。Docker Compose 项目不能回滚，请重新部署。", "The latest 50. You can roll back to successful builds; it fails if that image has since been cleaned up in Docker. Compose projects are redeployed instead.")}</li></ul>
                </>
              )}
              {part === "logs" && (
                <>
                  <BtToolbar><span className="text-dark-300">{t("容器最近 200 行输出", "Last 200 lines from the container")}</span><span className="flex-1" /><BtBtn onClick={() => setRev((n) => n + 1)}>{t("刷新", "Refresh")}</BtBtn></BtToolbar>
                  {log?.err ? <BtNotice kind="error">{failed(log.err)}</BtNotice> : <pre className="bt-pre" style={{ maxHeight: 460, minHeight: 160 }}>{log ? log.text || (isCompose(d) ? t("Docker Compose 项目的日志请到 Docker 页看。", "See the Docker page for a Compose project's logs.") : d.container_id ? t("没有日志", "No logs") : t("还没有容器，先部署一次。", "No container yet; deploy first.")) : t("加载中…", "Loading…")}</pre>}
                </>
              )}
              {part === "previews" && (
                <>
                  {prev?.err && <div className="mb-3"><BtNotice kind="error">{failed(prev.err)}</BtNotice></div>}
                  <BtTable rows={prev?.rows || []} columns={previewColumns(d)} rowKey={rowKey} loading={!prev} empty={prev?.err ? t("没有取到预览环境", "Previews unavailable") : t("没有预览环境", "No previews")} />
                  <ul className="bt-tips mt-3"><li>{t(`开启「推送时部署」并配好 Webhook 后，推送到 ${d.branch} 以外的分支会自动建一个预览环境；删除分支时一起删除。`, `With deploy on push and the webhook set up, pushing a branch other than ${d.branch} creates a preview; deleting the branch removes it.`)}</li></ul>
                </>
              )}
              {part === "key" && (
                <>
                  <p className="mb-3">{t("私有仓库要把下面的公钥加到仓库的「部署密钥」里（只读即可），仓库地址要用 SSH 形式。", "For private repositories add this public key to the repository's deploy keys (read-only) and use an SSH URL.")}</p>
                  {d.deploy_key_public ? <pre className="bt-pre">{d.deploy_key_public}</pre> : <div className="bt-empty">{t("还没有生成密钥", "No key yet")}</div>}
                  <div className="flex gap-3 mt-3">
                    {d.deploy_key_public && <BtBtn onClick={() => { void copy(d.deploy_key_public!); }}>{t("复制公钥", "Copy")}</BtBtn>}
                    <BtBtn kind={d.deploy_key_public ? "default" : "primary"} disabled={!!busy} onClick={() => {
                      if (!d.deploy_key_public) return void act("key", () => keygen(d), t("密钥已生成，请把公钥加到仓库里", "Key generated; add it to the repository"));
                      setAsk({ title: t("重新生成密钥", "Regenerate key"), ok: t("重新生成", "Regenerate"), done: t("新密钥已生成，请到仓库里换上新的公钥", "New key generated; replace the old one in the repository"), run: () => keygen(d),
                        text: t(`确定重新生成「${d.name}」的部署密钥吗？旧密钥立即作废、不能恢复；在仓库里换上新公钥之前，拉取代码会失败。正在运行的版本不受影响。`, `Regenerate the deploy key of ${d.name}? The old key is gone for good, and pulling code fails until you add the new one to the repository. The running version is not affected.`) });
                    }}>{busy === "key" ? t("生成中…", "Generating…") : d.deploy_key_public ? t("重新生成", "Regenerate") : t("生成密钥", "Generate key")}</BtBtn>
                  </div>
                </>
              )}
              {part === "hook" && (d.auto_deploy ? (
                <>
                  <p className="mb-3">{t("把这个地址填到代码仓库的 Webhook 里，事件选「推送」：", "Add this URL to your Git provider's webhooks for push events:")}</p>
                  <pre className="bt-pre">{showHook ? hook : hook.replace(d.webhook_secret, "●".repeat(12))}</pre>
                  <div className="flex gap-3 mt-3"><BtBtn onClick={() => setShowHook(!showHook)}>{showHook ? t("隐藏", "Hide") : t("显示", "Show")}</BtBtn><BtBtn onClick={() => { void copy(hook); }}>{t("复制地址", "Copy URL")}</BtBtn></div>
                  <ul className="bt-tips mt-3"><li>{t("地址里带着密钥，拿到它的人就能触发部署，不要公开。", "The URL contains a secret; anyone holding it can trigger deploys.")}</li></ul>
                </>
              ) : (
                <div className="bt-empty">{t("没有开启「推送时部署」。", "Deploy on push is off.")} <button type="button" className="bt-link" onClick={() => setForm(formOf(d))}>{t("去编辑里开启", "Turn it on in Edit")}</button></div>
              ))}
            </section>
          </div>
        </BtDialog>
      )}

      {output && d && (
        <BtDialog title={t(`部署输出：${short(output.commit_hash)}`, `Deploy output: ${short(output.commit_hash)}`)} width={860} onClose={() => setOutput(null)}
          footer={<>{output.status === "failed" && <BtBtn disabled={ai[output.id]?.loading} onClick={() => { void explain(d, output); }}>{ai[output.id]?.loading ? t("分析中…", "Explaining…") : t("用 AI 分析原因", "Explain with AI")}</BtBtn>}<BtBtn kind="primary" onClick={() => setOutput(null)}>{t("关闭", "Close")}</BtBtn></>}>
          {ai[output.id]?.error && <div className="mb-3"><BtNotice kind="error">{ai[output.id].error}</BtNotice></div>}
          {ai[output.id]?.text && <div className="mb-3"><BtNotice kind="info"><div className="font-medium mb-1">{t("AI 分析", "AI diagnosis")}（{ai[output.id].provider}）</div><div className="whitespace-pre-wrap">{ai[output.id].text}</div></BtNotice></div>}
          <pre className="bt-pre" style={{ maxHeight: 460 }}>{output.output}</pre>
          {output.status === "failed" && <ul className="bt-tips mt-3"><li>{t("AI 分析会把这段输出发给你在「设置」里配置的 AI 服务商。", "AI diagnosis sends this output to the provider configured in Settings.")}</li></ul>}
        </BtDialog>
      )}

      {form && <DeployForm initial={form} onClose={() => setForm(null)} onSaved={(msg) => { setForm(null); void act("save", async () => msg); }} />}

      {ask && (
        <BtConfirm title={ask.title} danger={!ask.safe} busy={busy === "ask"} okText={ask.ok} onCancel={() => { if (busy !== "ask") setAsk(null); }}
          onOk={async () => {
            const a = ask;
            await act("ask", async () => {
              const msg = await a.run();
              return typeof msg === "string" ? msg : undefined;
            }, a.done);
            setAsk(null);
          }}>
          <p>{ask.text}</p>
        </BtConfirm>
      )}

      {progress && (
        <BtDialog live title={progress.title} width={680} onClose={() => { setProgress(null); void reload(); }} footer={<BtBtn kind="primary" onClick={() => { setProgress(null); void reload(); }}>{t("关闭", "Close")}</BtBtn>}>
          <ProvisionLog key={progress.id} sseUrl={`/api/git-deploys/deploy/${progress.id}/log`} onComplete={() => { void reload(); }} />
          <ul className="bt-tips"><li>{t("关掉这个窗口不会中断部署，结果可以在部署历史里看。", "Closing this window does not stop the deploy; see the history for the result.")}</li></ul>
        </BtDialog>
      )}
    </BtPage>
  );
}
