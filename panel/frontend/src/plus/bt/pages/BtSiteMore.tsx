// 站点设置里不常用的那些页签：SSL、流量限制、应用启动、PHP 扩展、缓存、SFTP 与隔离、
// WAF 与响应头、预发布、统计与体检、环境变量，以及克隆、转移、切换类型和删除。
// 全部走原版的 /api/sites/{id}/…；由 BtSiteSettings 按页签名渲染。
import { useCallback, useEffect, useState, type ReactNode } from "react";
import { Link, useNavigate } from "react-router-dom";
import { api, ApiError } from "../../../api";
import { useAuth } from "../../../context/AuthContext";
import { BtBtn, BtConfirm, BtNotice, BtRow, BtState, errText, localTime, useT } from "../kit";

export interface FullSite {
  id: string; domain: string; runtime: string; status: string; enabled: boolean;
  proxy_port: number | null; app_command: string | null; php_version: string | null; php_preset: string | null;
  ssl_enabled: boolean; ssl_expiry: string | null;
  rate_limit: number | null; max_upload_mb: number; bandwidth_quota_mb: number | null; bandwidth_suspended_at: string | null;
  php_memory_mb: number; php_max_workers: number; custom_nginx: string | null;
  parent_site_id: string | null; synced_at: string | null;
  fastcgi_cache: boolean; redis_cache: boolean; redis_db: number;
  waf_enabled: boolean; waf_mode: string; csp_policy: string | null; permissions_policy: string | null; bot_protection: string;
  sftp_enabled: boolean; sftp_uid: number | null; isolated: boolean; isolation_note: string | null; created_at: string;
}
export const MORE_TABS = ["ssl", "limits", "app", "ext", "cache", "sftp", "guard", "staging", "stats", "env", "manage"];

interface Ask { title: string; text: string; ok: string; done: string; danger?: boolean; run: () => Promise<unknown> }
interface Staging { exists: boolean; site?: FullSite; disk_usage_bytes?: number }
interface Stats { requests: number; unique_ips: number; bandwidth_mb?: number; top_pages?: { path: string; count: number }[]; status_codes?: Record<string, number> }
interface Summary { ssl_status: { enabled: boolean; days_until_expiry: number | null }; backup_freshness: { hours_since: number | null }; uptime: { status: string | null; monitor_enabled: boolean }; score: number }
interface WafEvent { timestamp: string; client_ip: string; uri: string; rule_message: string; action: string }
interface AppState { state: string; log: string[] }

const CSP: [string, string][] = [
  ["WordPress", "default-src 'self'; script-src 'self' 'unsafe-inline' 'unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data: https:; font-src 'self' data:; connect-src 'self';"],
  ["SPA", "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: https:; connect-src 'self' https:; font-src 'self';"],
  ["Strict", "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; font-src 'self'; connect-src 'self'; base-uri 'self'; form-action 'self';"],
];
const int = (s: string) => (s.trim() ? parseInt(s, 10) || null : null);
const H = ({ children }: { children: ReactNode }) => <h3 className="font-semibold text-dark-50 mt-6 mb-3 first:mt-0">{children}</h3>;
const Tips = ({ items }: { items: string[] }) => <ul className="bt-tips mt-3">{items.map((x) => <li key={x}>{x}</li>)}</ul>;

export function SiteMore({ id, tab, onChanged, onLeave }: { id: string; tab: string; onChanged: () => void; onLeave: () => void }) {
  const t = useT();
  const navigate = useNavigate();
  const { user } = useAuth();
  const isAdmin = user?.role === "admin";
  // client 账号可以管理自己的站点，但不能占用新域名：克隆和预发布都会被后端拒绝
  const isClient = user?.role === "client";
  const [site, setSite] = useState<FullSite | null>(null);
  const [failed, setFailed] = useState("");
  const [busy, setBusy] = useState("");
  const [note, setNote] = useState<{ kind: "ok" | "error"; text: string } | null>(null);
  const [ask, setAsk] = useState<Ask | null>(null);

  const [issuer, setIssuer] = useState<{ provenance: string; issuer: string | null } | null>(null);
  const [cert, setCert] = useState({ certificate: "", private_key: "" });
  const [limits, setLimits] = useState({ rate: "", upload: "", quota: "", mem: "", workers: "", nginx: "" });
  const [usage, setUsage] = useState<{ used_bytes_this_month: number; year_month: string } | null>(null);
  const [appForm, setAppForm] = useState({ command: "", port: "" });
  const [app, setApp] = useState<AppState | null>(null);
  const [exts, setExts] = useState<{ installed: string[]; available: string[] } | null>(null);
  const [sftpPass, setSftpPass] = useState("");
  const [waf, setWaf] = useState<{ installed: boolean; available: boolean | null; unavailable_reason?: string | null } | null>(null);
  const [events, setEvents] = useState<WafEvent[] | null>(null);
  const [heads, setHeads] = useState({ csp: "", perms: "" });
  const [staging, setStaging] = useState<Staging | null>(null);
  const [stageDomain, setStageDomain] = useState("");
  const [stats, setStats] = useState<Stats | null>(null);
  const [summary, setSummary] = useState<Summary | null>(null);
  const [health, setHealth] = useState<{ healthy: boolean; status: number; response_time_ms: number } | null>(null);
  const [vars, setVars] = useState<{ key: string; value: string }[] | null>(null);
  const [showVars, setShowVars] = useState(false);
  const [cloneTo, setCloneTo] = useState("");
  const [accounts, setAccounts] = useState<{ id: string; email: string; role: string }[]>([]);
  const [owner, setOwner] = useState("");
  const [phpList, setPhpList] = useState<string[]>([]);
  const [phpTo, setPhpTo] = useState("");

  const take = useCallback((s: FullSite) => {
    setSite(s);
    setLimits({ rate: s.rate_limit ? String(s.rate_limit) : "", upload: String(s.max_upload_mb), quota: s.bandwidth_quota_mb ? String(s.bandwidth_quota_mb) : "", mem: String(s.php_memory_mb), workers: String(s.php_max_workers), nginx: s.custom_nginx || "" });
    setAppForm({ command: s.app_command || "", port: s.proxy_port ? String(s.proxy_port) : "" });
    setHeads({ csp: s.csp_policy || "", perms: s.permissions_policy || "" });
  }, []);
  const reload = useCallback(async () => take(await api.get<FullSite>(`/sites/${id}`)), [id, take]);
  useEffect(() => { reload().catch((e) => setFailed(errText(e))); }, [reload]);

  const fail = (e: unknown) => setNote({ kind: "error", text: errText(e) });
  const loadStaging = () => api.get<Staging>(`/sites/${id}/staging`).then(setStaging).catch(fail);
  const loadExts = (v: string) => api.get<{ installed: string[]; available: string[] }>(`/php/extensions/${v}`).then(setExts).catch(fail);
  const loadIssuer = () => api.get<{ provenance: string; issuer: string | null }>(`/sites/${id}/ssl`).then(setIssuer).catch(() => setIssuer(null));
  const loadVars = () => api.get<{ vars: { key: string; value: string }[] }>(`/sites/${id}/env`).then((d) => setVars(d.vars)).catch(fail);

  const ready = site !== null;
  useEffect(() => {
    if (!site) return;
    setNote(null);
    setSftpPass("");
    if (tab === "ssl" && site.ssl_enabled) void loadIssuer();
    if (tab === "limits") api.get<typeof usage>(`/sites/${id}/bandwidth-usage`).then(setUsage).catch(() => setUsage(null));
    if (tab === "app") api.get<AppState>(`/sites/${id}/app`).then(setApp).catch(fail);
    if (tab === "ext" && site.php_version) void loadExts(site.php_version);
    if (tab === "guard" && site.status === "active") api.get<typeof waf>(`/sites/${id}/waf`).then(setWaf).catch(() => setWaf(null));
    if (tab === "staging" && !site.parent_site_id) void loadStaging();
    if (tab === "stats") {
      api.get<Stats>(`/sites/${id}/stats`).then(setStats).catch(fail);
      api.get<Summary>(`/sites/${id}/health-summary`).then(setSummary).catch(() => setSummary(null));
    }
    if (tab === "env" && vars === null) void loadVars();
    if (tab === "manage") {
      if (isAdmin) api.get<typeof accounts>("/users").then((l) => setAccounts(l.filter((u) => u.role !== "suspended"))).catch(() => setAccounts([]));
      if (site.runtime === "static") api.get<{ versions: { version: string; installed: boolean; fpm_running: boolean }[] }>("/php/versions").then((d) => setPhpList(d.versions.filter((v) => v.installed && v.fpm_running).map((v) => v.version))).catch(fail);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab, ready]);

  if (failed) return <BtNotice kind="error">{failed}</BtNotice>;
  if (!site) return <div className="bt-empty">{t("加载中…", "Loading…")}</div>;

  /** 执行一个操作；成功后重新取站点，并通知列表刷新 */
  const run = async (key: string, fn: () => Promise<unknown>, done: string, refresh = true): Promise<boolean> => {
    setBusy(key);
    setNote(null);
    try {
      await fn();
      setNote({ kind: "ok", text: done });
      if (refresh) {
        await reload();
        onChanged();
      }
      return true;
    } catch (e) {
      fail(e);
      return false;
    } finally {
      setBusy("");
    }
  };
  const php = site.runtime === "php";
  const active = site.status === "active";
  const inactive = <BtNotice kind="info">{t("站点还没有创建完成，暂时不能修改这些设置。", "The site is not active yet; these settings are unavailable.")}</BtNotice>;

  // 站点上是别处签发的证书时，后端会拒绝覆盖并带上 foreign_certificate；只有这一种情况才给「仍然替换」
  const issue = async (kind: "http" | "dns" | "wild", force = false) => {
    setBusy(`ssl:${kind}`);
    setNote(null);
    try {
      if (kind === "http") await api.post(`/sites/${id}/ssl${force ? "?force=true" : ""}`);
      else await api.post(`/sites/${id}/ssl/dns01`, { wildcard: kind === "wild", force });
      setNote({ kind: "ok", text: t("证书已签发并部署", "Certificate issued and deployed") });
      await reload();
      void loadIssuer();
      onChanged();
    } catch (e) {
      if (!force && e instanceof ApiError && e.code === "foreign_certificate") {
        setAsk({ title: t("替换现有证书", "Replace the certificate"), danger: true, ok: t("仍然替换", "Replace anyway"), done: "", text: t(`${e.message} 替换后，原来的证书和私钥会被新证书覆盖。`, `${e.message} The current certificate and key will be overwritten.`), run: () => issue(kind, true) });
      } else fail(e);
    } finally {
      setBusy("");
    }
  };

  const saveLimits = () => run("limits", () => api.put(`/sites/${id}/limits`, {
    rate_limit: int(limits.rate), max_upload_mb: int(limits.upload) || 64, php_memory_mb: int(limits.mem) || 256,
    php_max_workers: int(limits.workers) || 5, custom_nginx: limits.nginx.trim() ? limits.nginx : null, bandwidth_quota_mb: int(limits.quota),
  }), t("已保存并生效。", "Saved and applied."));

  const createStaging = async (ack: boolean) => {
    setBusy("staging");
    setNote(null);
    try {
      await api.post(`/sites/${id}/staging`, { domain: stageDomain.trim() || undefined, ...(ack ? { acknowledge_shared_database: true } : {}) });
      setNote({ kind: "ok", text: t("预发布环境已创建", "Staging created") });
      await loadStaging();
      onChanged();
    } catch (e) {
      if (!ack && errText(e).includes("attached database")) {
        setAsk({ title: t("预发布会使用线上数据库", "Staging shares the live database"), danger: true, ok: t("仍然创建", "Create anyway"), done: "", text: t("这个站点挂着数据库。预发布只复制文件，不复制数据库：在预发布里的改动会直接写进线上数据库。确定仍然创建吗？", "This site has a database. Only files are copied: changes made on staging go straight into the live database. Create it anyway?"), run: () => createStaging(true) });
      } else fail(e);
    } finally {
      setBusy("");
    }
  };

  const appText: Record<string, string> = {
    unconfigured: t("还没有设置启动命令", "Not configured"), none: t("服务器上没有这个服务", "No service on this server"), running: t("运行中", "Running"),
    not_listening: t("已启动，但端口没有响应", "Started, but the port does not answer"), stopped: t("没有运行", "Not running"), unknown: t("未知：请先更新节点代理", "Unknown: update the agent"),
  };
  const field = (label: string, key: keyof typeof limits, hint: string, min: number, max?: number) => (
    <BtRow label={label} hint={hint}><input className="bt-input" style={{ width: 200 }} type="number" min={min} max={max} value={limits[key]} onChange={(e) => setLimits({ ...limits, [key]: e.target.value })} aria-label={label} /></BtRow>
  );
  const s2 = staging?.site;
  const used = usage ? usage.used_bytes_this_month / 1048576 : 0;

  return (
    <div>
      {note && !ask && <div className="mb-4"><BtNotice kind={note.kind} onClose={() => setNote(null)}>{note.text}</BtNotice></div>}

      {tab === "ssl" && (
        <div>
          <BtNotice kind={site.ssl_enabled ? "ok" : "info"}>
            {site.ssl_enabled
              ? <>{issuer?.provenance === "dockpanel" ? t("已部署 Let's Encrypt 证书", "Let's Encrypt certificate deployed") : issuer?.provenance === "foreign" && issuer.issuer ? t(`已部署证书，签发者：${issuer.issuer}`, `Certificate deployed, issued by ${issuer.issuer}`) : t("已部署证书", "A certificate is deployed")}{site.ssl_expiry && t(`，到期时间 ${localTime(site.ssl_expiry)}`, `, expires ${localTime(site.ssl_expiry)}`)}</>
              : t("这个站点还没有部署证书。", "No certificate deployed yet.")}
          </BtNotice>
          {issuer?.provenance === "foreign" && <p className="mt-3 text-warn-500">{t("这张证书不是面板签发的，面板不会自动续签。到期前请在原来的地方续好，再粘贴到下面。", "The panel did not issue this certificate and will not renew it. Renew it where it was issued, then paste it below.")}</p>}
          {!active ? <div className="mt-4">{inactive}</div> : (
            <>
              <H>Let's Encrypt</H>
              <div className="flex flex-wrap gap-2">
                <BtBtn kind="primary" disabled={!!busy} onClick={() => { void issue("http"); }}>{busy === "ssl:http" ? t("申请中…", "Requesting…") : t("文件验证", "HTTP validation")}</BtBtn>
                <BtBtn disabled={!!busy} onClick={() => { void issue("dns"); }}>{busy === "ssl:dns" ? t("申请中…", "Requesting…") : t("DNS 验证（Cloudflare）", "DNS validation (Cloudflare)")}</BtBtn>
                <BtBtn disabled={!!busy} onClick={() => { void issue("wild"); }}>{busy === "ssl:wild" ? t("申请中…", "Requesting…") : t("通配符证书（Cloudflare）", "Wildcard (Cloudflare)")}</BtBtn>
              </div>
              <Tips items={[
                t("文件验证：域名要已经解析到本机，并且 80 端口能从公网访问。", "HTTP validation: the domain must resolve here and port 80 must be reachable."),
                t(`DNS 验证：80 端口不通时用；通配符证书覆盖 *.${site.domain}。两种都要先在「DNS」页添加带 API 令牌的 Cloudflare 域名。`, `DNS validation works without port 80; the wildcard covers *.${site.domain}. Both need the Cloudflare zone and its API token on the DNS page.`),
                t("面板签发的证书到期前会自动续签。", "Certificates issued by the panel renew by themselves."),
              ]} />
              <H>{t("使用自己的证书", "Use your own certificate")}</H>
              <div className="grid sm:grid-cols-2 gap-3">
                <textarea className="bt-input bt-code" rows={8} spellCheck={false} value={cert.private_key} onChange={(e) => setCert({ ...cert, private_key: e.target.value })} placeholder={t("密钥（KEY）", "Private key (KEY)")} aria-label={t("密钥（KEY）", "Private key")} autoComplete="off" />
                <textarea className="bt-input bt-code" rows={8} spellCheck={false} value={cert.certificate} onChange={(e) => setCert({ ...cert, certificate: e.target.value })} placeholder={t("证书（PEM 格式，含中间证书）", "Certificate (PEM, with the chain)")} aria-label={t("证书（PEM 格式）", "Certificate")} />
              </div>
              <div className="mt-3"><BtBtn kind="primary" disabled={!cert.certificate.trim() || !cert.private_key.trim() || !!busy} onClick={() => {
                const go = async () => { if (await run("upload", () => api.post(`/sites/${id}/ssl/upload`, cert), t("证书已保存并部署", "Certificate installed"))) { setCert({ certificate: "", private_key: "" }); void loadIssuer(); } };
                if (site.ssl_enabled) setAsk({ title: t("替换现有证书", "Replace the certificate"), danger: true, ok: t("替换", "Replace"), done: "", text: t("确定用粘贴的证书替换当前证书吗？原来的证书和私钥会被覆盖；自己上传的证书要自己续期。", "Replace the current certificate? It is overwritten, and you renew uploaded certificates yourself."), run: go });
                else void go();
              }}>{busy === "upload" ? t("保存中…", "Saving…") : t("保存证书", "Save")}</BtBtn></div>
            </>
          )}
        </div>
      )}

      {tab === "limits" && (!active ? inactive : (
        <div>
          {site.bandwidth_suspended_at && <div className="mb-4"><BtNotice kind="error">{t(`本月流量超出配额，站点已在 ${localTime(site.bandwidth_suspended_at)} 自动停用。提高或清空配额后会立即恢复。`, `Disabled at ${localTime(site.bandwidth_suspended_at)} for exceeding its quota; raise or clear the quota to restore it.`)}</BtNotice></div>}
          {field(t("单 IP 频率", "Rate per IP"), "rate", t("次/秒，1–10000，留空 = 不限制", "requests/s, 1–10000, empty = unlimited"), 1, 10000)}
          {field(t("上传上限", "Upload limit"), "upload", "MB，1–10240", 1, 10240)}
          {field(t("每月流量", "Monthly traffic"), "quota", t("MB，留空 = 不限制；超出后站点自动停用，下个月恢复", "MB, empty = unlimited; the site is disabled when exceeded, until next month"), 1)}
          {php && field(t("PHP 内存", "PHP memory"), "mem", "MB，32–4096", 32, 4096)}
          {php && field(t("PHP 进程数", "PHP workers"), "workers", "1–100", 1, 100)}
          <BtRow label={t("附加指令", "Extra directives")} hint={t("写进 server 块的 nginx 指令，保存前会检查；和「配置文件」里的自定义配置各存各的。", "nginx directives for the server block, validated first; stored separately from the Config file tab.")}>
            <textarea className="bt-input bt-code" rows={3} spellCheck={false} value={limits.nginx} onChange={(e) => setLimits({ ...limits, nginx: e.target.value })} aria-label={t("附加指令", "Extra directives")} />
          </BtRow>
          <BtRow label={t("本月已用", "Used this month")}><span className="pt-1.5">{usage ? `${used.toFixed(1)} MB${site.bandwidth_quota_mb ? ` / ${site.bandwidth_quota_mb} MB` : ""}（${usage.year_month}）` : "-"}</span></BtRow>
          <BtRow label=""><span><BtBtn kind="primary" disabled={!!busy} onClick={() => { void saveLimits(); }}>{busy === "limits" ? t("保存中…", "Saving…") : t("保存", "Save")}</BtBtn></span></BtRow>
        </div>
      ))}

      {tab === "app" && (
        <div>
          <BtRow label={t("应用状态", "State")}><span className="pt-1.5 flex items-center gap-3"><span className={app?.state === "running" ? "text-rust-400" : "text-warn-500"}>{app ? appText[app.state] || app.state : "-"}</span>
            <button type="button" className="bt-link" onClick={() => { api.get<AppState>(`/sites/${id}/app`).then(setApp).catch(fail); }}>{t("刷新", "Refresh")}</button></span></BtRow>
          <BtRow label={t("启动命令", "Start command")} required><input className="bt-input font-mono" value={appForm.command} onChange={(e) => setAppForm({ ...appForm, command: e.target.value })} placeholder={site.runtime === "node" ? "npm start" : "gunicorn app:app"} /></BtRow>
          <BtRow label={t("端口", "Port")} hint={t("1024–65535，留空自动分配", "1024–65535, empty = automatic")}><input className="bt-input" style={{ width: 200 }} type="number" min={1024} max={65535} value={appForm.port} onChange={(e) => setAppForm({ ...appForm, port: e.target.value })} /></BtRow>
          <BtRow label=""><span><BtBtn kind="primary" disabled={!appForm.command.trim() || !site.enabled || !!busy} title={site.enabled ? undefined : t("先启动站点", "Start the site first")}
            onClick={() => { void run("app", async () => { await api.put(`/sites/${id}/app`, { app_command: appForm.command, proxy_port: int(appForm.port) }); setApp(await api.get<AppState>(`/sites/${id}/app?wait=true`)); }, t("已保存，应用已重启", "Saved; the app was restarted")); }}>{busy === "app" ? t("启动中…", "Starting…") : t("保存并重启", "Save and restart")}</BtBtn></span></BtRow>
          {app && app.state !== "running" && app.log.length > 0 && <pre className="bt-pre" style={{ maxHeight: 240 }}>{app.log.join("\n")}</pre>}
          <Tips items={[
            t("端口通过 PORT 环境变量传给应用，应用要监听 127.0.0.1 或 0.0.0.0。", "The port is passed as PORT; listen on 127.0.0.1 or 0.0.0.0."),
            site.runtime === "node" ? t("依赖不会自动安装：第一次保存后在站点终端执行 npm install --no-save，再保存一次。", "Packages are not installed for you: run npm install --no-save in the site terminal, then save again.") : t("依赖不会自动安装：在站点终端执行 python3 -m venv venv 和 venv/bin/pip install -r requirements.txt，再保存一次。", "Packages are not installed for you: create venv and pip install in the site terminal, then save again."),
            t("应用只能往站点的 data/ 目录写文件。", "The app can only write inside data/."),
          ]} />
        </div>
      )}

      {tab === "ext" && (
        <div>
          {!exts ? <div className="bt-empty">{note ? t("没有取到扩展列表", "Could not load the list") : t("加载中…", "Loading…")}</div> : (
            <table className="bt-table">
              <thead><tr><th>{t("扩展", "Extension")}</th><th>{t("状态", "Status")}</th><th style={{ textAlign: "right" }}>{t("操作", "Actions")}</th></tr></thead>
              <tbody>
                {exts.available.filter((x) => !exts.installed.includes(x)).map((x) => (
                  <tr key={x}><td className="font-mono">{x}</td><td className="text-dark-300">{t("未安装", "Not installed")}</td><td style={{ textAlign: "right" }}>
                    <button type="button" className="bt-link" disabled={!!busy} onClick={() => setAsk({ title: t("安装扩展", "Install extension"), ok: t("安装", "Install"), done: t(`扩展 ${x} 已安装`, `${x} installed`), text: t(`给 PHP ${site.php_version} 安装 ${x}？这台服务器上所有使用这个版本的站点都会加载它。`, `Install ${x} for PHP ${site.php_version}? Every site using that version loads it.`), run: async () => { await api.post("/php/extensions/install", { version: site.php_version, extension: x }); await loadExts(site.php_version!); } })}>{t("安装", "Install")}</button></td></tr>
                ))}
                {exts.installed.map((x) => <tr key={x}><td className="font-mono">{x}</td><td className="text-rust-400">{t("已安装", "Installed")}</td><td /></tr>)}
              </tbody>
            </table>
          )}
        </div>
      )}

      {tab === "cache" && (!active ? inactive : (
        <div>
          <BtRow label={t("页面缓存", "Page cache")} hint={t("nginx 缓存 PHP 输出的页面；已登录用户和 POST 请求自动跳过。", "nginx caches PHP output; logged-in users and POST requests bypass it.")}>
            <span className="flex items-center gap-3">
              <BtState on={site.fastcgi_cache} onText={t("已开启", "On")} offText={t("已关闭", "Off")} />
              <BtBtn disabled={!!busy} onClick={() => { void run("fcgi", () => api.put(`/sites/${id}/fastcgi-cache`, { enabled: !site.fastcgi_cache }), site.fastcgi_cache ? t("页面缓存已关闭", "Page cache off") : t("页面缓存已开启", "Page cache on")); }}>{site.fastcgi_cache ? t("关闭", "Turn off") : t("开启", "Turn on")}</BtBtn>
              {site.fastcgi_cache && <BtBtn disabled={!!busy} onClick={() => { void run("fcgi", () => api.post(`/sites/${id}/fastcgi-cache/purge`), t("页面缓存已清空", "Page cache purged"), false); }}>{t("清空缓存", "Purge")}</BtBtn>}
            </span>
          </BtRow>
          <BtRow label={t("Redis 缓存", "Redis cache")} hint={site.redis_cache ? t(`使用独立的 Redis 库 ${site.redis_db}`, `Uses Redis database ${site.redis_db}`) : t("把数据库查询等对象缓存到 Redis，每个站点用独立的库。", "Object cache in Redis; each site gets its own database.")}>
            <span className="flex items-center gap-3">
              <BtState on={site.redis_cache} onText={t("已开启", "On")} offText={t("已关闭", "Off")} />
              <BtBtn disabled={!!busy} onClick={() => { void run("redis", () => api.put(`/sites/${id}/redis-cache`, { enabled: !site.redis_cache }), site.redis_cache ? t("Redis 缓存已关闭", "Redis cache off") : t("Redis 缓存已开启", "Redis cache on")); }}>{site.redis_cache ? t("关闭", "Turn off") : t("开启", "Turn on")}</BtBtn>
              {site.redis_cache && <BtBtn disabled={!!busy} onClick={() => setAsk({ title: t("清空 Redis 缓存", "Flush Redis"), danger: true, ok: t("清空", "Flush"), done: t("Redis 缓存已清空", "Redis flushed"), text: t(`确定清空 Redis 库 ${site.redis_db} 吗？里面的内容全部删除；如果登录会话也存在这里，用户需要重新登录。`, `Flush Redis database ${site.redis_db}? Everything in it is deleted, sessions included.`), run: () => api.post(`/sites/${id}/redis-cache/purge`) })}>{t("清空缓存", "Flush")}</BtBtn>}
            </span>
          </BtRow>
        </div>
      ))}

      {tab === "sftp" && (!active ? inactive : (
        <div>
          <BtRow label={t("SFTP 账号", "SFTP login")} hint={t("只能访问这个站点自己的文件。", "Limited to this site's own files.")}>
            <span className="flex items-center gap-3">
              <BtState on={site.sftp_enabled} onText={t("已开启", "On")} offText={t("已关闭", "Off")} />
              <BtBtn disabled={!!busy} onClick={() => setAsk(site.sftp_enabled
                ? { title: t("关闭 SFTP", "Disable SFTP"), danger: true, ok: t("关闭", "Disable"), done: t("SFTP 已关闭", "SFTP disabled"), text: t("关闭后这个账号不能再登录；站点文件和运行不受影响，之后可以再打开。", "The login stops working; files and the running site are unaffected."), run: () => api.post(`/sites/${id}/sftp/disable`) }
                : { title: t("开启 SFTP", "Enable SFTP"), ok: t("开启", "Enable"), done: t("SFTP 已开启，点「重置密码」取得登录密码", "SFTP enabled; reset the password to get one"), text: t("开启后，如果站点还没有自己的系统账号，会新建一个，并把站点文件的所有者改成它。", "If the site has no system account yet, one is created and its files are re-owned."), run: () => api.post(`/sites/${id}/sftp/enable`) })}>{site.sftp_enabled ? t("关闭", "Disable") : t("开启", "Enable")}</BtBtn>
            </span>
          </BtRow>
          {site.sftp_enabled && site.sftp_uid !== null && (
            <>
              <BtRow label={t("连接信息", "Connection")}><span className="pt-1.5 font-mono">sftp{site.sftp_uid} @ {site.domain} : 22</span></BtRow>
              <BtRow label={t("登录密码", "Password")} hint={t("面板不保存密码，忘记了只能重置。", "Not stored by the panel; reset it if lost.")}>
                <span><BtBtn disabled={!!busy} onClick={() => setAsk({ title: t("重置 SFTP 密码", "Reset the password"), danger: true, ok: t("重置", "Reset"), done: t("密码已重置", "Password reset"), text: t("旧密码立即失效，新密码只显示一次。确定重置吗？", "The old password stops working; the new one is shown once. Continue?"), run: async () => { setSftpPass((await api.post<{ password: string }>(`/sites/${id}/sftp/reset-password`)).password); } })}>{t("重置密码", "Reset password")}</BtBtn></span>
              </BtRow>
              {sftpPass && <BtNotice kind="info" onClose={() => setSftpPass("")}>{t("新密码（只显示这一次）：", "New password (shown once): ")}<span className="font-mono select-all">{sftpPass}</span> <button type="button" className="bt-link ml-2" onClick={() => { navigator.clipboard.writeText(sftpPass).catch(fail); }}>{t("复制", "Copy")}</button></BtNotice>}
            </>
          )}
          <BtRow label={t("站点隔离", "Isolation")} hint={site.isolated ? t("站点以自己的系统账号运行，其他站点读不到它的文件。", "Runs as its own account; other sites cannot read its files.") : site.isolation_note || t("还没有和本机其他站点隔开。", "Not closed to the other sites on this server.")}>
            <span className="flex items-center gap-3">
              <BtState on={site.isolated} onText={t("已隔离", "Isolated")} offText={t("未隔离", "Not isolated")} />
              {!site.isolated && <BtBtn disabled={!!busy} onClick={() => setAsk({ title: t("隔离站点", "Isolate the site"), ok: t("隔离", "Isolate"), done: t("已执行，结果见「站点隔离」一行", "Done; see the Isolation row"), text: t("会给站点建一个自己的系统账号，把文件交给它，并关闭目录。面板以外以 www 用户往这个目录写文件的程序会失去权限。面板里不能撤销。", "Creates an account for the site, moves its files to it and closes the folder. Anything outside the panel writing there as the web user loses access. It cannot be undone in the panel."), run: () => api.post(`/sites/${id}/isolate`) })}>{t("隔离", "Isolate")}</BtBtn>}
            </span>
          </BtRow>
        </div>
      ))}

      {tab === "guard" && (
        <div>
          {active && (
            <>
              <H>{t("ModSecurity 防火墙", "ModSecurity WAF")}</H>
              {waf && !waf.installed && !site.waf_enabled && <div className="mb-3"><BtNotice kind="info">{waf.available === false ? waf.unavailable_reason || t("这台服务器的系统不支持。", "Not available on this server's OS.") : <>{t("这台服务器还没有安装 ModSecurity，先到原版的面板设置里安装。", "ModSecurity is not installed; install it from the original settings first.")} <Link className="bt-link" to="/settings?view=orig" onClick={onLeave}>{t("去安装", "Open")}</Link></>}</BtNotice></div>}
              <div className="flex flex-wrap items-center gap-3">
                <BtState on={site.waf_enabled} onText={site.waf_mode === "prevention" ? t("拦截中", "Blocking") : t("只记录", "Detecting")} offText={t("已关闭", "Off")} />
                <BtBtn disabled={!!busy || (!site.waf_enabled && waf !== null && !waf.installed)} onClick={() => { void run("waf", () => api.put(`/sites/${id}/waf`, { enabled: !site.waf_enabled, mode: "detection" }), site.waf_enabled ? t("WAF 已关闭", "WAF off") : t("WAF 已开启（只记录，不拦截）", "WAF on (detection)")); }}>{site.waf_enabled ? t("关闭", "Turn off") : t("开启", "Turn on")}</BtBtn>
                {site.waf_enabled && (
                  <>
                    <BtBtn disabled={!!busy} onClick={() => { const m = site.waf_mode === "prevention" ? "detection" : "prevention"; void run("waf", () => api.put(`/sites/${id}/waf`, { enabled: true, mode: m }), m === "prevention" ? t("已改为拦截", "Now blocking") : t("已改为只记录", "Now detecting")); }}>{site.waf_mode === "prevention" ? t("改为只记录", "Detect only") : t("改为拦截", "Block")}</BtBtn>
                    <BtBtn disabled={!!busy} onClick={() => { void run("waflog", async () => setEvents((await api.get<{ events: WafEvent[] }>(`/sites/${id}/waf/logs`)).events || []), t("拦截记录已刷新", "Events loaded"), false); }}>{t("查看记录", "View events")}</BtBtn>
                  </>
                )}
              </div>
              {events && (
                <div className="bt-table-wrap mt-3" style={{ maxHeight: 260, overflow: "auto" }}><table className="bt-table">
                  <thead><tr><th>{t("时间", "Time")}</th><th>IP</th><th>URI</th><th>{t("规则", "Rule")}</th><th>{t("动作", "Action")}</th></tr></thead>
                  <tbody>{events.map((e, i) => <tr key={i}><td>{e.timestamp?.slice(0, 19) || "-"}</td><td className="font-mono">{e.client_ip || "-"}</td><td className="font-mono">{e.uri || "-"}</td><td>{e.rule_message || "-"}</td><td>{e.action === "blocked" ? t("已拦截", "Blocked") : t("只记录", "Logged")}</td></tr>)}
                    {events.length === 0 && <tr><td colSpan={5}><div className="bt-empty">{t("没有记录", "No events")}</div></td></tr>}</tbody>
                </table></div>
              )}
              <Tips items={[t("使用 OWASP 规则集，防 SQL 注入、XSS 等。先用「只记录」观察一段时间，确认没有误伤再改成拦截。", "OWASP rules against SQL injection, XSS and more. Watch in detection mode before blocking.")]} />
            </>
          )}
          <H>{t("爬虫防护", "Bot protection")}</H>
          <div className="flex flex-wrap items-center gap-3">
            <select className="bt-select" style={{ width: 300 }} value={site.bot_protection || "off"} disabled={!!busy} aria-label={t("爬虫防护", "Bot protection")} onChange={(e) => { const mode = e.target.value; void run("bot", () => api.put(`/sites/${id}/bot-protection`, { mode }), t("爬虫防护已更新", "Bot protection updated")); }}>
              <option value="off">{t("关闭", "Off")}</option>
              <option value="rate-limit">{t("限速：每个 IP 每秒 5 次", "Rate limit: 5 req/s per IP")}</option>
              <option value="challenge">{t("浏览器验证（JS）", "JS challenge")}</option>
              <option value="block">{t("拦截已知恶意爬虫", "Block known bad bots")}</option>
            </select>
            <span className="text-dark-300">{t("改了立即生效；正常搜索引擎始终放行。", "Applies at once; search engines are always allowed.")}</span>
          </div>
          <H>{t("安全响应头", "Security headers")}</H>
          <BtRow label="CSP" hint={<span className="flex flex-wrap items-center gap-3">{t("填入预设：", "Presets: ")}{CSP.map(([n, v]) => <button key={n} type="button" className="bt-link" onClick={() => setHeads({ ...heads, csp: v })}>{n}</button>)}</span>}>
            <textarea className="bt-input bt-code" rows={3} spellCheck={false} value={heads.csp} onChange={(e) => setHeads({ ...heads, csp: e.target.value })} aria-label="Content-Security-Policy" />
          </BtRow>
          <BtRow label={t("权限策略", "Permissions")} hint="Permissions-Policy"><input className="bt-input font-mono" value={heads.perms} onChange={(e) => setHeads({ ...heads, perms: e.target.value })} placeholder="camera=(), microphone=(), geolocation=()" /></BtRow>
          <BtRow label=""><span><BtBtn kind="primary" disabled={!!busy} onClick={() => { void run("heads", () => api.put(`/sites/${id}/security-headers`, { csp_policy: heads.csp || null, permissions_policy: heads.perms || null }), t("响应头已保存", "Headers saved")); }}>{t("保存", "Save")}</BtBtn></span></BtRow>
        </div>
      )}

      {tab === "staging" && (site.parent_site_id ? <BtNotice kind="info">{t("这个站点本身就是预发布环境，不能再建一层。", "This site is itself a staging environment.")}</BtNotice> : !active ? inactive : (
        <div>
          {!staging ? <div className="bt-empty">{note ? t("没有取到预发布环境的状态", "Could not load the staging state") : t("加载中…", "Loading…")}</div> : staging.exists && s2 ? (
            <>
              <BtRow label={t("预发布域名", "Domain")}><span className="pt-1.5"><a className="bt-link" href={`http://${s2.domain}`} target="_blank" rel="noreferrer">{s2.domain}</a></span></BtRow>
              <BtRow label={t("上次同步", "Last synced")}><span className="pt-1.5">{s2.synced_at ? localTime(s2.synced_at) : t("没有同步过", "Never")}</span></BtRow>
              <BtRow label={t("占用空间", "Disk usage")}><span className="pt-1.5">{staging.disk_usage_bytes != null ? `${(staging.disk_usage_bytes / 1048576).toFixed(1)} MB` : "-"}</span></BtRow>
              <div className="flex flex-wrap gap-2 mt-4">
                <BtBtn kind="primary" disabled={!!busy} onClick={() => setAsk({ title: t("从线上同步", "Sync from production"), danger: true, ok: t("同步", "Sync"), done: t("已从线上同步到预发布", "Synced"), text: t("线上的文件会覆盖预发布里的文件，预发布里没发布的改动会丢失。确定同步吗？", "Production files overwrite staging; unpublished staging changes are lost."), run: async () => { await api.post(`/sites/${id}/staging/sync`); await loadStaging(); } })}>{t("从线上同步", "Sync from production")}</BtBtn>
                <BtBtn disabled={!!busy} onClick={() => setAsk({ title: t("发布到线上", "Push to production"), danger: true, ok: t("发布", "Push"), done: t("预发布已发布到线上", "Pushed to production"), text: t(`预发布的文件会覆盖线上站点 ${site.domain} 的文件，不能撤销。建议先备份站点。确定发布吗？`, `Staging files overwrite ${site.domain}. This cannot be undone; back up first.`), run: () => api.post(`/sites/${id}/staging/push`) })}>{t("发布到线上", "Push to production")}</BtBtn>
                <Link className="bt-btn bt-btn-default" to={`/sites/${s2.id}/files`} onClick={onLeave}>{t("文件", "Files")}</Link>
                <Link className="bt-btn bt-btn-default" to={`/terminal?site=${s2.id}`} onClick={onLeave}>{t("终端", "Terminal")}</Link>
                <BtBtn kind="danger" disabled={!!busy} onClick={() => setAsk({ title: t("删除预发布环境", "Delete staging"), danger: true, ok: t("删除", "Delete"), done: t("预发布环境已删除", "Staging deleted"), text: t(`确定删除预发布站点 ${s2.domain} 和它的全部文件吗？不能恢复，线上站点不受影响。`, `Delete ${s2.domain} and all its files? This cannot be undone; production is unaffected.`), run: async () => { await api.delete(`/sites/${id}/staging`); setStaging({ exists: false }); } })}>{t("删除", "Delete")}</BtBtn>
              </div>
            </>
          ) : isClient ? <div className="bt-empty">{t("没有预发布环境；你的账号不能新建域名，请联系管理员。", "No staging environment; your account cannot claim new domains.")}</div> : (
            <>
              <BtRow label={t("预发布域名", "Domain")} hint={t(`留空使用 staging.${site.domain}`, `Empty uses staging.${site.domain}`)}><input className="bt-input font-mono" value={stageDomain} onChange={(e) => setStageDomain(e.target.value)} placeholder={`staging.${site.domain}`} /></BtRow>
              <BtRow label=""><span><BtBtn kind="primary" disabled={!!busy} onClick={() => { void createStaging(false); }}>{busy === "staging" ? t("创建中…", "Creating…") : t("创建预发布环境", "Create staging")}</BtBtn></span></BtRow>
              <Tips items={[t("把站点文件复制一份到另一个域名，改好再发布回来。只复制文件，不复制数据库。", "Copies the site's files to another domain. Files only, not the database.")]} />
            </>
          )}
        </div>
      ))}

      {tab === "stats" && (
        <div>
          <div className="flex flex-wrap items-center gap-3 mb-4">
            <BtBtn disabled={busy === "health"} onClick={() => { void run("health", async () => { setHealth(null); setHealth(await api.get(`/sites/${id}/health`)); }, t("检查完成", "Checked"), false); }}>{busy === "health" ? t("检查中…", "Checking…") : t("立即检查", "Check now")}</BtBtn>
            {health && <span className={health.healthy ? "text-rust-400" : "text-danger-500"}>{health.healthy ? t("访问正常", "Healthy") : t("访问异常", "Unhealthy")}{health.status > 0 && ` · HTTP ${health.status} · ${health.response_time_ms} ms`}</span>}
          </div>
          {summary && (
            <dl className="bt-kv mb-4">
              <div><dt>{t("健康分", "Score")}</dt><dd className={summary.score >= 80 ? "text-rust-400" : summary.score >= 50 ? "text-warn-500" : "text-danger-500"}>{summary.score}</dd></div>
              <div><dt>{t("证书", "Certificate")}</dt><dd>{!summary.ssl_status.enabled ? t("未部署", "None") : summary.ssl_status.days_until_expiry != null ? t(`剩 ${summary.ssl_status.days_until_expiry} 天`, `${summary.ssl_status.days_until_expiry}d left`) : t("已部署", "Deployed")}</dd></div>
              <div><dt>{t("最近备份", "Last backup")}</dt><dd>{summary.backup_freshness.hours_since != null ? t(`${summary.backup_freshness.hours_since} 小时前`, `${summary.backup_freshness.hours_since}h ago`) : t("没有", "None")}</dd></div>
              <div><dt>{t("监控", "Monitor")}</dt><dd>{summary.uptime.monitor_enabled ? summary.uptime.status || "-" : t("未开启", "Off")}</dd></div>
            </dl>
          )}
          {stats && (
            <>
              <dl className="bt-kv mb-4">
                <div><dt>{t("请求数", "Requests")}</dt><dd>{stats.requests.toLocaleString()}</dd></div>
                <div><dt>{t("独立 IP", "Unique IPs")}</dt><dd>{stats.unique_ips.toLocaleString()}</dd></div>
                <div><dt>{t("流量", "Traffic")}</dt><dd>{stats.bandwidth_mb ?? 0} MB</dd></div>
              </dl>
              {Object.keys(stats.status_codes || {}).length > 0 && <p className="mb-3 flex flex-wrap gap-2">{Object.entries(stats.status_codes!).sort().map(([c, n]) => <span key={c} className="bt-tag">{c}：{n}</span>)}</p>}
              <table className="bt-table"><thead><tr><th>{t("访问最多的页面", "Top pages")}</th><th style={{ textAlign: "right" }}>{t("次数", "Hits")}</th></tr></thead>
                <tbody>{(stats.top_pages || []).map((p) => <tr key={p.path}><td className="font-mono break-all">{p.path}</td><td style={{ textAlign: "right" }}>{p.count}</td></tr>)}
                  {(stats.top_pages || []).length === 0 && <tr><td colSpan={2}><div className="bt-empty">{t("还没有访问记录", "No traffic yet")}</div></td></tr>}</tbody></table>
            </>
          )}
          <Tips items={[t("统计来自当前的访问日志文件，日志切割或清空后重新计数。", "Counted from the current access log; it restarts when the log is rotated or cleared.")]} />
        </div>
      )}

      {tab === "env" && (vars === null ? <div className="bt-empty">{note ? <button type="button" className="bt-link" onClick={() => { setNote(null); void loadVars(); }}>{t("重新读取", "Retry")}</button> : t("加载中…", "Loading…")}</div> : (
        <div>
          <div className="flex gap-2 mb-3">
            <BtBtn kind="primary" onClick={() => setVars([...vars, { key: "", value: "" }])}>{t("添加变量", "Add variable")}</BtBtn>
            <BtBtn onClick={() => setShowVars(!showVars)}>{showVars ? t("隐藏值", "Hide values") : t("显示值", "Show values")}</BtBtn>
          </div>
          <div className="space-y-2">
            {vars.map((v, i) => (
              <div key={i} className="flex items-center gap-2">
                <input className="bt-input font-mono" style={{ width: 220 }} value={v.key} onChange={(e) => setVars(vars.map((x, k) => (k === i ? { ...x, key: e.target.value } : x)))} placeholder="KEY" aria-label={t("变量名", "Name")} />
                <input className="bt-input font-mono flex-1" type={showVars || !v.key ? "text" : "password"} autoComplete="new-password" value={v.value} onChange={(e) => setVars(vars.map((x, k) => (k === i ? { ...x, value: e.target.value } : x)))} placeholder={t("值", "value")} aria-label={t("值", "Value")} />
                <button type="button" className="bt-link bt-link-danger" onClick={() => setVars(vars.filter((_, k) => k !== i))}>{t("删除", "Delete")}</button>
              </div>
            ))}
            {vars.length === 0 && <div className="bt-empty">{t("没有环境变量", "No variables")}</div>}
          </div>
          <div className="mt-4"><BtBtn kind="primary" disabled={!!busy} onClick={() => setAsk({ title: t("保存环境变量", "Save variables"), ok: t("保存", "Save"), done: t("环境变量已保存", "Variables saved"), text: t("会用列表里的内容重写站点根目录的 .env 文件，文件里原有的注释和空行会丢失。Node、Python 项目会自动重启。", "Rewrites .env in the site root from this list; comments and blank lines in it are lost. Node and Python apps restart."), run: () => api.put(`/sites/${id}/env`, { vars: vars.filter((v) => v.key.trim()) }) })}>{t("保存", "Save")}</BtBtn></div>
        </div>
      ))}

      {tab === "manage" && (
        <div>
          <BtRow label={t("运行状态", "Status")}>
            <span className="flex items-center gap-3">
              <BtState on={site.enabled} onText={t("运行中", "Running")} offText={t("已停止", "Stopped")} />
              <BtBtn disabled={!!busy} onClick={() => {
                const go = () => api.put(`/sites/${id}/toggle`, { enabled: !site.enabled });
                if (site.enabled) setAsk({ title: t("停止站点", "Stop the site"), danger: true, ok: t("停止", "Stop"), done: t("站点已停止", "Site stopped"), text: t(`停止后 ${site.domain} 立即不能访问，文件和数据库不受影响，随时可以再启动。确定停止吗？`, `${site.domain} goes offline at once. Files and databases are kept and you can start it again. Stop it?`), run: go });
                else void run("toggle", go, t("站点已启动", "Site started"));
              }}>{site.enabled ? t("停止站点", "Stop") : t("启动站点", "Start")}</BtBtn>
            </span>
          </BtRow>
          {(site.runtime === "static" || php) && (
            <BtRow label={t("项目类型", "Type")} hint={t("只能在 HTML 和 PHP 之间切换，网站目录和文件不动。", "Between static and PHP only; files stay where they are.")}>
              {php ? (
                <span className="flex items-center gap-3">PHP {site.php_version}
                  <BtBtn disabled={!!busy} onClick={() => setAsk({ title: t("切换为 HTML 项目", "Switch to static"), danger: true, ok: t("切换", "Switch"), done: t("已切换为 HTML 项目", "Switched to static"), text: t("PHP 会停止执行。.php 源码和点开头的文件仍然禁止访问，但 public 目录里的其他文件（数据库导出、备份、composer.json 等）会变成可以公开下载，请先移走。之后可以再切回 PHP。", "PHP stops executing. .php sources and dotfiles stay blocked, but anything else in public/ (dumps, backups, composer.json) becomes downloadable: move it out first."), run: () => api.put(`/sites/${id}/runtime`, { runtime: "static" }) })}>{t("切换为 HTML 项目", "Switch to static")}</BtBtn>
                </span>
              ) : (
                <span className="flex items-center gap-3">HTML
                  <select className="bt-select" value={phpTo} onChange={(e) => setPhpTo(e.target.value)} aria-label={t("PHP 版本", "PHP version")}><option value="">{phpList.length ? t("选择 PHP 版本", "PHP version") : t("没有可用的 PHP", "No PHP available")}</option>{phpList.map((v) => <option key={v} value={v}>PHP {v}</option>)}</select>
                  <BtBtn disabled={!phpTo || !!busy} onClick={() => { void run("runtime", () => api.put(`/sites/${id}/runtime`, { runtime: "php", php_version: phpTo }), t(`已切换到 PHP ${phpTo}`, `Switched to PHP ${phpTo}`)); }}>{t("切换为 PHP 项目", "Switch to PHP")}</BtBtn>
                </span>
              )}
            </BtRow>
          )}
          {active && (php || site.runtime === "static") && (
            <BtRow label={t("图片压缩", "Images")} hint={t("生成 WebP 或 AVIF 版本，原图保留，nginx 自动选用。", "Creates WebP or AVIF copies; originals are kept.")}>
              <span className="flex gap-2">{(["webp", "avif"] as const).map((f) => <BtBtn key={f} disabled={!!busy} onClick={async () => {
                setBusy(`img:${f}`);
                setNote(null);
                try {
                  const r = await api.post<{ converted?: number; total_images?: number; saved_mb?: string | number }>(`/sites/${id}/optimize-images`, { format: f, quality: f === "webp" ? 80 : 70 });
                  setNote({ kind: "ok", text: t(`转换了 ${r.converted ?? 0} / ${r.total_images ?? 0} 张图片，省下 ${r.saved_mb ?? 0} MB`, `Converted ${r.converted ?? 0} of ${r.total_images ?? 0}, saved ${r.saved_mb ?? 0} MB`) });
                } catch (e) { fail(e); } finally { setBusy(""); }
              }}>{busy === `img:${f}` ? t("转换中…", "Converting…") : t(`转换为 ${f.toUpperCase()}`, `Convert to ${f.toUpperCase()}`)}</BtBtn>)}</span>
            </BtRow>
          )}
          {!isClient && (
            <BtRow label={t("克隆站点", "Clone")} hint={t("复制文件和基本设置到一个新站点，不复制数据库和证书。", "Copies files and basic settings to a new site; not the database or certificate.")}>
              <span className="flex flex-wrap gap-2"><input className="bt-input font-mono" style={{ width: 280 }} value={cloneTo} onChange={(e) => setCloneTo(e.target.value)} placeholder={`clone-${site.domain}`} aria-label={t("新站点的域名", "New domain")} />
                <BtBtn disabled={!cloneTo.trim() || !!busy} onClick={() => { void run("clone", async () => { await api.post(`/sites/${id}/clone`, { domain: cloneTo.trim() }); setCloneTo(""); }, t(`已克隆到 ${cloneTo.trim()}`, `Cloned to ${cloneTo.trim()}`)); }}>{busy === "clone" ? t("克隆中…", "Cloning…") : t("克隆", "Clone")}</BtBtn></span>
            </BtRow>
          )}
          {isAdmin && (
            <BtRow label={t("转移归属", "Transfer")} hint={t("交给另一个账号，预发布环境、告警等一起转移；原来的账号不能再管理它。", "Hands the site, its staging and alerts to another account; the current owner loses access.")}>
              <span className="flex flex-wrap gap-2"><select className="bt-select" style={{ width: 280 }} value={owner} onChange={(e) => setOwner(e.target.value)} aria-label={t("接收的账号", "Account")}><option value="">{t("选择账号", "Choose an account")}</option>{accounts.map((u) => <option key={u.id} value={u.email}>{u.email}（{u.role}）</option>)}</select>
                <BtBtn disabled={!owner || !!busy} onClick={() => setAsk({ title: t("转移站点", "Transfer the site"), danger: true, ok: t("转移", "Transfer"), done: "", text: t(`确定把 ${site.domain} 转给 ${owner} 吗？原来的账号会立即失去这个站点，管理员可以在原版的网站页「本机所有站点」里再转回来。`, `Transfer ${site.domain} to ${owner}? The current owner loses it at once; an admin can transfer it back from the original Sites page.`), run: async () => { await api.post(`/sites/${id}/transfer`, { email: owner }); onChanged(); onLeave(); navigate("/sites"); } })}>{t("转移", "Transfer")}</BtBtn></span>
            </BtRow>
          )}
          <BtRow label={t("相关页面", "Related")}>
            <span className="flex flex-wrap gap-2">
              {[["backups", t("备份与恢复", "Backups")], ["crons", t("计划任务", "Cron")], ["deploy", t("Git 部署", "Git deploy")], ...(site.php_preset === "wordpress" ? [["wordpress", "WordPress"]] : [])].map(([p, l]) => <Link key={p} className="bt-btn bt-btn-default" to={`/sites/${id}/${p}`} onClick={onLeave}>{l}</Link>)}
              <Link className="bt-btn bt-btn-default" to={`/terminal?site=${id}`} onClick={onLeave}>{t("终端", "Terminal")}</Link>
              <Link className="bt-btn bt-btn-default" to={`/sites/${id}?view=orig`} onClick={onLeave}>{t("原版页面", "Original page")}</Link>
            </span>
          </BtRow>
          <BtRow label={t("删除站点", "Delete")} hint={t("删除前会自动备份一次；备份失败也会继续删除。", "A backup is attempted first; deletion continues even if it fails.")}>
            <span><BtBtn kind="danger" disabled={!!busy} onClick={() => setAsk({ title: t("删除站点", "Delete the site"), danger: true, ok: t("删除", "Delete"), done: "", text: t(`确定删除站点 ${site.domain} 吗？网站文件、证书、日志、计划任务和名下的数据库容器会一起删除，不能撤销。`, `Delete ${site.domain}? Its files, certificate, logs, cron jobs and database containers are removed. This cannot be undone.`), run: async () => { await api.delete(`/sites/${id}`); onChanged(); onLeave(); navigate("/sites"); } })}>{t("删除站点", "Delete site")}</BtBtn></span>
          </BtRow>
        </div>
      )}

      {ask && (
        <BtConfirm title={ask.title} danger={ask.danger} okText={ask.ok} busy={busy === "ask"} onCancel={() => setAsk(null)}
          onOk={async () => {
            const a = ask;
            // 自己报告结果的操作（done 为空）不再套一层提示；转移和删除成功后本页已经离开
            if (a.done) {
              await run("ask", a.run, a.done);
              setAsk(null);
              return;
            }
            setBusy("ask");
            try { await a.run(); } catch (e) { fail(e); } finally { setBusy(""); setAsk(null); }
          }}>
          <p>{ask.text}</p>
        </BtConfirm>
      )}
    </div>
  );
}
