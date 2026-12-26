// 宝塔式的「域名解析」页：先是域名表格，点进某个域名后是它的解析记录表，
// 旁边的页签放 DNSSEC、变更记录、查询统计和 Cloudflare 设置、区域传送。
// 数据和操作走原版的 /api/dns（Cloudflare、PowerDNS）。只有管理员能用，每个管理员只看得到自己加的域名。
// 正在看的域名记在地址的 ?zone= 里，刷新和后退都有效。
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Link, Navigate, useSearchParams } from "react-router-dom";
import { api } from "../../../api";
import { useAuth } from "../../../context/AuthContext";
import { useServer } from "../../../context/ServerContext";
import { t as tr } from "../../i18n";
import {
  BtActions, BtBtn, BtCard, BtConfirm, BtDialog, BtNotice, BtPage, BtRow, BtSearch, BtState, BtTable, BtTabs, BtToolbar,
  errText, localTime, useT, type BtColumn,
} from "../kit";

interface Zone { id: string; domain: string; provider: string; cf_zone_id?: string | null; created_at: string }
interface Rec { id: string; type: string; name: string; content: string; ttl: number; proxied?: boolean; proxiable?: boolean; priority?: number | null }
interface NewRec { type: string; name: string; content: string; ttl: number; priority?: number }
interface RecForm { id: string | null; type: string; name: string; content: string; ttl: string; custom: string; proxied: boolean; priority: string }
interface DnssecKey { id: number; keytype: string; flags: number; algorithm_id?: number | null; algorithm: string; key_tag?: number | null; public_key: string; ds: string[] }
interface Dnssec { supported: boolean; manageable?: boolean; active: boolean; status?: string; nsec3param?: string; api_rectify?: boolean; ds_record?: string | null; key_tag?: number | null; algorithm?: string | null; keys?: DnssecKey[] }
interface Change { action: string; details: string | null; user: string; time: string }
interface Analytics { supported: boolean; available?: boolean; total_queries?: number; avg_response_ms?: number; by_type?: { type: string; queries: number }[]; message?: string }
interface Transfers { allow_axfr_from: string[]; also_notify: string[] }
interface Prop { results: { label: string; resolver: string; value: string; found: boolean }[]; propagated: number; total: number }
interface Health { checks?: { check: string; status: string; detail: string }[]; pass: number; fail: number; total: number }
interface Ask { title: string; text: ReactNode; ok: string; danger?: boolean; run: () => Promise<string | void> }
type T = (zh: string, en: string) => string;

const TYPES = ["A", "AAAA", "CNAME", "MX", "TXT", "NS", "SRV", "CAA"];
const PROXY_TYPES = ["A", "AAAA", "CNAME"];
const CF_PAGE = 100; // 后端向 Cloudflare 只取第一页 100 条
const zoneKey = (z: Zone) => z.id;
const recKey = (r: Rec) => r.id;
const changeKey = (c: Change & { i: number }) => String(c.i);
const typeRowKey = (x: { type: string }) => x.type;
const isPdns = (z: Zone) => z.provider === "powerdns";
// PowerDNS 的记录编号里带着内容，后端只收 256 个字符以内的编号，太长的记录改不了也删不掉
const locked = (r: Rec) => r.id.length > 256;

const shortName = (name: string, domain: string) => {
  const n = name.replace(/\.$/, "");
  return n === domain ? "@" : n.endsWith(`.${domain}`) ? n.slice(0, -domain.length - 1) : n;
};
const inZone = (name: string, domain: string) => name === domain || name.endsWith(`.${domain}`);
const fullName = (input: string, domain: string) => {
  const n = input.trim().replace(/\.$/, "");
  return n === "@" || n === "" ? domain : inZone(n, domain) ? n : `${n}.${domain}`;
};
const dot = (s: string) => (s.endsWith(".") ? s : `${s}.`);
const quoted = (s: string) => (s.startsWith('"') ? s : (s.match(/[\s\S]{1,255}/g) || [""]).map((x) => `"${x.replace(/(["\\])/g, "\\$1")}"`).join(" "));

/** 整理成接口要的请求体。PowerDNS 要求 TXT 带引号、SRV 的目标以点结尾，面板后端不代劳，在这里补上。 */
function bodyOf(r: NewRec & { proxied?: boolean }, z: Zone): Record<string, unknown> {
  let content = r.content.trim();
  if (["CNAME", "MX", "NS"].includes(r.type) && content === "@") content = z.domain;
  if (isPdns(z) && r.type === "TXT") content = quoted(content);
  if (isPdns(z) && r.type === "SRV") content = dot(content);
  const body: Record<string, unknown> = { type: r.type, name: fullName(r.name, z.domain), content, ttl: r.ttl };
  if (!isPdns(z) && PROXY_TYPES.includes(r.type)) body.proxied = !!r.proxied;
  if (r.type === "MX") body.priority = r.priority ?? 10;
  return body;
}

const UNIT: Record<string, number> = { s: 1, m: 60, h: 3600, d: 86400, w: 604800 };
const TTL_RE = /^(\d+)([smhdw]?)$/i;
const secs = (s: string) => { const m = TTL_RE.exec(s); return m ? Number(m[1]) * (UNIT[m[2].toLowerCase()] || 1) : null; };

/** 解析粘贴进来的 BIND 区域文件，一行一条；认不出的行（SOA、跨行的括号、别的类型）只计数。 */
function parseZone(text: string, domain: string): { recs: NewRec[]; skipped: number } {
  const recs: NewRec[] = [];
  let skipped = 0;
  let origin = domain;
  let ttlDefault = 3600;
  let last = domain;
  const abs = (n: string) => (n === "@" ? origin : n.endsWith(".") ? n.slice(0, -1) : `${n}.${origin}`);
  for (const raw of text.split(/\r?\n/)) {
    const line = (/^(?:"(?:[^"\\]|\\.)*"|[^;"])*/.exec(raw)?.[0] || "").trim(); // 去掉引号外的注释
    if (!line) continue;
    const parts = line.split(/\s+/);
    if (/^\$ORIGIN$/i.test(parts[0]) && parts[1]) { origin = parts[1].replace(/\.$/, ""); continue; }
    if (/^\$TTL$/i.test(parts[0]) && parts[1]) { ttlDefault = secs(parts[1]) ?? ttlDefault; continue; }
    // 行首有空白、第一项又不是主机名时，沿用上一条的主机名
    const reuse = /^\s/.test(raw) && (TTL_RE.test(parts[0]) || parts[0].toUpperCase() === "IN" || TYPES.includes(parts[0].toUpperCase()));
    const name = reuse ? last : abs(parts[0]);
    let i = reuse ? 0 : 1;
    let ttl = ttlDefault;
    for (; i < parts.length; i++) {
      if (parts[i].toUpperCase() === "IN") continue;
      const s = secs(parts[i]);
      if (s === null) break;
      ttl = s;
    }
    const type = (parts[i] || "").toUpperCase();
    let content = new RegExp(`^(?:\\S+\\s+){${i + 1}}(.+)$`).exec(line)?.[1] || "";
    if (!TYPES.includes(type) || !content || !inZone(name, domain) || content.replace(/"[^"]*"/g, "").includes("(")) { skipped++; continue; }
    let priority: number | undefined;
    const mx = type === "MX" ? /^(\d+)\s+(\S+)$/.exec(content) : null;
    if (mx) { priority = Number(mx[1]); content = mx[2]; }
    if (["CNAME", "MX", "NS"].includes(type)) content = content === "@" || content.endsWith(".") || !content.includes(".") ? abs(content) : content;
    last = name;
    recs.push({ type, name, content, ttl, priority });
  }
  return { recs, skipped };
}

function zoneFile(z: Zone, records: Rec[]): string {
  const rows = records.map((r) => {
    const content = ["CNAME", "MX", "NS", "SRV"].includes(r.type) ? dot(r.content) : r.type === "TXT" ? quoted(r.content) : r.content;
    return `${shortName(r.name, z.domain)}\t${r.ttl}\tIN\t${r.type}\t${r.type === "MX" ? `${r.priority ?? 10}\t` : ""}${content}`;
  });
  return `; Zone file for ${z.domain}\n\n$ORIGIN ${z.domain}.\n$TTL 3600\n\n${rows.join("\n")}\n`;
}

const TTL_OPTIONS: [number, string, string][] = [[60, "1 分钟", "1 min"], [300, "5 分钟", "5 min"], [600, "10 分钟", "10 min"], [3600, "1 小时", "1 hour"], [86400, "1 天", "1 day"]];
const ttlText = (n: number, t: T) => {
  const o = n === 1 ? ["自动", "Auto"] : TTL_OPTIONS.find((x) => x[0] === n)?.slice(1) as string[] | undefined;
  return o ? t(o[0], o[1]) : t(`${n} 秒`, `${n} s`);
};
const provName = (p: string) => (p === "powerdns" ? "PowerDNS" : "Cloudflare");

/** 一次读取加手动重读；换地址和卸载后的响应丢掉。 */
function useLoad<D>(path: string) {
  const [data, setData] = useState<D | null>(null);
  const [error, setError] = useState("");
  const [n, setN] = useState(0);
  useEffect(() => {
    let gone = false;
    api.get<D>(path).then((d) => { if (!gone) { setData(d); setError(""); } }).catch((e) => { if (!gone) setError(tr(errText(e))); });
    return () => { gone = true; };
  }, [path, n]);
  return { data, setData, error, reload: () => { setData(null); setError(""); setN((x) => x + 1); } };
}

/** 执行操作、显示结果、先问再做。 */
function useAct(after?: () => unknown) {
  const t = useT();
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [ok, setOk] = useState("");
  const [ask, setAsk] = useState<Ask | null>(null);
  const act = async (key: string, fn: () => Promise<string | void>) => {
    setBusy(key);
    setError("");
    setOk("");
    let done = true;
    try {
      setOk((await fn()) || "");
    } catch (err) {
      setError(tr(errText(err)));
      done = false;
    }
    await after?.(); // 批量操作可能只成功了一半，失败也要重读
    setBusy("");
    return done;
  };
  const notices = (
    <>
      {error && <div className="mb-3"><BtNotice kind="error" onClose={() => setError("")}>{error}</BtNotice></div>}
      {ok && <div className="mb-3"><BtNotice kind="ok" onClose={() => setOk("")}>{ok}</BtNotice></div>}
    </>
  );
  const confirm = ask && (
    <BtConfirm title={ask.title} danger={ask.danger} busy={busy === "ask"} okText={ask.ok} onCancel={() => setAsk(null)} onOk={async () => { await act("ask", ask.run); setAsk(null); }}>
      {typeof ask.text === "string" ? <p>{ask.text}</p> : ask.text}
    </BtConfirm>
  );
  return { t, busy, error, setError, setOk, act, setAsk, notices, confirm };
}

function Waiting({ error, retry }: { error: string; retry: () => void }) {
  const t = useT();
  if (!error) return <div className="bt-empty">{t("加载中…", "Loading…")}</div>;
  return (
    <>
      <BtNotice kind="error">{t("读取失败：", "Could not load: ")}{error}</BtNotice>
      <div className="mt-3"><BtBtn onClick={retry}>{t("重试", "Retry")}</BtBtn></div>
    </>
  );
}

function CopyLine({ label, value }: { label: string; value: string }) {
  const t = useT();
  const [state, setState] = useState("");
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(value);
      setState("ok");
    } catch {
      setState("bad"); // 没有 HTTPS 时浏览器不给用剪贴板
    }
  };
  return (
    <BtRow label={label}>
      <span className="pt-1.5 font-mono break-all">{value}<button type="button" className="bt-link ml-3 font-sans" onClick={() => { void copy(); }}>{state === "ok" ? t("已复制", "Copied") : state === "bad" ? t("复制失败，请手动选中", "Copy failed; select it by hand") : t("复制", "Copy")}</button></span>
    </BtRow>
  );
}

/* ── 域名里的次级页签 ─────────────────────────────── */

function DnssecTab({ zone }: { zone: Zone }) {
  const { data: d, setData, error, reload } = useLoad<Dnssec>(`/dns/zones/${zone.id}/dnssec`);
  const { t, busy, act, setAsk, notices, confirm } = useAct();
  if (!d) return <Waiting error={error} retry={reload} />;
  if (!d.supported) return <div className="bt-empty">{t("这个服务商不支持 DNSSEC", "DNSSEC is not supported by this provider")}</div>;
  const set = async (enabled: boolean) => {
    setData(await api.put<Dnssec>(`/dns/zones/${zone.id}/dnssec`, { enabled }));
    return enabled ? t("DNSSEC 已开启。请把下面的 DS 或 DNSKEY 填到域名注册商那里，才算真正生效。", "DNSSEC enabled. Add the DS or DNSKEY below at your registrar to complete it.") : t("DNSSEC 已关闭，签名密钥已删除", "DNSSEC disabled and keys removed");
  };
  const STATUS: Record<string, [string, string]> = { active: ["已开启", "Active"], disabled: ["未开启", "Disabled"], pending: ["等待注册商生效", "Pending at registrar"], "pending-disabled": ["正在关闭", "Being disabled"], error: ["出错", "Error"], unknown: ["读不到状态，令牌可能没有权限", "Unknown; the token may lack permission"] };
  const st = STATUS[d.status || (d.active ? "active" : "disabled")];
  return (
    <>
      {notices}
      <dl className="bt-kv mb-4">
        <div><dt>{t("状态", "Status")}</dt><dd className={d.active ? "text-rust-400" : undefined}>{st ? t(...st) : d.status}</dd></div>
        <div><dt>{t("算法", "Algorithm")}</dt><dd>{d.algorithm || "-"}</dd></div>
        <div><dt>Key Tag</dt><dd>{d.key_tag ?? "-"}</dd></div>
        {d.manageable && <div><dt>NSEC3</dt><dd>{d.nsec3param || "-"}</dd></div>}
        {d.manageable && <div><dt>API Rectify</dt><dd>{d.api_rectify ? t("开", "On") : t("关", "Off")}</dd></div>}
      </dl>
      <BtToolbar>
        {d.manageable && !d.active && <BtBtn kind="primary" disabled={!!busy} onClick={() => { void act("on", () => set(true)); }}>{busy === "on" ? t("开启中…", "Enabling…") : t("开启 DNSSEC", "Enable DNSSEC")}</BtBtn>}
        {d.manageable && d.active && <BtBtn kind="danger" disabled={!!busy} onClick={() => setAsk({
          title: t("关闭 DNSSEC", "Disable DNSSEC"), ok: t("关闭并删除密钥", "Disable and delete keys"), danger: true,
          text: t(`确定关闭 ${zone.domain} 的 DNSSEC 吗？签名密钥会删除，不能恢复，重新开启会生成新的密钥。请先到域名注册商那里删掉 DS / DNSKEY，等 TTL 过期后再关；注册商那边还留着 DS 就关闭，会让做校验的解析器解析失败，网站打不开。`, `Disable DNSSEC for ${zone.domain} and delete its signing keys? They cannot be recovered. First remove the DS / DNSKEY at your registrar and wait for the TTL to expire; otherwise validating resolvers return SERVFAIL.`),
          run: () => set(false),
        })}>{t("关闭 DNSSEC", "Disable DNSSEC")}</BtBtn>}
        <span className="flex-1" />
        <BtBtn onClick={reload}>{t("刷新", "Refresh")}</BtBtn>
      </BtToolbar>
      {(d.keys || []).map((k) => (
        <div key={k.id} className="bt-section mt-4">
          <div className="bt-section-title mb-3">{k.keytype.toUpperCase()}　Flags {k.flags}　{t("算法", "Algorithm")} {k.algorithm_id ? `${k.algorithm_id} (${k.algorithm})` : k.algorithm}{k.key_tag != null && `　Key Tag ${k.key_tag}`}</div>
          {k.ds.map((ds, i) => <CopyLine key={i} label={t("DS 记录", "DS record")} value={ds} />)}
          {k.public_key && <CopyLine label={t("公钥 DNSKEY", "Public key")} value={k.public_key} />}
        </div>
      ))}
      {!d.keys?.length && d.ds_record && <CopyLine label={t("DS 记录", "DS record")} value={d.ds_record} />}
      <ul className="bt-tips mt-3">
        <li>{t("DNSSEC 给解析结果加签名，防止被篡改。开启后要把 DS 记录（多数注册商）或 DNSKEY（少数注册商）填到域名注册商那里。", "DNSSEC signs DNS answers. After enabling, publish the DS record (most registrars) or the DNSKEY (some) at your registrar.")}</li>
        {!d.manageable && <li>{t("Cloudflare 域名的 DNSSEC 要到 Cloudflare 后台开关，这里只能查看。", "For Cloudflare zones, DNSSEC is switched in the Cloudflare dashboard; this view is read-only.")}</li>}
      </ul>
      {confirm}
    </>
  );
}

function ChangeTab({ zone }: { zone: Zone }) {
  const t = useT();
  const { data, error, reload } = useLoad<{ entries?: Change[] }>(`/dns/zones/${zone.id}/changelog`);
  const rows = useMemo(() => (data?.entries || []).map((e, i) => ({ ...e, i })), [data]);
  if (!data) return <Waiting error={error} retry={reload} />;
  const NAMES: Record<string, [string, string]> = {
    "dns.zone.create": ["添加域名", "Zone added"], "dns.record.create": ["添加记录", "Record added"], "dns.record.update": ["修改记录", "Record changed"], "dns.record.delete": ["删除记录", "Record deleted"],
    "dns.dnssec.enable": ["开启 DNSSEC", "DNSSEC enabled"], "dns.dnssec.disable": ["关闭 DNSSEC", "DNSSEC disabled"], "dns.pdns.transfers.update": ["修改区域传送", "Transfers changed"], "dns.pdns.notify": ["通知辅助服务器", "Secondaries notified"],
    "dns.cf.cache.purge.full": ["清除全部缓存", "Cache purged"], "dns.cf.cache.purge.selective": ["清除部分缓存", "URLs purged"],
  };
  const name = (a: string) => (NAMES[a] ? t(...NAMES[a]) : a.startsWith("dns.cf.setting.") ? t(`修改 Cloudflare 设置：${a.slice(15)}`, `Cloudflare setting: ${a.slice(15)}`) : a);
  return (
    <>
      <BtToolbar><span className="flex-1" /><BtBtn onClick={reload}>{t("刷新", "Refresh")}</BtBtn></BtToolbar>
      <BtTable rows={rows} rowKey={changeKey} empty={t("还没有变更记录", "No changes recorded yet")} columns={[
        { key: "time", title: t("时间", "Time"), render: (c) => localTime(c.time) },
        { key: "action", title: t("操作", "Action"), render: (c) => <span className={c.action.includes("delete") || c.action.includes("disable") ? "text-danger-500" : undefined}>{name(c.action)}</span> },
        { key: "details", title: t("内容", "Details"), render: (c) => <span className="font-mono">{c.details || "-"}</span> },
        { key: "user", title: t("操作人", "User"), render: (c) => c.user || "-" },
      ]} />
      <ul className="bt-tips mt-3"><li>{t("只有你自己在面板里做的最近 50 次改动；在服务商后台改的不在这里。", "Only your own latest 50 changes made through the panel; changes made at the provider are not listed.")}</li></ul>
    </>
  );
}

function StatsTab({ zone }: { zone: Zone }) {
  const t = useT();
  const { data: d, error, reload } = useLoad<Analytics>(`/dns/zones/${zone.id}/analytics`);
  const rows = useMemo(() => d?.by_type || [], [d]);
  if (!d) return <Waiting error={error} retry={reload} />;
  if (!d.supported || !d.available) return <div className="bt-empty">{t("Cloudflare 没有给出查询统计，可能需要付费套餐，或者令牌没有权限", "Cloudflare returned no DNS analytics; it may need a paid plan or more token permissions")}</div>;
  return (
    <>
      <dl className="bt-kv mb-4">
        <div><dt>{t("24 小时查询次数", "Queries (24h)")}</dt><dd>{(d.total_queries || 0).toLocaleString()}</dd></div>
        <div><dt>{t("平均响应", "Avg response")}</dt><dd>{d.avg_response_ms ?? 0} ms</dd></div>
      </dl>
      <BtTable rows={rows} rowKey={typeRowKey} columns={[
        { key: "type", title: t("记录类型", "Type"), sort: (x) => x.type, render: (x) => <span className="bt-tag">{x.type || "-"}</span> },
        { key: "queries", title: t("查询次数", "Queries"), sort: (x) => x.queries, render: (x) => (x.queries || 0).toLocaleString() },
      ]} />
    </>
  );
}

const CF_SETTINGS: { key: string; zh: string; en: string; note: [string, string]; options: [string, string, string][] }[] = [
  { key: "security_level", zh: "安全级别", en: "Security level", note: ["级别越高，越多访客要先通过验证；「遭受攻击」会让每个访客都先等几秒检查。", "Higher levels challenge more visitors; Under Attack makes everyone wait for a check."], options: [["off", "关闭", "Off"], ["essentially_off", "基本关闭", "Essentially off"], ["low", "低", "Low"], ["medium", "中", "Medium"], ["high", "高", "High"], ["under_attack", "遭受攻击", "Under attack"]] },
  { key: "ssl", zh: "SSL 模式", en: "SSL mode", note: ["指 Cloudflare 到源站这一段。模式和源站证书对不上时，网站会打不开或反复跳转。", "Covers Cloudflare to your origin. A mode that does not match the origin certificate breaks the site or loops redirects."], options: [["off", "关闭", "Off"], ["flexible", "灵活", "Flexible"], ["full", "完全", "Full"], ["strict", "完全（严格）", "Full (strict)"]] },
  { key: "min_tls_version", zh: "最低 TLS 版本", en: "Min TLS version", note: ["调高后，太旧的浏览器和程序会连不上。", "Raising it locks out very old browsers and clients."], options: [["1.0", "TLS 1.0", "TLS 1.0"], ["1.1", "TLS 1.1", "TLS 1.1"], ["1.2", "TLS 1.2", "TLS 1.2"], ["1.3", "TLS 1.3", "TLS 1.3"]] },
  { key: "always_use_https", zh: "强制 HTTPS", en: "Always use HTTPS", note: ["开启后，http 访问都会跳转到 https。", "Redirects every http request to https."], options: [["on", "已开启", "On"], ["off", "已关闭", "Off"]] },
  { key: "development_mode", zh: "开发模式", en: "Development mode", note: ["开启后暂时不走缓存，改动立刻看得到，3 小时后自动关闭。", "Bypasses the cache so changes show at once; turns itself off after 3 hours."], options: [["on", "已开启", "On"], ["off", "已关闭", "Off"]] },
];

function CloudflareTab({ zone }: { zone: Zone }) {
  const { data, setData, error, reload } = useLoad<{ supported: boolean; settings?: Record<string, string> }>(`/dns/zones/${zone.id}/cf/settings`);
  const { t, busy, act, setAsk, notices, confirm } = useAct();
  const [urls, setUrls] = useState("");
  const files = urls.split(/\s+/).filter(Boolean);
  const cur = data?.settings || {};
  const change = (s: (typeof CF_SETTINGS)[number], value: string) => {
    const label = (v?: string) => { const o = s.options.find((x) => x[0] === v); return o ? t(o[1], o[2]) : v || t("未知", "unknown"); };
    setAsk({
      title: t(`修改${s.zh}`, `Change ${s.en}`), ok: t("修改", "Change"),
      text: t(`确定把 ${zone.domain} 的「${s.zh}」从「${label(cur[s.key])}」改成「${label(value)}」吗？会立即在 Cloudflare 生效，以后可以改回来。${s.note[0]}`, `Change ${s.en} of ${zone.domain} from "${label(cur[s.key])}" to "${label(value)}"? It takes effect at Cloudflare immediately and can be changed back. ${s.note[1]}`),
      run: async () => {
        await api.put(`/dns/zones/${zone.id}/cf/settings`, { setting: s.key, value });
        setData((old) => old && { ...old, settings: { ...old.settings, [s.key]: value } });
        return t(`${s.zh}已改成「${label(value)}」`, `${s.en} set to "${label(value)}"`);
      },
    });
  };
  return (
    <>
      {notices}
      <div className="bt-section">
        <div className="bt-section-title mb-4">{t("域名设置", "Zone settings")}</div>
        {!data ? <Waiting error={error} retry={reload} /> : CF_SETTINGS.map((s) => (
          <BtRow key={s.key} label={t(s.zh, s.en)} hint={t(...s.note)}>
            {cur[s.key] === undefined ? <span className="pt-1.5 text-dark-300">{t("读不到当前值，令牌可能没有「区域设置」权限", "Current value unavailable; the token may lack the Zone Settings permission")}</span>
              : s.options.length === 2 ? <span className="pt-1.5"><BtState on={cur[s.key] === "on"} onText={t("已开启", "On")} offText={t("已关闭", "Off")} title={t("点击切换", "Click to switch")} onClick={() => change(s, cur[s.key] === "on" ? "off" : "on")} /></span>
              : (
                <select className="bt-select" style={{ width: 200 }} value={cur[s.key]} onChange={(e) => change(s, e.target.value)} aria-label={t(s.zh, s.en)}>
                  {!s.options.some((o) => o[0] === cur[s.key]) && <option value={cur[s.key]}>{cur[s.key]}</option>}
                  {s.options.map((o) => <option key={o[0]} value={o[0]}>{t(o[1], o[2])}</option>)}
                </select>
              )}
          </BtRow>
        ))}
      </div>
      <div className="bt-section mt-4">
        <div className="bt-section-title mb-4">{t("清除缓存", "Purge cache")}</div>
        <BtRow label={t("指定地址", "URLs")} hint={t("一行一个完整地址，最多 30 个；不填就清除整个域名的缓存。", "One full URL per line, up to 30; leave empty to purge the whole zone.")}>
          <textarea className="bt-input bt-code" rows={4} value={urls} onChange={(e) => setUrls(e.target.value)} placeholder={`https://${zone.domain}/style.css`} />
          <BtBtn kind="danger" disabled={!!busy || files.length > 30} onClick={() => setAsk({
            title: t("清除 Cloudflare 缓存", "Purge Cloudflare cache"), ok: t("清除", "Purge"), danger: true,
            text: files.length ? t(`确定清除这 ${files.length} 个地址的缓存吗？立即生效，不能撤销，下次访问会重新从源站读取。`, `Purge ${files.length} URL(s)? This cannot be undone; they are fetched from the origin again.`) : t(`确定清除 ${zone.domain} 的全部缓存吗？立即生效，不能撤销；缓存重新建立之前访问都会回到源站，源站压力会暂时变大。`, `Purge the entire cache of ${zone.domain}? This cannot be undone, and requests go to your origin until it refills.`),
            run: async () => {
              await api.post(`/dns/zones/${zone.id}/cf/cache/purge`, files.length ? { files } : {});
              return files.length ? t(`${files.length} 个地址的缓存已清除`, `${files.length} URL(s) purged`) : t("全部缓存已清除", "Entire cache purged");
            },
          })}>{files.length > 30 ? t("最多 30 个地址", "30 URLs at most") : files.length ? t(`清除 ${files.length} 个地址`, `Purge ${files.length} URL(s)`) : t("清除全部缓存", "Purge everything")}</BtBtn>
        </BtRow>
      </div>
      {confirm}
    </>
  );
}

function TransferTab({ zone }: { zone: Zone }) {
  const path = `/dns/zones/${zone.id}/pdns/transfers`;
  const { data, error, reload } = useLoad<Transfers>(path);
  const { t, busy, act, notices } = useAct();
  const [axfr, setAxfr] = useState("");
  const [notify, setNotify] = useState("");
  const fill = (d: Transfers) => { setAxfr((d.allow_axfr_from || []).join("\n")); setNotify((d.also_notify || []).join("\n")); };
  useEffect(() => { if (data) fill(data); }, [data]);
  // 没读到当前值就不给表单：空表单一保存会把原来的名单清掉
  if (!data) return <Waiting error={error} retry={reload} />;
  const list = (s: string) => s.split(/[\n,]+/).map((x) => x.trim()).filter(Boolean);
  return (
    <>
      {notices}
      <BtRow label={t("允许传送", "Allow AXFR")} hint={t("允许拉取整个域名数据的辅助服务器。一行一个 IP、网段，或者写 AUTO-NS（自动取 NS 记录里的服务器）。", "Secondaries allowed to pull the zone. One IP, CIDR or AUTO-NS per line.")}>
        <textarea className="bt-input bt-code" rows={5} value={axfr} onChange={(e) => setAxfr(e.target.value)} placeholder={"AUTO-NS\n203.0.113.5\n2001:db8::/32"} />
      </BtRow>
      <BtRow label={t("变更通知", "Also notify")} hint={t("域名有改动时通知这些服务器。一行一个 IP 或 IP:端口，IPv6 带端口写成 [地址]:端口。", "Servers told about changes. One IP or IP:port per line; write IPv6 as [addr]:port.")}>
        <textarea className="bt-input bt-code" rows={5} value={notify} onChange={(e) => setNotify(e.target.value)} placeholder={"203.0.113.5\n[2001:db8::1]:53"} />
        <span className="flex gap-2">
          <BtBtn kind="primary" disabled={!!busy} onClick={() => { void act("save", async () => { fill(await api.put<Transfers>(path, { allow_axfr_from: list(axfr), also_notify: list(notify) })); return t("区域传送设置已保存", "Zone transfer settings saved"); }); }}>{busy === "save" ? t("保存中…", "Saving…") : t("保存", "Save")}</BtBtn>
          <BtBtn disabled={!!busy} onClick={() => { void act("notify", async () => { const r = await api.post<{ result?: string }>(`/dns/zones/${zone.id}/pdns/notify`, {}); return `${t("已让 PowerDNS 通知辅助服务器", "PowerDNS was asked to notify the secondaries")}${r.result ? `：${r.result}` : ""}`; }); }}>{busy === "notify" ? t("通知中…", "Notifying…") : t("立即通知", "Notify now")}</BtBtn>
        </span>
      </BtRow>
      <ul className="bt-tips mt-3"><li>{t("PowerDNS 的 pdns.conf 里要有 disable-axfr=no 和 primary=yes，这里的设置才起作用。", "Requires disable-axfr=no and primary=yes in pdns.conf.")}</li></ul>
    </>
  );
}

/* ── 检测弹窗 ─────────────────────────────────────── */

function usePost<D>(path: string, body: Record<string, string>) {
  const [data, setData] = useState<D | null>(null);
  const [error, setError] = useState("");
  const text = JSON.stringify(body);
  useEffect(() => {
    let gone = false;
    api.post<D>(path, JSON.parse(text)).then((d) => { if (!gone) setData(d); }).catch((e) => { if (!gone) setError(tr(errText(e))); });
    return () => { gone = true; };
  }, [path, text]);
  return { data, error };
}

function PropDialog({ rec, onClose }: { rec: Rec; onClose: () => void }) {
  const t = useT();
  const { data, error } = usePost<Prop>("/dns/propagation", { name: rec.name, type: rec.type });
  return (
    <BtDialog title={t(`检测生效：${rec.name}（${rec.type}）`, `Propagation: ${rec.name} (${rec.type})`)} width={680} onClose={onClose}>
      {error && <BtNotice kind="error">{t("检测失败：", "Check failed: ")}{error}</BtNotice>}
      {!error && !data && <div className="bt-empty">{t("正在询问各家公共 DNS，最多要十几秒…", "Asking public resolvers, this can take a few seconds…")}</div>}
      {data && (
        <>
          <p className="mb-3">{t("应当是：", "Expected: ")}<span className="font-mono break-all">{rec.content}</span></p>
          <table className="bt-table">
            <thead><tr><th>{t("公共 DNS", "Resolver")}</th><th>IP</th><th>{t("查到的结果", "Answer")}</th></tr></thead>
            <tbody>{data.results.map((r) => <tr key={r.resolver}><td>{r.label}</td><td className="font-mono">{r.resolver}</td><td className={`font-mono ${r.found ? "" : "text-danger-500"}`} style={{ whiteSpace: "pre-line", wordBreak: "break-all" }}>{r.found ? r.value : t("没有结果", "No response")}</td></tr>)}</tbody>
          </table>
          <ul className="bt-tips mt-3">
            <li>{t(`${data.total} 家里有 ${data.propagated} 家查到了结果。这里只看有没有结果，是不是新值请和上面对照。`, `${data.propagated} of ${data.total} resolvers answered. This only shows that an answer exists; compare it with the expected value.`)}</li>
            {rec.proxied && <li>{t("开了代理的记录会查到 Cloudflare 的 IP，不是源站 IP，这是正常的。", "Proxied records answer with Cloudflare addresses, which is normal.")}</li>}
            {data.propagated === 0 && <li>{t("一家都没有结果时，也可能是这台服务器访问不了外部 DNS，或没有安装 dig。", "No answers at all may also mean this server cannot reach outside DNS or has no dig installed.")}</li>}
          </ul>
        </>
      )}
    </BtDialog>
  );
}

const CHECKS: Record<string, [string, string]> = { "SOA Record": ["SOA 记录", "SOA record"], "NS Records": ["NS 记录", "NS records"], "A Record": ["A 记录", "A record"], "MX Record": ["MX 记录", "MX record"], "SPF Record": ["SPF 记录", "SPF record"], DNSSEC: ["DNSSEC", "DNSSEC"] };
const DETAILS: Record<string, string> = {
  "No SOA record found": "没有 SOA 记录，域名可能没有委派到有效的 DNS 服务器", "No A record — domain won't resolve to an IP": "没有 A 记录，域名解析不到 IP",
  "No MX record — domain can't receive email": "没有 MX 记录，收不了邮件", "SPF configured": "已配置 SPF", "No SPF record — email authentication missing": "没有 SPF 记录，发出的邮件容易被当成垃圾邮件",
  "DNSSEC is active": "DNSSEC 已生效", "DNSSEC not configured (optional)": "没有配置 DNSSEC（可选）",
};

function HealthDialog({ domain, onClose }: { domain: string; onClose: () => void }) {
  const t = useT();
  const { data, error } = usePost<Health>("/dns/health-check", { domain });
  const detail = (s: string) => t(DETAILS[s] || s.replace(/^(\d+) nameserver\(s\) found$/, "找到 $1 个域名服务器"), s);
  const mark = (s: string) => (s === "pass" ? <span className="text-rust-400">● {t("正常", "Pass")}</span> : s === "fail" ? <span className="text-danger-500">● {t("不通过", "Fail")}</span> : s === "warn" ? <span className="text-warn-500">● {t("注意", "Warning")}</span> : <span className="text-dark-300">● {t("提示", "Info")}</span>);
  return (
    <BtDialog title={t(`健康检查：${domain}`, `Health check: ${domain}`)} width={680} onClose={onClose}>
      {error && <BtNotice kind="error">{t("检查失败：", "Check failed: ")}{error}</BtNotice>}
      {!error && !data && <div className="bt-empty">{t("检查中…", "Checking…")}</div>}
      {data && (
        <>
          <table className="bt-table">
            <thead><tr><th>{t("项目", "Check")}</th><th>{t("结果", "Result")}</th><th>{t("说明", "Detail")}</th></tr></thead>
            <tbody>{(data.checks || []).map((c) => <tr key={c.check}><td>{CHECKS[c.check] ? t(...CHECKS[c.check]) : c.check}</td><td>{mark(c.status)}</td><td style={{ whiteSpace: "pre-line", wordBreak: "break-word" }}>{detail(c.detail)}</td></tr>)}</tbody>
          </table>
          <p className={`mt-3 ${data.fail ? "text-danger-500" : "text-rust-400"}`}>{t(`${data.total} 项里 ${data.pass} 项正常`, `${data.pass} of ${data.total} passed`)}{data.fail > 0 && t(`，${data.fail} 项不通过`, `, ${data.fail} failed`)}</p>
        </>
      )}
    </BtDialog>
  );
}

/* ── 导入和模板：都是先列出要建的记录，再逐条添加 ─────────── */

function RecPreview({ recs, domain }: { recs: NewRec[]; domain: string }) {
  const t = useT();
  return (
    <div className="bt-table-wrap" style={{ maxHeight: 220, overflowY: "auto" }}>
      <table className="bt-table">
        <thead><tr><th>{t("主机记录", "Host")}</th><th>{t("类型", "Type")}</th><th>{t("记录值", "Value")}</th><th>TTL</th></tr></thead>
        <tbody>{recs.map((r, i) => <tr key={i}><td className="font-mono">{shortName(r.name, domain)}</td><td>{r.type}</td><td className="font-mono" style={{ whiteSpace: "normal", wordBreak: "break-all" }}>{r.type === "MX" ? `${r.priority ?? 10} ` : ""}{r.content || "-"}</td><td>{ttlText(r.ttl, t)}</td></tr>)}</tbody>
      </table>
    </div>
  );
}

function BulkAdd({ zone, mode, busy, onSubmit, onClose }: { zone: Zone; mode: "import" | "template"; busy: boolean; onSubmit: (recs: NewRec[]) => void; onClose: () => void }) {
  const t = useT();
  const { activeServer } = useServer();
  const [text, setText] = useState("");
  const [kind, setKind] = useState("website");
  const [ip, setIp] = useState(activeServer?.ip_address || "");
  const d = zone.domain;
  const parsed = useMemo(() => parseZone(text, d), [text, d]);
  const web: NewRec[] = [{ type: ip.includes(":") ? "AAAA" : "A", name: d, content: ip.trim(), ttl: 3600 }, { type: "CNAME", name: `www.${d}`, content: d, ttl: 3600 }];
  const mail: NewRec[] = [
    { type: "MX", name: d, content: `mail.${d}`, ttl: 3600, priority: 10 },
    { type: "TXT", name: d, content: "v=spf1 mx ~all", ttl: 3600 },
    { type: "TXT", name: `_dmarc.${d}`, content: `v=DMARC1; p=quarantine; rua=mailto:dmarc@${d}`, ttl: 3600 },
  ];
  const recs = mode === "import" ? parsed.recs : kind === "website" ? web : kind === "email" ? mail : [...web, ...mail];
  const needIp = mode === "template" && kind !== "email";
  return (
    <BtDialog title={mode === "import" ? t(`导入解析记录：${d}`, `Import records: ${d}`) : t(`解析模板：${d}`, `Record templates: ${d}`)} width={760} onClose={() => { if (!busy) onClose(); }}
      footer={<><BtBtn disabled={busy} onClick={onClose}>{t("取消", "Cancel")}</BtBtn><BtBtn kind="primary" disabled={busy || recs.length === 0 || (needIp && !ip.trim())} onClick={() => onSubmit(recs)}>{busy ? t("添加中…", "Adding…") : t(`添加 ${recs.length} 条记录`, `Add ${recs.length} record(s)`)}</BtBtn></>}>
      {mode === "import" ? (
        <BtRow label={t("区域文件", "Zone file")} hint={t("粘贴 BIND 格式的内容，一行一条。别的 DNS 服务商一般都能导出这种文件。", "Paste BIND zone file content, one record per line.")}>
          <textarea className="bt-input bt-code" rows={9} autoFocus value={text} onChange={(e) => setText(e.target.value)} placeholder={"@ 3600 IN A 203.0.113.10\nwww 3600 IN CNAME example.com.\n@ 3600 IN MX 10 mail.example.com."} />
        </BtRow>
      ) : (
        <>
          <BtRow label={t("模板", "Template")}>
            <select className="bt-select" value={kind} onChange={(e) => setKind(e.target.value)}>
              <option value="website">{t("网站（根域名 + www）", "Website (root + www)")}</option>
              <option value="email">{t("邮箱（MX + SPF + DMARC）", "Email (MX + SPF + DMARC)")}</option>
              <option value="full">{t("网站 + 邮箱", "Website + email")}</option>
            </select>
          </BtRow>
          {needIp && <BtRow label={t("服务器 IP", "Server IP")} required hint={t("填网站服务器的公网 IP；内网 IP 外面访问不到。", "The public address of your web server; a private one is not reachable from outside.")}><input className="bt-input font-mono" style={{ width: 260 }} value={ip} onChange={(e) => setIp(e.target.value)} placeholder="203.0.113.10" /></BtRow>}
        </>
      )}
      {recs.length > 0 && <RecPreview recs={recs} domain={d} />}
      <ul className="bt-tips mt-3">
        {mode === "import" && parsed.skipped > 0 && <li>{t(`有 ${parsed.skipped} 行不能导入，会跳过（SOA、跨多行的记录、不支持的类型，或不属于 ${d} 的主机名）。`, `${parsed.skipped} line(s) will be skipped: SOA, multi-line records, unsupported types, or names outside ${d}.`)}</li>}
        <li>{t("只会新增，不会修改或删除已有的记录；和已有记录冲突的那条会失败，其余照常添加。", "Records are only added; nothing existing is changed. Conflicting ones fail and the rest are still added.")}</li>
        {mode === "template" && kind !== "website" && <li>{t(`邮箱模板不包含 mail.${d} 的 A 记录，请另外添加，指向邮件服务器。`, `The email template does not create an A record for mail.${d}; add one pointing at your mail server.`)}</li>}
      </ul>
    </BtDialog>
  );
}

/* ── 解析记录 ─────────────────────────────────────── */

function RecordDialog({ zone, form, setForm, error, busy, onSave }: { zone: Zone; form: RecForm; setForm: (f: RecForm | null) => void; error: string; busy: boolean; onSave: () => void }) {
  const t = useT();
  const set = (patch: Partial<RecForm>) => setForm({ ...form, ...patch });
  const pdns = isPdns(zone);
  const HINT: Record<string, [string, string, string]> = {
    A: ["203.0.113.10", "指向一个 IPv4 地址", "An IPv4 address"], AAAA: ["2001:db8::1", "指向一个 IPv6 地址", "An IPv6 address"], CNAME: ["target.example.com", "指向另一个域名", "Another host name"],
    MX: ["mail.example.com", "收邮件的服务器域名，优先级单独填", "The mail server's host name"], TXT: ["v=spf1 mx ~all", "文本内容，常用于域名验证和 SPF", "Text, often for verification or SPF"], NS: ["ns1.example.com", "把这个主机名交给别的 DNS 服务器解析", "Delegates this name to another DNS server"],
    SRV: ["10 5 443 target.example.com", "优先级 权重 端口 目标，用空格隔开", "Priority weight port target"], CAA: ['0 issue "letsencrypt.org"', "限制哪些机构能签发证书", "Which CAs may issue certificates"],
  };
  const h = HINT[form.type];
  const badTtl = form.ttl === "custom" && !(Number(form.custom) >= 1);
  return (
    <BtDialog title={form.id ? t("编辑解析记录", "Edit record") : t("添加解析记录", "Add record")} width={600} onClose={() => setForm(null)}
      footer={<><BtBtn onClick={() => setForm(null)}>{t("取消", "Cancel")}</BtBtn><BtBtn kind="primary" disabled={busy || !form.name.trim() || !form.content.trim() || badTtl} onClick={onSave}>{busy ? t("保存中…", "Saving…") : t("确定", "OK")}</BtBtn></>}>
      {error && <div className="mb-4"><BtNotice kind="error">{error}</BtNotice></div>}
      <BtRow label={t("记录类型", "Type")} required hint={form.id ? t("类型不能改，要换类型就删除后重新添加。", "The type cannot be changed; delete and add instead.") : undefined}>
        <select className="bt-select" style={{ width: 160 }} value={form.type} disabled={!!form.id} onChange={(e) => set({ type: e.target.value })}>
          {(TYPES.includes(form.type) ? TYPES : [form.type]).map((x) => <option key={x} value={x}>{x}</option>)}
        </select>
      </BtRow>
      <BtRow label={t("主机记录", "Host")} required hint={t(`只填前缀，例如 www；@ 表示 ${zone.domain} 本身。完整域名：${fullName(form.name, zone.domain)}`, `Prefix only, e.g. www; @ is ${zone.domain} itself. Full name: ${fullName(form.name, zone.domain)}`)}>
        <input className="bt-input font-mono" autoFocus value={form.name} onChange={(e) => set({ name: e.target.value })} placeholder="@" />
      </BtRow>
      <BtRow label={t("记录值", "Value")} required hint={h && t(h[1], h[2])}>
        {form.type === "TXT" ? <textarea className="bt-input bt-code" rows={3} value={form.content} onChange={(e) => set({ content: e.target.value })} placeholder={h[0]} /> : <input className="bt-input font-mono" value={form.content} onChange={(e) => set({ content: e.target.value })} placeholder={h?.[0]} />}
      </BtRow>
      {form.type === "MX" && <BtRow label={t("优先级", "Priority")} hint={t("0–65535，数字越小越优先", "0–65535, lower is preferred")}><input className="bt-input" style={{ width: 120 }} type="number" min={0} max={65535} value={form.priority} onChange={(e) => set({ priority: e.target.value })} /></BtRow>}
      <BtRow label="TTL" hint={pdns ? t("解析结果的缓存时间。同一主机同一类型的几条记录共用一个 TTL，改一条会一起变。", "How long answers are cached. Records with the same host and type share one TTL.") : t("解析结果的缓存时间。开了代理的记录由 Cloudflare 自动决定。", "How long answers are cached. Cloudflare decides it for proxied records.")}>
        <span className="flex gap-2">
          <select className="bt-select" style={{ width: 160 }} value={form.ttl} onChange={(e) => set({ ttl: e.target.value })} aria-label="TTL">
            {!pdns && <option value="1">{t("自动", "Auto")}</option>}
            {TTL_OPTIONS.map((o) => <option key={o[0]} value={o[0]}>{t(o[1], o[2])}</option>)}
            <option value="custom">{t("自定义（秒）", "Custom (seconds)")}</option>
          </select>
          {form.ttl === "custom" && <input className="bt-input" style={{ width: 120 }} type="number" min={1} value={form.custom} onChange={(e) => set({ custom: e.target.value })} aria-label={t("TTL 秒数", "TTL in seconds")} />}
        </span>
      </BtRow>
      {!pdns && PROXY_TYPES.includes(form.type) && (
        <BtRow label={t("代理", "Proxy")} hint={t("开启后访问经过 Cloudflare 加速和防护，并隐藏源站 IP；只适合网站，SSH、邮件等要关掉。", "Traffic goes through Cloudflare and hides the origin; for websites only, not SSH or mail.")}>
          <label className="inline-flex items-center gap-2 pt-1.5 cursor-pointer"><input type="checkbox" checked={form.proxied} onChange={(e) => set({ proxied: e.target.checked })} style={{ accentColor: "#17863a" }} />{t("经过 Cloudflare 代理", "Proxied through Cloudflare")}</label>
        </BtRow>
      )}
    </BtDialog>
  );
}

function ZoneView({ zone, onBack, onCount }: { zone: Zone; onBack: () => void; onCount: (id: string, n: number) => void }) {
  const pdns = isPdns(zone);
  const base = `/dns/zones/${zone.id}/records`;
  const [tab, setTab] = useState("records");
  const [records, setRecords] = useState<Rec[] | null>(null);
  const [loadError, setLoadError] = useState("");
  const [search, setSearch] = useState("");
  const [type, setType] = useState("");
  const [form, setForm] = useState<RecForm | null>(null);
  const [bulk, setBulk] = useState<"import" | "template" | null>(null);
  const [probe, setProbe] = useState<Rec | "health" | null>(null);

  const seq = useRef(0);
  const load = useCallback(async () => {
    const mine = ++seq.current;
    try {
      const d = await api.get<{ records: Rec[] }>(base);
      if (mine !== seq.current) return;
      setRecords(d.records || []);
      setLoadError("");
      onCount(zone.id, (d.records || []).length);
    } catch (err) {
      if (mine !== seq.current) return;
      setRecords([]);
      setLoadError(tr(errText(err)));
    }
  }, [base, zone.id, onCount]);
  useEffect(() => {
    void load();
    return () => { seq.current++; };
  }, [load]);
  const { t, busy, error, setError, act, setAsk, notices, confirm } = useAct(load);

  const openForm = (r?: Rec) => {
    setError("");
    if (!r) { setForm({ id: null, type: "A", name: "", content: "", ttl: pdns ? "3600" : "1", custom: "", proxied: false, priority: "10" }); return; }
    const known = (!pdns && r.ttl === 1) || TTL_OPTIONS.some((o) => o[0] === r.ttl);
    setForm({ id: r.id, type: r.type, name: shortName(r.name, zone.domain), content: r.content, ttl: known ? String(r.ttl) : "custom", custom: known ? "" : String(r.ttl), proxied: !!r.proxied, priority: String(r.priority ?? 10) });
  };
  const save = async () => {
    if (!form) return;
    const f = form;
    const priority = parseInt(f.priority, 10);
    const body = bodyOf({ type: f.type, name: f.name, content: f.content, ttl: Math.floor(Number(f.ttl === "custom" ? f.custom : f.ttl)), proxied: f.proxied, priority: Number.isNaN(priority) ? 10 : Math.min(65535, Math.max(0, priority)) }, zone);
    const done = await act("save", async () => {
      await (f.id ? api.put(`${base}/${f.id}`, body) : api.post(base, body));
      return f.id ? t("解析记录已保存", "Record saved") : t("解析记录已添加，各地生效时间取决于 TTL", "Record added; it spreads as caches expire");
    });
    if (done) setForm(null);
  };
  /** 逐条执行，有失败的就报出成功几条、第一个错误是什么 */
  const each = async <X,>(list: X[], call: (x: X) => Promise<unknown>, name: (x: X) => string) => {
    let n = 0;
    const failed: string[] = [];
    for (const x of list) {
      try {
        await call(x);
        n++;
      } catch (err) {
        failed.push(`${name(x)}：${tr(errText(err))}`);
      }
    }
    if (failed.length) throw new Error(t(`${n} 条成功，${failed.length} 条失败 — ${failed.slice(0, 5).join("；")}`, `${n} done, ${failed.length} failed — ${failed.slice(0, 5).join("; ")}`));
    return n;
  };
  const askDelete = (list: Rec[]) => {
    const usable = list.filter((r) => !locked(r));
    // PowerDNS 删掉同名同类型里的一条时，后端把剩下几条的 TTL 写成 3600
    const ids = new Set(usable.map(recKey));
    const resetTtl = pdns && (records || []).some((r) => !ids.has(r.id) && r.ttl !== 3600 && usable.some((x) => x.name === r.name && x.type === r.type));
    if (usable.length === 0) { setError(t("选中的记录内容太长，面板删不了，请直接在 PowerDNS 上删除", "The selected records are too long to be deleted here; delete them in PowerDNS")); return; }
    setAsk({
      title: t("删除解析记录", "Delete records"), ok: t("删除", "Delete"), danger: true,
      text: (
        <>
          <p>{t(`确定从 ${provName(zone.provider)} 删除下面 ${usable.length} 条解析记录吗？立即生效，不能恢复，用到它们的网站、邮箱等会在缓存过期后访问不了。`, `Delete ${usable.length} record(s) from ${provName(zone.provider)}? This is immediate and cannot be undone; anything relying on them stops working as caches expire.`)}</p>
          {resetTtl && <p className="mt-2">{t("同一主机同一类型里留下的其他记录，TTL 会变成 1 小时。", "Remaining records with the same host and type will have their TTL set to 1 hour.")}</p>}
          {usable.length < list.length && <p className="mt-2">{t(`另有 ${list.length - usable.length} 条内容太长，面板删不了，会跳过。`, `${list.length - usable.length} more are too long to delete here and will be skipped.`)}</p>}
          <ul className="mt-2 font-mono text-dark-200 break-all" style={{ maxHeight: 180, overflow: "auto" }}>{usable.map((r) => <li key={r.id}>{r.type}　{r.name}　{r.content}</li>)}</ul>
        </>
      ),
      run: async () => { const n = await each(usable, (r) => api.delete(`${base}/${r.id}`), (r) => `${r.type} ${r.name}`); return t(`已删除 ${n} 条解析记录`, `Deleted ${n} record(s)`); },
    });
  };
  const toggleProxy = (r: Rec) => setAsk({
    title: r.proxied ? t("关闭代理", "Turn proxy off") : t("开启代理", "Turn proxy on"), ok: r.proxied ? t("关闭", "Turn off") : t("开启", "Turn on"),
    text: r.proxied
      ? t(`确定关闭 ${r.name} 的 Cloudflare 代理吗？访问会直接到源站，源站 IP 会公开，也不再有加速和防护。以后可以重新开启。`, `Stop proxying ${r.name}? Visitors reach your origin directly, its IP becomes public and Cloudflare no longer protects it. You can turn it back on.`)
      : t(`确定让 ${r.name} 经过 Cloudflare 代理吗？只有网站访问能通过，用这个域名连 SSH、邮件、数据库会连不上。以后可以关闭。`, `Proxy ${r.name} through Cloudflare? Only web traffic passes; SSH, mail or database connections to this name stop working. You can turn it off again.`),
    run: async () => {
      await api.put(`${base}/${r.id}`, bodyOf({ type: r.type, name: r.name, content: r.content, ttl: r.ttl, proxied: !r.proxied }, zone));
      return r.proxied ? t(`${r.name} 已关闭代理`, `${r.name} is no longer proxied`) : t(`${r.name} 已开启代理`, `${r.name} is now proxied`);
    },
  });
  const exportFile = () => {
    const url = URL.createObjectURL(new Blob([zoneFile(zone, records || [])], { type: "text/plain" }));
    const a = document.createElement("a");
    a.href = url;
    a.download = `${zone.domain}.zone`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const q = search.trim().toLowerCase();
  const rows = useMemo(() => (records || []).filter((r) => (!type || r.type === type) && (!q || r.name.toLowerCase().includes(q) || r.content.toLowerCase().includes(q))), [records, type, q]);
  const types = [...new Set([...TYPES, ...(records || []).map((r) => r.type)])];
  const long = t("内容太长，面板改不了也删不了，请直接在 PowerDNS 上操作", "Too long to change here; use PowerDNS directly");
  const columns: BtColumn<Rec>[] = [
    { key: "name", title: t("主机记录", "Host"), sort: (r) => shortName(r.name, zone.domain), render: (r) => <span className="font-mono font-medium text-dark-50 inline-block max-w-[260px] truncate align-middle" title={r.name}>{shortName(r.name, zone.domain)}</span> },
    { key: "type", title: t("记录类型", "Type"), sort: (r) => r.type, render: (r) => <span className="bt-tag">{r.type}</span> },
    { key: "content", title: t("记录值", "Value"), sort: (r) => r.content, render: (r) => <span className="font-mono inline-block max-w-[380px] truncate align-middle" title={r.content}>{r.content}</span> },
    { key: "priority", title: t("优先级", "Priority"), render: (r) => r.priority ?? "-" },
    { key: "ttl", title: "TTL", sort: (r) => r.ttl, render: (r) => ttlText(r.ttl, t) },
    ...(pdns ? [] : [{
      key: "proxy", title: t("代理", "Proxy"),
      render: (r: Rec) => (PROXY_TYPES.includes(r.type) && r.proxied !== undefined && r.proxiable !== false
        ? <BtState on={r.proxied} onText={t("已代理", "Proxied")} offText={t("仅解析", "DNS only")} title={t("点击切换", "Click to switch")} onClick={() => { if (!busy) toggleProxy(r); }} />
        : <span className="text-dark-300">-</span>),
    }]),
    {
      key: "ops", title: t("操作", "Actions"), align: "right" as const,
      render: (r) => <BtActions actions={[
        { label: t("检测生效", "Check"), disabled: !TYPES.includes(r.type) || r.name.includes("*"), title: r.name.includes("*") ? t("泛解析不能直接检测，请添加后用具体的主机名访问", "Wildcards cannot be checked directly") : t("看各家公共 DNS 查到的结果", "Ask public resolvers"), onClick: () => setProbe(r) },
        { label: t("编辑", "Edit"), disabled: locked(r), title: locked(r) ? long : undefined, onClick: () => openForm(r) },
        { label: t("删除", "Delete"), danger: true, disabled: locked(r), title: locked(r) ? long : undefined, onClick: () => askDelete([r]) },
      ]} />,
    },
  ];

  return (
    <>
      <BtTabs
        tabs={[
          { key: "records", label: t("解析记录", "Records"), count: loadError ? undefined : records?.length },
          ...(pdns ? [{ key: "transfers", label: t("区域传送", "Transfers") }] : [{ key: "cf", label: t("Cloudflare 设置", "Cloudflare") }, { key: "stats", label: t("查询统计", "Analytics") }]),
          { key: "dnssec", label: "DNSSEC" },
          { key: "changes", label: t("变更记录", "Changes") },
        ]}
        active={tab}
        onChange={setTab}
        right={<><button type="button" className="bt-link" onClick={onBack}>{t("返回域名列表", "Back to zones")}</button><Link className="bt-link" to="/dns?view=orig">{t("原版页面", "Original page")}</Link></>}
      />
      <BtCard>
        <div className="flex flex-wrap items-center gap-2 mb-4"><span className="text-base font-semibold text-dark-50 break-all">{zone.domain}</span><span className="bt-tag">{provName(zone.provider)}</span></div>
        {tab === "records" && (
          <>
            {!form && notices}
            {loadError && <div className="mb-3"><BtNotice kind="error">{t("解析记录加载失败：", "Could not load records: ")}{loadError}</BtNotice></div>}
            <BtToolbar>
              <BtBtn kind="primary" onClick={() => openForm()}>{t("添加记录", "Add record")}</BtBtn>
              <BtBtn onClick={() => setBulk("template")}>{t("解析模板", "Templates")}</BtBtn>
              <BtBtn onClick={() => setBulk("import")}>{t("导入", "Import")}</BtBtn>
              <BtBtn disabled={!records?.length} onClick={exportFile}>{t("导出", "Export")}</BtBtn>
              <BtBtn onClick={() => setProbe("health")}>{t("健康检查", "Health check")}</BtBtn>
              <span className="flex-1" />
              <select className="bt-select" value={type} onChange={(e) => setType(e.target.value)} aria-label={t("记录类型", "Type")}>
                <option value="">{t("全部类型", "All types")}</option>
                {types.map((x) => <option key={x} value={x}>{x}</option>)}
              </select>
              <BtSearch value={search} onChange={setSearch} placeholder={t("请输入主机记录或记录值", "Search records")} />
              <BtBtn onClick={() => { setRecords(null); void load(); }}>{t("刷新", "Refresh")}</BtBtn>
            </BtToolbar>
            <BtTable rows={rows} columns={columns} rowKey={recKey} loading={records === null}
              empty={loadError ? t("加载失败，请点「刷新」重试", "Loading failed; press Refresh to retry") : records?.length ? t("没有符合条件的记录", "No matching records") : t("还没有解析记录", "No records yet")}
              batch={[{ key: "delete", label: t("删除记录", "Delete"), run: askDelete }]} />
            <ul className="bt-tips mt-3">
              {!pdns && (records?.length || 0) >= CF_PAGE && <li className="text-danger-500">{t(`面板最多只读取 ${CF_PAGE} 条 Cloudflare 记录，这个域名可能还有没列出来的；导出的文件也只有这些。`, `Only the first ${CF_PAGE} Cloudflare records are read; this zone may have more, and exports contain only these.`)}</li>}
              <li>{t(`改动直接写到 ${provName(zone.provider)}，立即生效；各地看到新结果要等旧缓存过期（取决于 TTL）。`, `Changes go straight to ${provName(zone.provider)}; visitors see them once old caches expire (see TTL).`)}</li>
              {pdns && <li>{t("新建的域名没有 NS 记录，要自己添加，并在域名注册商那里把 DNS 服务器指向这台 PowerDNS。", "New zones have no NS records: add them, and point the domain at this PowerDNS server at your registrar.")}</li>}
            </ul>
          </>
        )}
        {tab === "cf" && <CloudflareTab zone={zone} />}
        {tab === "stats" && <StatsTab zone={zone} />}
        {tab === "transfers" && <TransferTab zone={zone} />}
        {tab === "dnssec" && <DnssecTab zone={zone} />}
        {tab === "changes" && <ChangeTab zone={zone} />}
      </BtCard>

      {form && <RecordDialog zone={zone} form={form} setForm={setForm} error={error} busy={busy === "save"} onSave={() => { void save(); }} />}
      {bulk && <BulkAdd zone={zone} mode={bulk} busy={busy === "bulk"} onClose={() => setBulk(null)} onSubmit={async (recs) => {
        await act("bulk", async () => { const n = await each(recs, (r) => api.post(base, bodyOf(r, zone)), (r) => `${r.type} ${shortName(r.name, zone.domain)}`); return t(`已添加 ${n} 条解析记录`, `Added ${n} record(s)`); });
        setBulk(null);
      }} />}
      {probe === "health" && <HealthDialog domain={zone.domain} onClose={() => setProbe(null)} />}
      {probe && probe !== "health" && <PropDialog rec={probe} onClose={() => setProbe(null)} />}
      {confirm}
    </>
  );
}

/* ── 域名列表 ─────────────────────────────────────── */

interface ZoneForm { provider: string; domain: string; zoneId: string; auth: "token" | "key"; email: string; token: string }

function Zones() {
  const [params, setParams] = useSearchParams();
  const [zones, setZones] = useState<Zone[] | null>(null);
  const [loadError, setLoadError] = useState("");
  const [counts, setCounts] = useState<Record<string, number>>({});
  const [search, setSearch] = useState("");
  const [form, setForm] = useState<ZoneForm | null>(null);
  const seq = useRef(0);
  const load = useCallback(async () => {
    const mine = ++seq.current;
    try {
      const d = await api.get<Zone[]>("/dns/zones");
      if (mine !== seq.current) return;
      setZones(d);
      setLoadError("");
    } catch (err) {
      if (mine !== seq.current) return;
      setZones([]);
      setLoadError(errText(err));
    }
  }, []);
  useEffect(() => {
    void load();
    return () => { seq.current++; };
  }, [load]);
  const onCount = useCallback((id: string, n: number) => setCounts((old) => (old[id] === n ? old : { ...old, [id]: n })), []);
  const { t, busy, error, setError, act, setAsk, notices, confirm } = useAct(load);

  const asked = params.get("zone");
  const zone = asked ? zones?.find((z) => z.id === asked) : undefined;
  if (zone) return <ZoneView key={zone.id} zone={zone} onBack={() => setParams({})} onCount={onCount} />;

  const enter = (z: Zone) => setParams({ zone: z.id });
  const cf = form?.provider === "cloudflare";
  const setF = (patch: Partial<ZoneForm>) => form && setForm({ ...form, ...patch });
  const incomplete = !form || !form.domain.trim() || (cf && (!form.zoneId.trim() || !form.token.trim() || (form.auth === "key" && !form.email.trim())));
  const create = async () => {
    if (!form) return;
    const f = form;
    let made: Zone | null = null;
    const done = await act("save", async () => {
      const body: Record<string, string> = { domain: f.domain.trim(), provider: f.provider };
      if (f.provider === "cloudflare") {
        body.cf_zone_id = f.zoneId.trim();
        body.cf_api_token = f.token.trim();
        if (f.auth === "key") body.cf_api_email = f.email.trim();
      }
      made = await api.post<Zone>("/dns/zones", body);
      return t(`域名 ${f.domain.trim()} 已添加`, `${f.domain.trim()} added`);
    });
    if (!done) return;
    setForm(null);
    if (made) enter(made);
  };
  const columns: BtColumn<Zone>[] = [
    { key: "domain", title: t("域名", "Domain"), sort: (z) => z.domain, render: (z) => <button type="button" className="bt-link font-medium" onClick={() => enter(z)}>{z.domain}</button> },
    { key: "provider", title: t("DNS 服务商", "Provider"), sort: (z) => z.provider, render: (z) => provName(z.provider) },
    { key: "count", title: t("解析记录", "Records"), render: (z) => <button type="button" className="bt-link" onClick={() => enter(z)}>{counts[z.id] !== undefined ? t(`${counts[z.id]} 条`, `${counts[z.id]}`) : t("查看", "View")}</button> },
    { key: "zid", title: "Zone ID", render: (z) => <span className="font-mono">{z.cf_zone_id || "-"}</span> },
    { key: "time", title: t("添加时间", "Added"), sort: (z) => z.created_at, render: (z) => localTime(z.created_at) },
    {
      key: "ops", title: t("操作", "Actions"), align: "right",
      render: (z) => <BtActions actions={[
        { label: t("解析", "Records"), onClick: () => enter(z) },
        { label: t("删除", "Delete"), danger: true, onClick: () => setAsk({
          title: t("删除域名", "Delete zone"), ok: t("删除", "Delete"), danger: true,
          text: isPdns(z)
            ? t(`确定删除域名「${z.domain}」吗？PowerDNS 上的这个域名和它的全部解析记录会一起删除，不能恢复，由它解析的网站和邮箱会停止工作。需要的话先进去「导出」一份。`, `Delete ${z.domain}? The zone and all of its records are removed from PowerDNS too and cannot be recovered; sites and mail relying on it stop working. Export it first if needed.`)
            : t(`确定从面板删除域名「${z.domain}」吗？Cloudflare 上的域名和解析记录都不会动，只是面板不再管理它；保存的密钥会一起删掉，以后要用得重新添加。`, `Remove ${z.domain} from the panel? The zone and records at Cloudflare are untouched; the stored credential is deleted, so you would have to add it again.`),
          run: async () => { await api.delete(`/dns/zones/${z.id}`); return t(`域名 ${z.domain} 已删除`, `${z.domain} deleted`); },
        }) },
      ]} />,
    },
  ];
  const q = search.trim().toLowerCase();
  const rows = (zones || []).filter((z) => !q || z.domain.toLowerCase().includes(q));

  return (
    <>
      <BtTabs tabs={[{ key: "zones", label: t("域名列表", "Zones"), count: loadError ? undefined : zones?.length }]} active="zones" onChange={() => {}}
        right={<><Link className="bt-link" to="/cdn">CDN</Link><Link className="bt-link" to="/dns?view=orig">{t("原版页面", "Original page")}</Link></>} />
      <BtCard>
        {!form && notices}
        {loadError && <div className="mb-3"><BtNotice kind="error">{t("域名加载失败：", "Could not load zones: ")}{loadError}</BtNotice></div>}
        <BtToolbar>
          <BtBtn kind="primary" onClick={() => { setError(""); setForm({ provider: "cloudflare", domain: "", zoneId: "", auth: "token", email: "", token: "" }); }}>{t("添加域名", "Add zone")}</BtBtn>
          <span className="flex-1" />
          <BtSearch value={search} onChange={setSearch} placeholder={t("请输入域名", "Search zones")} />
          <BtBtn onClick={() => { setZones(null); void load(); }}>{t("刷新", "Refresh")}</BtBtn>
        </BtToolbar>
        <BtTable rows={rows} columns={columns} rowKey={zoneKey} loading={zones === null}
          empty={loadError ? t("加载失败，请点「刷新」重试", "Loading failed; press Refresh to retry") : q ? t("没有符合条件的域名", "No matching zones") : t("还没有域名，先点「添加域名」", "No zones yet; add one to get started")} />
        <ul className="bt-tips mt-3">
          <li>{t("支持 Cloudflare 和自建的 PowerDNS，其他服务商的域名请到它们自己的后台解析。", "Cloudflare and self-hosted PowerDNS are supported.")}</li>
          <li>{t("这里只列出你自己添加的域名，其他管理员添加的看不到。", "Only zones you added yourself are listed; other administrators' zones are not shown.")}</li>
        </ul>
      </BtCard>

      {form && (
        <BtDialog title={t("添加域名", "Add zone")} width={600} onClose={() => setForm(null)}
          footer={<><BtBtn onClick={() => setForm(null)}>{t("取消", "Cancel")}</BtBtn><BtBtn kind="primary" disabled={incomplete || busy === "save"} onClick={() => { void create(); }}>{busy === "save" ? t("验证中…", "Verifying…") : t("确定", "OK")}</BtBtn></>}>
          {error && <div className="mb-4"><BtNotice kind="error">{error}</BtNotice></div>}
          <BtRow label={t("DNS 服务商", "Provider")} required>
            <select className="bt-select" value={form.provider} onChange={(e) => setF({ provider: e.target.value })}>
              <option value="cloudflare">Cloudflare</option>
              <option value="powerdns">{t("PowerDNS（自建）", "PowerDNS (self-hosted)")}</option>
            </select>
          </BtRow>
          <BtRow label={t("域名", "Domain")} required hint={t("填根域名，不带 www。", "The root domain, without www.")}><input className="bt-input" autoFocus value={form.domain} onChange={(e) => setF({ domain: e.target.value })} placeholder="example.com" /></BtRow>
          {cf ? (
            <>
              <BtRow label="Zone ID" required hint={t("在 Cloudflare 后台这个域名的「概述」页右下角，32 位字符。", "On the zone's Overview page at Cloudflare, 32 characters.")}><input className="bt-input font-mono" value={form.zoneId} onChange={(e) => setF({ zoneId: e.target.value })} /></BtRow>
              <BtRow label={t("验证方式", "Credential")}>
                <select className="bt-select" value={form.auth} onChange={(e) => setF({ auth: e.target.value as ZoneForm["auth"], token: "" })}>
                  <option value="token">{t("API Token（推荐）", "API Token (recommended)")}</option>
                  <option value="key">Global API Key</option>
                </select>
              </BtRow>
              {form.auth === "key" && <BtRow label={t("账号邮箱", "Account email")} required><input className="bt-input" type="email" value={form.email} onChange={(e) => setF({ email: e.target.value })} placeholder="you@example.com" /></BtRow>}
              <BtRow label={form.auth === "token" ? "API Token" : "Global API Key"} required hint={form.auth === "token"
                ? t("Cloudflare 后台 → 我的个人资料 → API 令牌 → 创建令牌，选「编辑区域 DNS」模板。要在面板里改 Cloudflare 设置和清缓存，还要加「区域设置」和「清除缓存」权限。加密保存，之后不再显示。", "Cloudflare → My Profile → API Tokens → Create Token → \"Edit zone DNS\". Changing settings or purging the cache also needs the Zone Settings and Cache Purge permissions. Stored encrypted and never shown again.")
                : t("Cloudflare 后台 → 我的个人资料 → API 令牌 → Global API Key → 查看。它能操作整个账号，建议改用 API Token。加密保存，之后不再显示。", "Cloudflare → My Profile → API Tokens → Global API Key → View. It controls the whole account, so a token is safer. Stored encrypted and never shown again.")}>
                <input className="bt-input" type="password" autoComplete="new-password" value={form.token} onChange={(e) => setF({ token: e.target.value })} />
              </BtRow>
            </>
          ) : (
            <BtNotice kind="info">{t("会在 PowerDNS 上新建这个域名；已经存在的话直接接管过来。要先装好 PowerDNS，并在", "The zone is created in PowerDNS, or adopted if it already exists. Install PowerDNS and set its API URL and key in ")}<Link className="bt-link" to="/settings?tab=services">{t("面板设置", "Settings")}</Link>{t("里填好它的 API 地址和密钥。", " first.")}</BtNotice>
          )}
        </BtDialog>
      )}
      {confirm}
    </>
  );
}

export default function BtDns() {
  const { user } = useAuth();
  if (!user) return null;
  if (user.role !== "admin") return <Navigate to="/" replace />;
  return <BtPage><Zones /></BtPage>;
}
