import { useEffect, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { api } from "../../api";
import { longJob } from "../requests";
import { Btn, Card, Field, Notice, Page, Toggle, errText, fromLines, inputCls, monoCls, toLines } from "../ui";

interface PhpOpts { memory_limit: string; upload_max_mb: number; max_execution_time: number; max_children: number; open_basedir: boolean; display_errors: boolean; disable_functions: string | null }
interface ProxyRule { name: string; path: string; target: string; host: string; websocket: boolean; sni: boolean; cache_minutes: number; sub_filters: [string, string][]; connect_timeout: number; read_timeout: number; extra: string; enabled: boolean }
interface Waf { enabled: boolean; cc_rate: number; cc_burst: number; ip_white: string[]; ip_black: string[]; ua_black: string[]; uri_black: string[]; no_php_dirs: string[]; hotlink_exts: string[]; hotlink_allow: string[]; hotlink_allow_empty: boolean }
interface VhostPlus { rewrite: string; rewrite_preset: string; http_snippet: string; server_tail: string; pathinfo: boolean; php_version: string; php: PhpOpts; root: string; index: string; proxies: ProxyRule[]; waf: Waf; uploads_no_php: boolean }
interface Loaded { domain: string; config: VhostPlus; live: boolean; conf: string; template: { ssl: boolean; root: string; index: string; php_socket: string | null } }
interface Preset { key: string; name: string; pathinfo: boolean; rules: string }

const LEGACY = ["5.6", "7.0", "7.1", "7.2", "7.3", "7.4", "8.0"];
const TABS = [["rewrite", "伪静态"], ["proxy", "反向代理"], ["php", "PHP"], ["waf", "防火墙"], ["adv", "高级"], ["conf", "配置文件"]] as const;
type Tab = (typeof TABS)[number][0];

const newProxy = (): ProxyRule => ({ name: "", path: "/", target: "", host: "", websocket: true, sni: true, cache_minutes: 0, sub_filters: [], connect_timeout: 30, read_timeout: 300, extra: "", enabled: true });

export default function SitePlus() {
  const { id } = useParams();
  const [data, setData] = useState<Loaded | null>(null);
  const [cfg, setCfg] = useState<VhostPlus | null>(null);
  const [presets, setPresets] = useState<Preset[]>([]);
  const [tab, setTab] = useState<Tab>("rewrite");
  const [error, setError] = useState("");
  const [okMsg, setOkMsg] = useState("");
  const [busy, setBusy] = useState(false);
  const [preview, setPreview] = useState("");

  const load = () =>
    api.get<Loaded>(`/plus/sites/${id}/vhost`).then((d) => { setData(d); setCfg(d.config); setError(""); }).catch((e) => setError(errText(e)));
  useEffect(() => {
    void load();
    api.get<{ presets: Preset[] }>("/plus/rewrite-presets").then((r) => setPresets(r.presets)).catch(() => setPresets([]));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);

  if (!cfg || !data) {
    return <Page title="站点增强">{error ? <Notice kind="error">{error}</Notice> : <p className="text-dark-300 text-sm">加载中…</p>}</Page>;
  }
  const set = (patch: Partial<VhostPlus>) => { setCfg({ ...cfg, ...patch }); setOkMsg(""); };
  const setWaf = (patch: Partial<Waf>) => set({ waf: { ...cfg.waf, ...patch } });
  const setPhp = (patch: Partial<PhpOpts>) => set({ php: { ...cfg.php, ...patch } });
  const setProxy = (i: number, patch: Partial<ProxyRule>) => set({ proxies: cfg.proxies.map((p, k) => (k === i ? { ...p, ...patch } : p)) });

  const save = async () => {
    setBusy(true); setError(""); setOkMsg("");
    try {
      await longJob(api.put(`/plus/sites/${id}/vhost`, cfg));
      await load();
      setOkMsg("已保存并生效。");
    } catch (e) { setError(errText(e)); } finally { setBusy(false); }
  };
  const doPreview = async () => {
    setError("");
    try { setPreview((await api.post<{ conf: string }>(`/plus/sites/${id}/vhost/preview`, cfg)).conf); setTab("conf"); }
    catch (e) { setError(errText(e)); }
  };
  const usePreset = (key: string) => {
    const p = presets.find((x) => x.key === key);
    if (!p) return set({ rewrite_preset: "" });
    set({ rewrite: p.rules, rewrite_preset: p.key, pathinfo: cfg.pathinfo || p.pathinfo });
  };
  const hasPhp = !!data.template.php_socket || !!cfg.php_version;

  return (
    <Page
      title={`站点增强 · ${data.domain}`}
      subtitle="保存时会先用 nginx -t 检查，检查不通过会自动恢复原配置，并把 nginx 的报错原样显示出来。"
      actions={<><Link to="/plus/sites" className="text-dark-200 text-sm hover:underline">返回列表</Link><Btn kind="ghost" onClick={doPreview}>预览配置</Btn><Btn onClick={save} disabled={busy || !data.live}>{busy ? "保存中…" : "保存"}</Btn></>}
    >
      {!data.live && <Notice kind="info">此站点当前处于停用状态，请先启用站点再修改这些设置。</Notice>}
      {error && <Notice kind="error">{error}</Notice>}
      {okMsg && <Notice kind="ok">{okMsg}</Notice>}
      <div className="flex gap-1 border-b border-dark-600">
        {TABS.map(([k, label]) => (
          <button key={k} onClick={() => setTab(k)} className={`px-4 py-2 text-sm border-b-2 -mb-px ${tab === k ? "border-rust-500 text-rust-400" : "border-transparent text-dark-200 hover:text-dark-50"}`}>{label}</button>
        ))}
      </div>

      {tab === "rewrite" && (
        <Card title="伪静态规则" hint="可直接粘贴其它面板（如宝塔）里的伪静态规则。规则里写了 location / 时，会自动替换站点模板自带的那一条。">
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <Field label="选择预设">
              <select className={inputCls} value={cfg.rewrite_preset} onChange={(e) => usePreset(e.target.value)}>
                <option value="">自定义</option>
                {presets.map((p) => <option key={p.key} value={p.key}>{p.name}</option>)}
              </select>
            </Field>
            <div className="flex items-end pb-2"><Toggle checked={cfg.pathinfo} onChange={(v) => set({ pathinfo: v })} label="开启 PATH_INFO（ThinkPHP、CodeIgniter 等需要）" /></div>
          </div>
          <textarea className={monoCls} rows={16} spellCheck={false} value={cfg.rewrite} onChange={(e) => set({ rewrite: e.target.value, rewrite_preset: cfg.rewrite_preset })} placeholder={"location / {\n    try_files $uri $uri/ /index.php?$query_string;\n}"} />
          {cfg.pathinfo && !hasPhp && <Notice kind="info">此站点不是 PHP 站点。要使用 PATH_INFO，请先在「PHP」页为它选择一个 PHP 版本。</Notice>}
        </Card>
      )}

      {tab === "proxy" && (
        <Card title="反向代理" hint="把某个路径转发到任意主机（可以是其它服务器或外网地址）。路径与模板自带的 location 相同时，以这里为准。" actions={<Btn kind="ghost" onClick={() => set({ proxies: [...cfg.proxies, newProxy()] })}>添加代理</Btn>}>
          {cfg.proxies.length === 0 && <p className="text-dark-300 text-sm">还没有代理规则。</p>}
          {cfg.proxies.map((p, i) => (
            <div key={i} className="border border-dark-600 rounded-lg p-4 space-y-3">
              <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                <Field label="名称"><input className={inputCls} value={p.name} onChange={(e) => setProxy(i, { name: e.target.value })} /></Field>
                <Field label="代理路径" hint="例如 /、/api/、^~ /static/"><input className={monoCls} value={p.path} onChange={(e) => setProxy(i, { path: e.target.value })} /></Field>
                <Field label="目标地址" hint="http:// 或 https:// 开头"><input className={monoCls} value={p.target} onChange={(e) => setProxy(i, { target: e.target.value })} placeholder="https://backend.example.com" /></Field>
                <Field label="发送的 Host" hint="留空 = 访客访问的域名；$proxy_host = 目标域名"><input className={monoCls} value={p.host} onChange={(e) => setProxy(i, { host: e.target.value })} /></Field>
                <Field label="缓存（分钟）" hint="0 = 不缓存"><input type="number" min={0} className={inputCls} value={p.cache_minutes} onChange={(e) => setProxy(i, { cache_minutes: +e.target.value || 0 })} /></Field>
                <Field label="读取超时（秒）"><input type="number" min={1} className={inputCls} value={p.read_timeout} onChange={(e) => setProxy(i, { read_timeout: +e.target.value || 300 })} /></Field>
              </div>
              <Field label="内容替换" hint="每行一条：原文本 => 新文本">
                <textarea className={monoCls} rows={2} value={p.sub_filters.map(([a, b]) => `${a} => ${b}`).join("\n")}
                  onChange={(e) => setProxy(i, { sub_filters: e.target.value.split("\n").filter((l) => l.includes("=>")).map((l) => { const k = l.indexOf("=>"); return [l.slice(0, k).trim(), l.slice(k + 2).trim()] as [string, string]; }) })} />
              </Field>
              <div className="flex flex-wrap items-center gap-5">
                <Toggle checked={p.enabled} onChange={(v) => setProxy(i, { enabled: v })} label="启用" />
                <Toggle checked={p.websocket} onChange={(v) => setProxy(i, { websocket: v })} label="支持 WebSocket" />
                <Toggle checked={p.sni} onChange={(v) => setProxy(i, { sni: v })} label="HTTPS 目标发送 SNI" />
                <span className="flex-1" />
                <Btn kind="danger" onClick={() => set({ proxies: cfg.proxies.filter((_, k) => k !== i) })}>删除</Btn>
              </div>
            </div>
          ))}
        </Card>
      )}

      {tab === "php" && (
        <Card title="PHP 版本" hint="面板自带 PHP 8.1 及以上。更老的项目可以选择旧版本，它们运行在独立容器里，按站点属主身份执行，互不影响。">
          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            <Field label="运行版本">
              <select className={inputCls} value={cfg.php_version} onChange={(e) => set({ php_version: e.target.value })}>
                <option value="">跟随面板设置{data.template.php_socket ? "" : "（当前不是 PHP 站点）"}</option>
                {LEGACY.map((v) => <option key={v} value={v}>PHP {v}（容器）</option>)}
              </select>
            </Field>
            {cfg.php_version && <>
              <Field label="内存上限"><input className={inputCls} value={cfg.php.memory_limit} onChange={(e) => setPhp({ memory_limit: e.target.value })} /></Field>
              <Field label="上传上限（MB）"><input type="number" min={1} className={inputCls} value={cfg.php.upload_max_mb} onChange={(e) => setPhp({ upload_max_mb: +e.target.value || 50 })} /></Field>
              <Field label="最长执行时间（秒）"><input type="number" min={1} className={inputCls} value={cfg.php.max_execution_time} onChange={(e) => setPhp({ max_execution_time: +e.target.value || 300 })} /></Field>
              <Field label="最大进程数"><input type="number" min={1} className={inputCls} value={cfg.php.max_children} onChange={(e) => setPhp({ max_children: +e.target.value || 10 })} /></Field>
              <Field label="禁用函数" hint="留空使用内置的安全列表"><input className={monoCls} value={cfg.php.disable_functions ?? ""} onChange={(e) => setPhp({ disable_functions: e.target.value.trim() ? e.target.value.trim() : null })} /></Field>
            </>}
          </div>
          {cfg.php_version && <div className="flex gap-6">
            <Toggle checked={cfg.php.open_basedir} onChange={(v) => setPhp({ open_basedir: v })} label="防跨站（open_basedir）" />
            <Toggle checked={cfg.php.display_errors} onChange={(v) => setPhp({ display_errors: v })} label="显示错误" />
          </div>}
          {cfg.php_version && <Notice kind="info">首次使用某个版本需要下载镜像（约 700–900MB），保存可能要等几分钟。</Notice>}
        </Card>
      )}

      {tab === "waf" && (
        <Card title="站点防火墙" hint="基于 nginx 的轻量防护：访问频率限制、IP 黑白名单、UA 与 URL 规则、上传目录禁止执行 PHP、防盗链。白名单 IP 不受其它规则限制。">
          <Toggle checked={cfg.uploads_no_php} onChange={(v) => set({ uploads_no_php: v })} label="禁止运行 WordPress 上传目录（wp-content/uploads）里的 PHP，不用启用防火墙" />
          <Toggle checked={cfg.waf.enabled} onChange={(v) => setWaf({ enabled: v })} label="启用防火墙" />
          {cfg.waf.enabled && <>
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <Field label="每个 IP 每秒请求数上限" hint="0 = 不限制；超出返回 429"><input type="number" min={0} className={inputCls} value={cfg.waf.cc_rate} onChange={(e) => setWaf({ cc_rate: +e.target.value || 0 })} /></Field>
              <Field label="允许的突发请求数" hint="0 = 自动取上限的 2 倍"><input type="number" min={0} className={inputCls} value={cfg.waf.cc_burst} onChange={(e) => setWaf({ cc_burst: +e.target.value || 0 })} /></Field>
              <Field label="IP 白名单" hint="每行一个 IP 或网段"><textarea className={monoCls} rows={4} value={fromLines(cfg.waf.ip_white)} onChange={(e) => setWaf({ ip_white: toLines(e.target.value) })} /></Field>
              <Field label="IP 黑名单" hint="每行一个 IP 或网段"><textarea className={monoCls} rows={4} value={fromLines(cfg.waf.ip_black)} onChange={(e) => setWaf({ ip_black: toLines(e.target.value) })} /></Field>
              <Field label="拦截的 User-Agent" hint="每行一条正则，不区分大小写，例如 sqlmap|nikto"><textarea className={monoCls} rows={4} value={fromLines(cfg.waf.ua_black)} onChange={(e) => setWaf({ ua_black: toLines(e.target.value) })} /></Field>
              <Field label="拦截的 URL" hint={"每行一条正则，例如 \\.(?:sql|bak|zip)$"}><textarea className={monoCls} rows={4} value={fromLines(cfg.waf.uri_black)} onChange={(e) => setWaf({ uri_black: toLines(e.target.value) })} /></Field>
              <Field label="禁止执行 PHP 的目录" hint="每行一个，相对网站根目录，例如 uploads"><textarea className={monoCls} rows={3} value={fromLines(cfg.waf.no_php_dirs)} onChange={(e) => setWaf({ no_php_dirs: toLines(e.target.value) })} /></Field>
              <div className="space-y-3">
                <Field label="防盗链的文件后缀" hint="空格分隔，例如 jpg png gif mp4；留空 = 关闭"><input className={monoCls} value={cfg.waf.hotlink_exts.join(" ")} onChange={(e) => setWaf({ hotlink_exts: e.target.value.split(/\s+/).filter(Boolean) })} /></Field>
                <Field label="允许引用的域名" hint="空格分隔，本站域名自动允许"><input className={monoCls} value={cfg.waf.hotlink_allow.join(" ")} onChange={(e) => setWaf({ hotlink_allow: e.target.value.split(/\s+/).filter(Boolean) })} /></Field>
                <Toggle checked={cfg.waf.hotlink_allow_empty} onChange={(v) => setWaf({ hotlink_allow_empty: v })} label="允许空来源（直接打开）" />
              </div>
            </div>
          </>}
        </Card>
      )}

      {tab === "adv" && (
        <Card title="高级设置" hint="一般不需要改动。">
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <Field label="运行目录" hint={`留空使用 ${data.template.root || "模板默认值"}；必须位于 /var/www/${data.domain} 之内`}><input className={monoCls} value={cfg.root} onChange={(e) => set({ root: e.target.value.trim() })} /></Field>
            <Field label="默认文档" hint={`留空使用 ${data.template.index || "模板默认值"}`}><input className={monoCls} value={cfg.index} onChange={(e) => set({ index: e.target.value })} /></Field>
          </div>
          <Field label="追加到 server 块末尾的配置"><textarea className={monoCls} rows={8} spellCheck={false} value={cfg.server_tail} onChange={(e) => set({ server_tail: e.target.value })} /></Field>
          <Field label="http 级配置（map、upstream、limit_req_zone 等）"><textarea className={monoCls} rows={6} spellCheck={false} value={cfg.http_snippet} onChange={(e) => set({ http_snippet: e.target.value })} /></Field>
        </Card>
      )}

      {tab === "conf" && (
        <Card title={preview ? "预览：保存后将写入的配置" : "当前生效的配置文件"} hint="只读。以 #dpplus-off# 开头的行是被这里的设置替换掉的模板内容，清空设置后会原样恢复。" actions={preview ? <Btn kind="ghost" onClick={() => setPreview("")}>查看当前配置</Btn> : undefined}>
          <pre className="bg-dark-900 border border-dark-600 rounded-lg p-4 text-xs text-dark-100 overflow-auto max-h-[70vh]">{(preview || data.conf).replace(/^(\s*\n)+/, "")}</pre>
        </Card>
      )}
    </Page>
  );
}
