// 「网站 → 设置」弹窗：左侧一列页签，常用的站点设置都在弹窗里改完，不用跳页。
// 域名/重定向/密码访问/日志/备份走原版的 /api/sites 接口；伪静态、反向代理、
// 防火墙、运行目录、自定义配置走 Plus 的 /api/plus/sites/{id}/vhost（保存前 nginx -t）。
// 其余页签在 BtSiteMore。同一份内容也用在 /sites/{id} 整页上（inline）。
import { useCallback, useEffect, useState, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { api } from "../../../api";
import { longJob } from "../../requests";
import { useAuth } from "../../../context/AuthContext";
import { BtBtn, BtCard, BtConfirm, BtDialog, BtNotice, BtRow, BtState, errText, localTime, useT } from "../kit";
import { MORE_TABS, SiteMore } from "./BtSiteMore";

export interface Site {
  id: string;
  domain: string;
  runtime: string;
  status: string;
  ssl_enabled: boolean;
  enabled: boolean;
  php_version?: string | null;
  created_at: string;
  owner_email?: string | null;
}
export interface PhpVersion {
  version: string;
  installed: boolean;
  fpm_running: boolean;
}
export interface Backup {
  id: string;
  filename: string;
  size_bytes: number;
  created_at: string;
}

interface PhpOpts { memory_limit: string; upload_max_mb: number; max_execution_time: number; max_children: number; open_basedir: boolean; display_errors: boolean; disable_functions: string | null }
interface ProxyRule { name: string; path: string; target: string; host: string; websocket: boolean; sni: boolean; cache_minutes: number; sub_filters: [string, string][]; connect_timeout: number; read_timeout: number; extra: string; enabled: boolean }
interface Waf { enabled: boolean; cc_rate: number; cc_burst: number; ip_white: string[]; ip_black: string[]; ua_black: string[]; uri_black: string[]; no_php_dirs: string[]; hotlink_exts: string[]; hotlink_allow: string[]; hotlink_allow_empty: boolean }
interface VhostPlus { rewrite: string; rewrite_preset: string; http_snippet: string; server_tail: string; pathinfo: boolean; php_version: string; php: PhpOpts; root: string; index: string; proxies: ProxyRule[]; waf: Waf; uploads_no_php: boolean }
interface Vhost { domain: string; config: VhostPlus; live: boolean; conf: string; template: { ssl: boolean; root: string; index: string; php_socket: string | null } }
interface Preset { key: string; name: string; pathinfo: boolean; rules: string }
interface Redirect { source: string; target: string; type: string }

type T = (zh: string, en: string) => string;

export function runtimeName(t: T, r: string): string {
  switch (r) {
    case "php": return t("PHP 项目", "PHP");
    case "static": return t("HTML 项目", "Static");
    case "node": return t("Node 项目", "Node.js");
    case "python": return t("Python 项目", "Python");
    case "proxy": return t("反向代理", "Reverse proxy");
    default: return r;
  }
}
export const rootOf = (s: Site) => `/var/www/${s.domain}/public`;
export const day = (iso: string) => localTime(iso).slice(0, 10);
export const size = (n: number) => (n >= 1 << 20 ? `${(n / (1 << 20)).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);

const LEGACY = ["5.6", "7.0", "7.1", "7.2", "7.3", "7.4", "8.0"];
const lines = (s: string) => s.split("\n").map((l) => l.trim()).filter(Boolean);
const words = (s: string) => s.split(/\s+/).filter(Boolean);
const newProxy = (): ProxyRule => ({ name: "", path: "/", target: "", host: "", websocket: true, sni: true, cache_minutes: 0, sub_filters: [], connect_timeout: 30, read_timeout: 300, extra: "", enabled: true });

function Check({ checked, onChange, children }: { checked: boolean; onChange: (v: boolean) => void; children: ReactNode }) {
  return (
    <label className="inline-flex items-center gap-2 cursor-pointer select-none">
      <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} style={{ accentColor: "#17863a" }} />
      {children}
    </label>
  );
}

/** 弹窗底部的说明：宝塔习惯把注意事项列在内容下面 */
function Tips({ items }: { items: string[] }) {
  return <ul className="bt-tips">{items.map((x) => <li key={x}>{x}</li>)}</ul>;
}

export function SiteSettings({ site, onClose, onChanged, inline }: { site: Site; onClose: () => void; onChanged: () => void; inline?: boolean }) {
  const t = useT();
  const isClient = useAuth().user?.role === "client";
  const id = site.id;
  const [tab, setTab] = useState("domain");
  const [busy, setBusy] = useState("");
  const [note, setNote] = useState<{ kind: "ok" | "error"; text: string } | null>(null);

  // 原版接口的数据：用到哪个页签才去取
  const [versions, setVersions] = useState<PhpVersion[]>([]);
  const [php, setPhp] = useState(site.php_version || "");
  const [backups, setBackups] = useState<Backup[] | null>(null);
  const [aliases, setAliases] = useState<string[] | null>(null);
  const [alias, setAlias] = useState("");
  const [dropAlias, setDropAlias] = useState("");
  const [rename, setRename] = useState("");
  const [redirects, setRedirects] = useState<Redirect[] | null>(null);
  const [rd, setRd] = useState({ source: "", target: "", type: "301" });
  const [prot, setProt] = useState<{ paths: string[]; users: string[] } | null>(null);
  const [pp, setPp] = useState({ path: "/", username: "", password: "" });
  const [logKind, setLogKind] = useState<"access" | "error" | "php">("access");
  const [logText, setLogText] = useState<string | null>(null);

  // Plus 的站点配置：一份草稿，各页签改各自的部分，保存时整份提交
  const [vhost, setVhost] = useState<Vhost | null>(null);
  const [cfg, setCfg] = useState<VhostPlus | null>(null);
  const [vhostErr, setVhostErr] = useState("");
  const [presets, setPresets] = useState<Preset[]>([]);
  const [editProxy, setEditProxy] = useState<number | null>(null);
  const [ask, setAsk] = useState<{ title: string; text: string; ok: string; run: () => Promise<unknown> } | null>(null);
  const [preview, setPreview] = useState("");

  const run = async (key: string, fn: () => Promise<unknown>, ok: string, after?: () => void) => {
    setBusy(key);
    setNote(null);
    try {
      await fn();
      setNote({ kind: "ok", text: ok });
      after?.();
      return true;
    } catch (err) {
      setNote({ kind: "error", text: errText(err) });
      return false;
    } finally {
      setBusy("");
    }
  };

  // 读取失败要说出来，不能看起来像「没有数据」
  const oops = (clear: () => void) => (e: unknown) => { clear(); setNote({ kind: "error", text: t(`读取失败：${errText(e)}`, `Could not load: ${errText(e)}`) }); };
  /* eslint-disable react-hooks/exhaustive-deps */
  const loadBackups = useCallback(() => { api.get<Backup[]>(`/sites/${id}/backups`).then(setBackups).catch(oops(() => setBackups([]))); }, [id]);
  const loadAliases = useCallback(() => { api.get<{ aliases: string[] }>(`/sites/${id}/aliases`).then((d) => setAliases(d.aliases || [])).catch(oops(() => setAliases([]))); }, [id]);
  const loadRedirects = useCallback(() => { api.get<{ redirects: Redirect[] }>(`/sites/${id}/redirects`).then((d) => setRedirects(d.redirects || [])).catch(oops(() => setRedirects([]))); }, [id]);
  const loadProt = useCallback(() => { api.get<{ paths: string[]; users: string[] }>(`/sites/${id}/password-protect`).then((d) => setProt({ paths: d.paths || [], users: d.users || [] })).catch(oops(() => setProt({ paths: [], users: [] }))); }, [id]);
  /* eslint-enable react-hooks/exhaustive-deps */
  const loadLog = useCallback((kind: "access" | "error" | "php") => {
    setLogText(null);
    api.get<{ logs: string }>(kind === "php" ? `/sites/${id}/php-errors` : `/sites/${id}/access-logs?type=${kind}&lines=200`).then((d) => setLogText(d.logs || "")).catch((e) => setLogText(errText(e)));
  }, [id]);
  const loadVhost = useCallback(() => api.get<Vhost>(`/plus/sites/${id}/vhost`).then((d) => { setVhost(d); setCfg(d.config); setVhostErr(""); }).catch((e) => setVhostErr(errText(e))), [id]);

  const needsVhost = ["dir", "php", "rewrite", "proxy", "waf", "conf"].includes(tab);
  useEffect(() => {
    if (site.runtime === "php") api.get<{ versions: PhpVersion[] }>("/php/versions").then((d) => setVersions(d.versions.filter((v) => v.installed))).catch(() => {});
  }, [site.runtime]);
  useEffect(() => {
    if (tab === "backup" && backups === null) loadBackups();
    if (tab === "domain" && aliases === null) loadAliases();
    if (tab === "redirect" && redirects === null) loadRedirects();
    if (tab === "limit" && prot === null) loadProt();
    if (tab === "log") loadLog(logKind);
    if (needsVhost && !vhost && !vhostErr) void loadVhost();
    if (tab === "rewrite" && presets.length === 0) api.get<{ presets: Preset[] }>("/plus/rewrite-presets").then((r) => setPresets(r.presets)).catch(() => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab, logKind]);

  const set = (patch: Partial<VhostPlus>) => cfg && setCfg({ ...cfg, ...patch });
  const setWaf = (patch: Partial<Waf>) => cfg && set({ waf: { ...cfg.waf, ...patch } });
  const setPhpOpt = (patch: Partial<PhpOpts>) => cfg && set({ php: { ...cfg.php, ...patch } });
  const setProxy = (i: number, patch: Partial<ProxyRule>) => cfg && set({ proxies: cfg.proxies.map((p, k) => (k === i ? { ...p, ...patch } : p)) });
  const saveVhost = (next?: VhostPlus) => run("vhost", async () => { await longJob(api.put(`/plus/sites/${id}/vhost`, next || cfg)); await loadVhost(); setPreview(""); }, t("已保存并生效。", "Saved and applied."));
  const saveBtn = (
    <BtBtn kind="primary" disabled={busy === "vhost" || !vhost?.live} onClick={() => saveVhost()} title={vhost && !vhost.live ? t("站点已停止，先启动站点再改", "Start the site first") : undefined}>
      {busy === "vhost" ? t("保存中…", "Saving…") : t("保存", "Save")}
    </BtBtn>
  );

  const tabs: [string, string][] = [
    ["domain", t("域名管理", "Domains")],
    ["dir", t("网站目录", "Directory")],
    ["limit", t("访问限制", "Access")],
    ["rewrite", t("伪静态", "Rewrite")],
    ...(site.runtime === "php" ? ([["php", t("PHP 版本", "PHP version")]] as [string, string][]) : []),
    ["ssl", "SSL"],
    ["redirect", t("重定向", "Redirects")],
    ["proxy", t("反向代理", "Reverse proxy")],
    ["waf", t("防火墙/防盗链", "Firewall")],
    ["conf", t("配置文件", "Config file")],
    ["backup", t("备份", "Backups")],
    ["log", t("网站日志", "Logs")],
    ["limits", t("流量限制", "Limits")],
    ...(site.runtime === "php" ? ([["ext", t("PHP 扩展", "Extensions")], ["cache", t("缓存加速", "Cache")]] as [string, string][]) : []),
    ...(site.runtime === "node" || site.runtime === "python" ? ([["app", t("启动设置", "App")]] as [string, string][]) : []),
    ["guard", t("WAF/响应头", "WAF & headers")],
    ["sftp", t("SFTP/隔离", "SFTP")],
    ["env", t("环境变量", "Environment")],
    ["staging", t("预发布", "Staging")],
    ["stats", t("统计与体检", "Stats")],
    ["manage", t("其他设置", "Other")],
  ];
  const jump = (to: string, text: string) => <Link className="bt-btn bt-btn-default" to={to} onClick={onClose}>{text}</Link>;
  const vhostGate = (body: () => ReactNode) =>
    vhostErr ? <BtNotice kind="error">{vhostErr}</BtNotice> : !cfg || !vhost ? <div className="bt-empty">{t("加载中…", "Loading…")}</div> : (
      <>
        {!vhost.live && <div className="mb-3"><BtNotice kind="info">{t("站点当前处于停止状态，先启动站点再修改这些设置。", "The site is stopped; start it before changing these settings.")}</BtNotice></div>}
        {body()}
      </>
    );
  const empty = (cols: number, loading: boolean, text: string) => <tr><td colSpan={cols}><div className="bt-empty">{loading ? t("加载中…", "Loading…") : text}</div></td></tr>;

  const body = (
      <div className="bt-side-tabs">
        <nav aria-label={t("设置分类", "Sections")}>
          {tabs.map(([k, label]) => <button key={k} type="button" className={tab === k ? "active" : ""} onClick={() => { setTab(k); setNote(null); }}>{label}</button>)}
        </nav>
        <section>
          {note && <div className="mb-4"><BtNotice kind={note.kind} onClose={() => setNote(null)}>{note.text}</BtNotice></div>}

          {tab === "domain" && (
            <div className="space-y-3">
              {!isClient && <div className="flex flex-wrap gap-2">
                <input className="bt-input" style={{ width: 300 }} value={alias} onChange={(e) => setAlias(e.target.value)} placeholder={t("要绑定的域名，例如 example.com", "Domain to add, e.g. example.com")} aria-label={t("要绑定的域名", "Domain to add")} />
                <BtBtn kind="primary" disabled={!alias.trim() || busy === "alias"} onClick={() => run("alias", () => api.post(`/sites/${id}/aliases`, { alias: alias.trim() }), t(`已添加域名 ${alias.trim()}`, `Added ${alias.trim()}`), () => { setAlias(""); loadAliases(); })}>{t("添加", "Add")}</BtBtn>
              </div>}
              <table className="bt-table">
                <thead><tr><th>{t("域名", "Domain")}</th><th>{t("端口", "Port")}</th><th style={{ textAlign: "right" }}>{t("操作", "Actions")}</th></tr></thead>
                <tbody>
                  <tr><td><a className="bt-link" href={`http://${site.domain}`} target="_blank" rel="noreferrer">{site.domain}</a></td><td>{site.ssl_enabled ? "80 / 443" : "80"}</td><td style={{ textAlign: "right" }} className="text-dark-400">{t("主域名", "Primary")}</td></tr>
                  {(aliases || []).map((a) => (
                    <tr key={a}><td>{a.includes("*") ? a : <a className="bt-link" href={`http://${a}`} target="_blank" rel="noreferrer">{a}</a>}</td><td>{site.ssl_enabled ? "80 / 443" : "80"}</td>
                      <td style={{ textAlign: "right" }}><button type="button" className="bt-link bt-link-danger" disabled={busy === "alias"} onClick={() => setDropAlias(a)}>{t("删除", "Delete")}</button></td></tr>
                  ))}
                </tbody>
              </table>
              <BtRow label={t("修改主域名", "Rename")} hint={t("改名后原来的证书仍然是旧域名的，需要到 SSL 页重新申请。", "After renaming, request a new certificate on the SSL tab.")}>
                <span className="flex flex-wrap gap-2">
                  <input className="bt-input" style={{ width: 300 }} value={rename} onChange={(e) => setRename(e.target.value)} placeholder={site.domain} aria-label={t("新的主域名", "New primary domain")} />
                  <BtBtn disabled={!rename.trim() || rename.trim() === site.domain || busy === "rename"} onClick={() => run("rename", () => api.put(`/sites/${id}/domain`, { new_domain: rename.trim() }), t(`主域名已改为 ${rename.trim()}`, `Renamed to ${rename.trim()}`), () => { setRename(""); onChanged(); })}>{busy === "rename" ? t("修改中…", "Renaming…") : t("修改", "Rename")}</BtBtn>
                </span>
              </BtRow>
              <Tips items={[t("添加的域名要先解析到本机；每次添加一个。", "Added domains must already resolve to this server; add one at a time."), t("绑定的域名和主域名访问的是同一个站点。", "Added domains serve the same site as the primary one.")]} />
            </div>
          )}

          {tab === "dir" && vhostGate(() => (
            <div>
              <BtRow label={t("网站目录", "Root")} hint={t("站点根目录按域名固定生成。", "The site root is derived from the domain.")}>
                <span className="flex gap-2"><input className="bt-input font-mono" value={`/var/www/${site.domain}`} readOnly />{jump(`/sites/${id}/files`, t("打开文件管理", "Files"))}</span>
              </BtRow>
              <BtRow label={t("运行目录", "Run directory")} hint={t(`留空使用 ${vhost!.template.root || "默认值"}；必须在 /var/www/${site.domain} 之内，例如 Laravel、ThinkPHP 填到 public。`, `Empty uses ${vhost!.template.root || "the default"}; must stay inside /var/www/${site.domain}.`)}>
                <input className="bt-input font-mono" value={cfg!.root} onChange={(e) => set({ root: e.target.value.trim() })} placeholder={vhost!.template.root} />
              </BtRow>
              <BtRow label={t("默认文档", "Index files")} hint={t(`空格分隔，留空使用 ${vhost!.template.index || "默认值"}`, `Space separated; empty uses ${vhost!.template.index || "the default"}`)}>
                <input className="bt-input font-mono" value={cfg!.index} onChange={(e) => set({ index: e.target.value })} placeholder={vhost!.template.index} />
              </BtRow>
              <BtRow label="">{saveBtn}</BtRow>
            </div>
          ))}

          {tab === "limit" && (
            <div className="space-y-3">
              <div className="flex flex-wrap gap-2">
                <input className="bt-input font-mono" style={{ width: 150 }} value={pp.path} onChange={(e) => setPp({ ...pp, path: e.target.value })} placeholder="/admin" aria-label={t("要保护的路径", "Path")} />
                <input className="bt-input" style={{ width: 150 }} value={pp.username} onChange={(e) => setPp({ ...pp, username: e.target.value })} placeholder={t("用户名", "User")} aria-label={t("用户名", "User")} autoComplete="off" />
                <input className="bt-input" style={{ width: 170 }} type="password" value={pp.password} onChange={(e) => setPp({ ...pp, password: e.target.value })} placeholder={t("密码", "Password")} aria-label={t("密码", "Password")} autoComplete="new-password" />
                <BtBtn kind="primary" disabled={!pp.username || !pp.password || busy === "prot"} onClick={() => run("prot", () => api.post(`/sites/${id}/password-protect`, { path: pp.path || "/", username: pp.username, password: pp.password }), t("已开启密码访问", "Protection enabled"), () => { setPp({ path: "/", username: "", password: "" }); loadProt(); })}>{t("添加密码访问", "Add")}</BtBtn>
              </div>
              <table className="bt-table">
                <thead><tr><th>{t("加密访问的路径", "Protected path")}</th><th style={{ textAlign: "right" }}>{t("操作", "Actions")}</th></tr></thead>
                <tbody>
                  {(prot?.paths || []).map((p) => (
                    <tr key={p}><td className="font-mono">{p}</td><td style={{ textAlign: "right" }}><button type="button" className="bt-link bt-link-danger" onClick={() => setAsk({
                      title: t("取消密码访问", "Remove protection"), ok: t("取消保护", "Remove"),
                      text: t(`取消后，任何人不用密码就能访问 ${p}。确定吗？`, `Anyone will be able to open ${p} without a password. Continue?`),
                      run: () => run("prot", () => api.post(`/sites/${id}/password-protect/remove`, { path: p }), t(`已取消 ${p} 的密码访问`, `Removed protection on ${p}`), loadProt),
                    })}>{t("删除", "Delete")}</button></td></tr>
                  ))}
                  {(prot?.paths || []).length === 0 && empty(2, prot === null, t("没有设置密码访问", "No protected paths"))}
                </tbody>
              </table>
              {prot && prot.users.length > 0 && <p className="text-dark-300">{t("已有账号：", "Users: ")}<span className="font-mono">{prot.users.join("、")}</span></p>}
              <Tips items={[t("访问被保护的路径时，浏览器会弹出用户名和密码输入框。", "Browsers prompt for a user name and password on protected paths."), t("按 IP 放行或拦截、限制访问频率在「防火墙/防盗链」页签。", "IP allow/deny lists and rate limits are on the Firewall tab.")]} />
            </div>
          )}

          {tab === "rewrite" && vhostGate(() => (
            <div className="space-y-3">
              <div className="flex flex-wrap items-center gap-3">
                <select className="bt-select" style={{ width: 220 }} value={cfg!.rewrite_preset} aria-label={t("选择预设规则", "Preset")}
                  onChange={(e) => {
                    const p = presets.find((x) => x.key === e.target.value);
                    if (!p) set({ rewrite_preset: "" });
                    else set({ rewrite: p.rules, rewrite_preset: p.key, pathinfo: cfg!.pathinfo || p.pathinfo });
                  }}>
                  <option value="">{t("当前（自定义）", "Custom")}</option>
                  {presets.map((p) => <option key={p.key} value={p.key}>{p.name}</option>)}
                </select>
                <Check checked={cfg!.pathinfo} onChange={(v) => set({ pathinfo: v })}>{t("开启 PATH_INFO", "Enable PATH_INFO")}</Check>
              </div>
              <textarea className="bt-input bt-code" rows={14} spellCheck={false} value={cfg!.rewrite} onChange={(e) => set({ rewrite: e.target.value })} placeholder={"location / {\n    try_files $uri $uri/ /index.php?$query_string;\n}"} aria-label={t("伪静态规则", "Rewrite rules")} />
              <div className="flex gap-2">{saveBtn}</div>
              <Tips items={[t("可以直接粘贴宝塔里的伪静态规则。规则里写了 location / 时，会自动替换站点自带的那一条。", "BaoTa rewrite rules can be pasted as they are; a location / block replaces the built-in one."), t("保存时先用 nginx -t 检查，不通过会自动恢复原配置，并把报错原样显示。", "Saving runs nginx -t first; on failure the old configuration is restored and the error is shown.")]} />
            </div>
          ))}

          {tab === "php" && (
            <div>
              <BtRow label={t("PHP 版本", "PHP version")} hint={<>{t("列表里只有已安装的版本，", "Only installed versions are listed. ")}<Link className="bt-link" to="/plus/php" onClick={onClose}>{t("安装其他版本", "Install more")}</Link></>}>
                <span className="flex items-center gap-2">
                  <select className="bt-select" style={{ width: 200 }} value={php} onChange={(e) => setPhp(e.target.value)}>
                    {!versions.some((v) => v.version === php) && <option value={php}>{php ? `PHP-${php.replace(".", "")}` : t("请选择", "Choose")}</option>}
                    {versions.map((v) => <option key={v.version} value={v.version}>PHP-{v.version.replace(".", "")}</option>)}
                  </select>
                  <BtBtn kind="primary" disabled={!php || busy === "php"} onClick={() => run("php", () => api.put(`/sites/${id}/php`, { version: php }), t(`已切换到 PHP ${php}`, `Switched to PHP ${php}`), onChanged)}>
                    {busy === "php" ? t("切换中…", "Switching…") : t("切换", "Switch")}
                  </BtBtn>
                </span>
              </BtRow>
              {vhostGate(() => (
                <>
                  <BtRow label={t("旧版 PHP", "Legacy PHP")} hint={t("PHP 5.6–8.0 运行在独立容器里，选了以后以这里为准；首次使用某个版本要下载镜像，保存可能要等几分钟。", "PHP 5.6–8.0 run in their own containers and take precedence once chosen; the first use downloads an image.")}>
                    <select className="bt-select" style={{ width: 200 }} value={cfg!.php_version} onChange={(e) => set({ php_version: e.target.value })}>
                      <option value="">{t("不使用", "Not used")}</option>
                      {LEGACY.map((v) => <option key={v} value={v}>PHP-{v.replace(".", "")}{t("（容器）", " (container)")}</option>)}
                    </select>
                  </BtRow>
                  {cfg!.php_version && (
                    <>
                      <BtRow label={t("内存上限", "Memory limit")}><input className="bt-input" style={{ width: 200 }} value={cfg!.php.memory_limit} onChange={(e) => setPhpOpt({ memory_limit: e.target.value })} /></BtRow>
                      <BtRow label={t("上传上限", "Upload limit")} hint="MB"><input className="bt-input" style={{ width: 200 }} type="number" min={1} value={cfg!.php.upload_max_mb} onChange={(e) => setPhpOpt({ upload_max_mb: +e.target.value || 50 })} /></BtRow>
                      <BtRow label={t("执行时间", "Max execution")} hint={t("秒", "seconds")}><input className="bt-input" style={{ width: 200 }} type="number" min={1} value={cfg!.php.max_execution_time} onChange={(e) => setPhpOpt({ max_execution_time: +e.target.value || 300 })} /></BtRow>
                      <BtRow label={t("安全", "Safety")}>
                        <span className="flex flex-wrap gap-5 pt-1.5">
                          <Check checked={cfg!.php.open_basedir} onChange={(v) => setPhpOpt({ open_basedir: v })}>{t("防跨站（open_basedir）", "open_basedir")}</Check>
                          <Check checked={cfg!.php.display_errors} onChange={(v) => setPhpOpt({ display_errors: v })}>{t("显示错误", "Display errors")}</Check>
                        </span>
                      </BtRow>
                    </>
                  )}
                  <BtRow label="">{saveBtn}</BtRow>
                </>
              ))}
            </div>
          )}

          {MORE_TABS.includes(tab) && <SiteMore id={id} tab={tab} onChanged={onChanged} onLeave={onClose} />}

          {tab === "redirect" && (
            <div className="space-y-3">
              <div className="flex flex-wrap gap-2">
                <input className="bt-input font-mono" style={{ width: 170 }} value={rd.source} onChange={(e) => setRd({ ...rd, source: e.target.value })} placeholder="/old" aria-label={t("原路径", "Source path")} />
                <input className="bt-input font-mono" style={{ width: 260 }} value={rd.target} onChange={(e) => setRd({ ...rd, target: e.target.value })} placeholder="https://example.com/new" aria-label={t("目标地址", "Target")} />
                <select className="bt-select" value={rd.type} onChange={(e) => setRd({ ...rd, type: e.target.value })} aria-label={t("重定向方式", "Type")}>
                  <option value="301">{t("301 永久", "301 permanent")}</option>
                  <option value="302">{t("302 临时", "302 temporary")}</option>
                </select>
                <BtBtn kind="primary" disabled={!rd.source || !rd.target || busy === "rd"} onClick={() => run("rd", () => api.post(`/sites/${id}/redirects`, { source: rd.source, target: rd.target, redirect_type: rd.type }), t("重定向已添加", "Redirect added"), () => { setRd({ source: "", target: "", type: "301" }); loadRedirects(); })}>{t("添加重定向", "Add")}</BtBtn>
              </div>
              <table className="bt-table">
                <thead><tr><th>{t("原路径", "Source")}</th><th>{t("目标地址", "Target")}</th><th>{t("方式", "Type")}</th><th style={{ textAlign: "right" }}>{t("操作", "Actions")}</th></tr></thead>
                <tbody>
                  {(redirects || []).map((r) => (
                    <tr key={r.source}><td className="font-mono">{r.source}</td><td className="font-mono">{r.target}</td><td>{r.type}</td>
                      <td style={{ textAlign: "right" }}><button type="button" className="bt-link bt-link-danger" onClick={() => setAsk({
                        title: t("删除重定向", "Delete redirect"), ok: t("删除", "Delete"),
                        text: t(`确定删除 ${r.source} → ${r.target} 这条重定向吗？立即生效。`, `Delete the redirect ${r.source} → ${r.target}? It takes effect at once.`),
                        run: () => run("rd", () => api.post(`/sites/${id}/redirects/remove`, { source: r.source }), t("重定向已删除", "Redirect removed"), loadRedirects),
                      })}>{t("删除", "Delete")}</button></td></tr>
                  ))}
                  {(redirects || []).length === 0 && empty(4, redirects === null, t("没有重定向", "No redirects"))}
                </tbody>
              </table>
            </div>
          )}

          {tab === "proxy" && vhostGate(() => {
            const p = editProxy !== null ? cfg!.proxies[editProxy] : null;
            if (p && editProxy !== null) {
              const i = editProxy;
              return (
                <div>
                  <BtRow label={t("代理名称", "Name")}><input className="bt-input" value={p.name} onChange={(e) => setProxy(i, { name: e.target.value })} /></BtRow>
                  <BtRow label={t("代理目录", "Path")} hint={t("例如 /、/api/、^~ /static/", "e.g. /, /api/, ^~ /static/")}><input className="bt-input font-mono" value={p.path} onChange={(e) => setProxy(i, { path: e.target.value })} /></BtRow>
                  <BtRow label={t("目标 URL", "Target URL")} required hint={t("http:// 或 https:// 开头，可以是其他服务器或外网地址", "Starts with http:// or https://")}><input className="bt-input font-mono" value={p.target} onChange={(e) => setProxy(i, { target: e.target.value })} placeholder="https://backend.example.com" /></BtRow>
                  <BtRow label={t("发送域名", "Host header")} hint={t("留空 = 访客访问的域名；$proxy_host = 目标域名", "Empty = the visitor's host; $proxy_host = the target's")}><input className="bt-input font-mono" value={p.host} onChange={(e) => setProxy(i, { host: e.target.value })} /></BtRow>
                  <BtRow label={t("缓存", "Cache")} hint={t("分钟，0 = 不缓存", "minutes, 0 = off")}><input className="bt-input" style={{ width: 160 }} type="number" min={0} value={p.cache_minutes} onChange={(e) => setProxy(i, { cache_minutes: +e.target.value || 0 })} /></BtRow>
                  <BtRow label={t("内容替换", "Substitutions")} hint={t("每行一条：原文本 => 新文本", "One per line: old => new")}>
                    <textarea className="bt-input bt-code" rows={2} value={p.sub_filters.map(([a, b]) => `${a} => ${b}`).join("\n")}
                      onChange={(e) => setProxy(i, { sub_filters: e.target.value.split("\n").filter((l) => l.includes("=>")).map((l) => { const k = l.indexOf("=>"); return [l.slice(0, k).trim(), l.slice(k + 2).trim()] as [string, string]; }) })} />
                  </BtRow>
                  <BtRow label={t("选项", "Options")}>
                    <span className="flex flex-wrap gap-5 pt-1.5">
                      <Check checked={p.enabled} onChange={(v) => setProxy(i, { enabled: v })}>{t("开启代理", "Enabled")}</Check>
                      <Check checked={p.websocket} onChange={(v) => setProxy(i, { websocket: v })}>WebSocket</Check>
                      <Check checked={p.sni} onChange={(v) => setProxy(i, { sni: v })}>{t("HTTPS 目标发送 SNI", "Send SNI")}</Check>
                    </span>
                  </BtRow>
                  <BtRow label="">
                    <span className="flex gap-2">
                      <BtBtn kind="primary" disabled={busy === "vhost" || !p.target || !vhost!.live} onClick={async () => { if (await saveVhost()) setEditProxy(null); }}>{busy === "vhost" ? t("保存中…", "Saving…") : t("保存", "Save")}</BtBtn>
                      <BtBtn onClick={() => { setCfg(vhost!.config); setEditProxy(null); }}>{t("取消", "Cancel")}</BtBtn>
                    </span>
                  </BtRow>
                </div>
              );
            }
            return (
              <div className="space-y-3">
                <div><BtBtn kind="primary" onClick={() => { set({ proxies: [...cfg!.proxies, newProxy()] }); setEditProxy(cfg!.proxies.length); }}>{t("添加反向代理", "Add proxy")}</BtBtn></div>
                <table className="bt-table">
                  <thead><tr><th>{t("名称", "Name")}</th><th>{t("代理目录", "Path")}</th><th>{t("目标 URL", "Target")}</th><th>{t("状态", "Status")}</th><th style={{ textAlign: "right" }}>{t("操作", "Actions")}</th></tr></thead>
                  <tbody>
                    {cfg!.proxies.map((x, i) => (
                      <tr key={i}><td>{x.name || "-"}</td><td className="font-mono">{x.path}</td><td className="font-mono">{x.target}</td>
                        <td><BtState on={x.enabled} onText={t("运行中", "On")} offText={t("已暂停", "Off")} onClick={() => saveVhost({ ...cfg!, proxies: cfg!.proxies.map((q, k) => (k === i ? { ...q, enabled: !q.enabled } : q)) })} /></td>
                        <td style={{ textAlign: "right" }}>
                          <span className="bt-actions">
                            <button type="button" className="bt-link" onClick={() => setEditProxy(i)}>{t("编辑", "Edit")}</button>
                            <span className="bt-actions-sep" aria-hidden="true">|</span>
                            <button type="button" className="bt-link bt-link-danger" onClick={() => setAsk({
                              title: t("删除反向代理", "Delete proxy"), ok: t("删除", "Delete"),
                              text: t(`确定删除 ${x.path} → ${x.target} 这条反向代理吗？立即生效，访问 ${x.path} 不会再转发。`, `Delete the proxy ${x.path} → ${x.target}? It takes effect at once.`),
                              run: () => saveVhost({ ...cfg!, proxies: cfg!.proxies.filter((_, k) => k !== i) }),
                            })}>{t("删除", "Delete")}</button>
                          </span>
                        </td></tr>
                    ))}
                    {cfg!.proxies.length === 0 && empty(5, false, t("没有反向代理", "No proxies"))}
                  </tbody>
                </table>
                <Tips items={[t("把某个目录转发到任意主机；代理目录和站点自带的 location 相同时，以这里为准。", "Forwards a path to any host; a path equal to a built-in location replaces it.")]} />
              </div>
            );
          })}

          {tab === "waf" && vhostGate(() => {
            const w = cfg!.waf;
            const area = (label: string, hint: string, value: string[], on: (v: string[]) => void) => (
              <BtRow label={label} hint={hint}><textarea className="bt-input bt-code" rows={3} value={value.join("\n")} onChange={(e) => on(lines(e.target.value))} /></BtRow>
            );
            return (
              <div>
                <BtRow label={t("上传目录", "Uploads")} hint={t("只对 WordPress 的 wp-content/uploads 生效，不用启用下面的防火墙", "Covers WordPress's wp-content/uploads; works with the firewall off")}><span className="pt-1.5"><Check checked={cfg!.uploads_no_php} onChange={(v) => setCfg({ ...cfg!, uploads_no_php: v })}>{t("禁止运行上传目录里的 PHP", "Block PHP in uploads")}</Check></span></BtRow>
                <BtRow label={t("防火墙", "Firewall")}><span className="pt-1.5"><Check checked={w.enabled} onChange={(v) => setWaf({ enabled: v })}>{t("启用站点防火墙", "Enable the site firewall")}</Check></span></BtRow>
                {w.enabled && (
                  <>
                    <BtRow label={t("访问频率", "Rate limit")} hint={t("每个 IP 每秒的请求数上限，0 = 不限制；超出返回 429。突发 0 = 自动取上限的 2 倍。", "Requests per second per IP, 0 = unlimited; burst 0 = twice the limit.")}>
                      <span className="flex flex-wrap items-center gap-2">
                        <input className="bt-input" style={{ width: 110 }} type="number" min={0} value={w.cc_rate} onChange={(e) => setWaf({ cc_rate: +e.target.value || 0 })} aria-label={t("每秒请求数上限", "Requests per second")} />
                        <span className="text-dark-300">{t("次/秒，突发", "/s, burst")}</span>
                        <input className="bt-input" style={{ width: 110 }} type="number" min={0} value={w.cc_burst} onChange={(e) => setWaf({ cc_burst: +e.target.value || 0 })} aria-label={t("突发请求数", "Burst")} />
                      </span>
                    </BtRow>
                    {area(t("IP 白名单", "IP allow list"), t("每行一个 IP 或网段；白名单不受其他规则限制", "One IP or CIDR per line; bypasses every other rule"), w.ip_white, (v) => setWaf({ ip_white: v }))}
                    {area(t("IP 黑名单", "IP deny list"), t("每行一个 IP 或网段", "One IP or CIDR per line"), w.ip_black, (v) => setWaf({ ip_black: v }))}
                    {area(t("UA 黑名单", "Blocked UAs"), t("每行一条正则，不区分大小写，例如 sqlmap|nikto", "One regex per line, e.g. sqlmap|nikto"), w.ua_black, (v) => setWaf({ ua_black: v }))}
                    {area(t("URL 黑名单", "Blocked URLs"), t("每行一条正则，例如 \\.(?:sql|bak|zip)$", "One regex per line"), w.uri_black, (v) => setWaf({ uri_black: v }))}
                    {area(t("禁止运行 PHP", "No-PHP dirs"), t("每行一个目录，相对网站根目录，例如 uploads", "One directory per line, e.g. uploads"), w.no_php_dirs, (v) => setWaf({ no_php_dirs: v }))}
                    <BtRow label={t("防盗链", "Hotlink")} hint={t("要保护的文件后缀，空格分隔，例如 jpg png gif mp4；留空 = 关闭", "Extensions to protect, space separated; empty = off")}>
                      <input className="bt-input font-mono" value={w.hotlink_exts.join(" ")} onChange={(e) => setWaf({ hotlink_exts: words(e.target.value) })} />
                    </BtRow>
                    <BtRow label={t("允许的域名", "Allowed sites")} hint={t("空格分隔，本站域名自动允许", "Space separated; this site is always allowed")}>
                      <input className="bt-input font-mono" value={w.hotlink_allow.join(" ")} onChange={(e) => setWaf({ hotlink_allow: words(e.target.value) })} />
                      <Check checked={w.hotlink_allow_empty} onChange={(v) => setWaf({ hotlink_allow_empty: v })}>{t("允许空来源（直接打开）", "Allow empty referer")}</Check>
                    </BtRow>
                  </>
                )}
                <BtRow label="">
                  <span className="flex flex-wrap gap-2">{saveBtn}{<BtBtn onClick={() => setTab("guard")}>{t("ModSecurity、响应头", "ModSecurity, headers")}</BtBtn>}</span>
                </BtRow>
              </div>
            );
          })}

          {tab === "conf" && vhostGate(() => (
            <div className="space-y-3">
              <pre className="bt-pre" style={{ maxHeight: 300 }}>{(preview || vhost!.conf).replace(/^(\s*\n)+/, "")}</pre>
              <p className="text-dark-300">{preview ? t("上面是保存后将写入的配置（预览）。", "Preview of what saving will write.") : t("上面是当前生效的配置，只读；以 #dpplus-off# 开头的行是被这些设置替换掉的原内容。", "The live configuration, read-only.")}</p>
              <BtRow label={t("自定义配置", "Custom config")} hint={t("追加到 server 块末尾", "Appended to the server block")}>
                <textarea className="bt-input bt-code" rows={5} spellCheck={false} value={cfg!.server_tail} onChange={(e) => set({ server_tail: e.target.value })} />
              </BtRow>
              <BtRow label={t("http 级配置", "http-level")} hint={t("map、upstream、limit_req_zone 等", "map, upstream, limit_req_zone…")}>
                <textarea className="bt-input bt-code" rows={3} spellCheck={false} value={cfg!.http_snippet} onChange={(e) => set({ http_snippet: e.target.value })} />
              </BtRow>
              <BtRow label="">
                <span className="flex gap-2">
                  {saveBtn}
                  <BtBtn disabled={busy === "preview"} onClick={() => run("preview", async () => setPreview((await api.post<{ conf: string }>(`/plus/sites/${id}/vhost/preview`, cfg)).conf), t("已生成预览，尚未保存。", "Preview generated; nothing saved yet."))}>{t("预览", "Preview")}</BtBtn>
                </span>
              </BtRow>
            </div>
          ))}

          {tab === "backup" && (
            <div className="space-y-3">
              <div className="flex flex-wrap gap-2">
                <BtBtn kind="primary" disabled={busy === "backup"} onClick={() => run("backup", () => api.post(`/sites/${id}/backups`), t("备份已开始，稍后刷新列表。", "Backup started."), () => { loadBackups(); onChanged(); })}>
                  {busy === "backup" ? t("备份中…", "Backing up…") : t("备份站点", "Back up now")}
                </BtBtn>
                <BtBtn onClick={loadBackups}>{t("刷新", "Refresh")}</BtBtn>
                {jump(`/sites/${id}/backups`, t("恢复、定时备份", "Restore, schedule"))}
              </div>
              <table className="bt-table">
                <thead><tr><th>{t("文件名", "File")}</th><th>{t("大小", "Size")}</th><th>{t("备份时间", "Created")}</th></tr></thead>
                <tbody>
                  {(backups || []).map((b) => <tr key={b.id}><td className="font-mono">{b.filename}</td><td>{size(b.size_bytes)}</td><td>{localTime(b.created_at)}</td></tr>)}
                  {(backups || []).length === 0 && empty(3, backups === null, t("暂无备份", "No backups"))}
                </tbody>
              </table>
            </div>
          )}

          {tab === "log" && (
            <div className="space-y-3">
              <div className="flex flex-wrap items-center gap-2">
                <BtBtn kind={logKind === "access" ? "primary" : "default"} onClick={() => setLogKind("access")}>{t("响应日志", "Access log")}</BtBtn>
                <BtBtn kind={logKind === "error" ? "primary" : "default"} onClick={() => setLogKind("error")}>{t("错误日志", "Error log")}</BtBtn>
                {site.runtime === "php" && <BtBtn kind={logKind === "php" ? "primary" : "default"} onClick={() => setLogKind("php")}>{t("PHP 错误", "PHP errors")}</BtBtn>}
                <BtBtn onClick={() => loadLog(logKind)}>{t("刷新", "Refresh")}</BtBtn>
                <span className="text-dark-300">{t("最近 200 行", "Last 200 lines")}</span>
              </div>
              <pre className="bt-pre" style={{ height: 380 }}>{logText === null ? t("加载中…", "Loading…") : logText || t("（暂无日志）", "(empty)")}</pre>
            </div>
          )}

        </section>
      </div>
  );
  const confirm = dropAlias && (
    <BtConfirm title={t("删除域名", "Remove domain")} danger busy={busy === "alias"} okText={t("删除", "Delete")} onCancel={() => setDropAlias("")}
      onOk={async () => {
        await run("alias", () => api.post(`/sites/${id}/aliases/remove`, { alias: dropAlias }), t(`已移除域名 ${dropAlias}`, `Removed ${dropAlias}`), loadAliases);
        setDropAlias("");
      }}>
      {t(`确定删除域名 ${dropAlias} 吗？删除后用它打不开这个站点，站点文件不受影响。`, `Remove ${dropAlias}? The site stops answering on it; files are kept.`)}
    </BtConfirm>
  );
  const asking = ask && (
    <BtConfirm title={ask.title} danger busy={!!busy} okText={ask.ok} onCancel={() => setAsk(null)} onOk={async () => { await ask.run(); setAsk(null); }}>
      <p>{ask.text}</p>
    </BtConfirm>
  );
  if (inline) return <><BtCard>{body}</BtCard>{confirm}{asking}</>;
  return (
    <><BtDialog title={t(`站点修改[${site.domain}] -- 添加时间[${day(site.created_at)}]`, `Site settings [${site.domain}] — added ${day(site.created_at)}`)} onClose={onClose} width={920}>
      {body}
    </BtDialog>{confirm}{asking}</>
  );
}
