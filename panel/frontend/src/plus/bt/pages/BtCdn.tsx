// 宝塔式的「CDN」页：加速域名表格、添加/编辑弹窗、清缓存、测试密钥、统计详情。
// 数据和操作走原版的 /api/cdn（BunnyCDN、Cloudflare）。只有管理员能用。
import { useCallback, useEffect, useRef, useState } from "react";
import { Link, Navigate } from "react-router-dom";
import { api } from "../../../api";
import { useAuth } from "../../../context/AuthContext";
import { t as tr } from "../../i18n";
import {
  BtActions, BtBtn, BtCard, BtConfirm, BtDialog, BtNotice, BtPage, BtRow, BtSearch, BtState, BtTable, BtTabs, BtToolbar,
  errText, localTime, useT, type BtColumn,
} from "../kit";

interface Zone { id: string; domain: string; provider: string; pull_zone_id: string | null; origin_url: string | null; cdn_hostname: string | null; enabled: boolean; cache_ttl: number; created_at: string; updated_at: string }
interface Stats { total_bandwidth: number | null; total_requests: number | null; cache_hit_rate?: number | null; cached_bandwidth?: number | null; threats?: number | null; page_views?: number | null }
interface PullZone { id?: number | string | null; name?: string | null; origin_url?: string | null; hostnames?: (string | { Value?: string })[] | null; bandwidth_used?: number | null; enabled?: boolean | null; status?: string | null; plan?: string | null }
interface AddForm { provider: string; domain: string; key: string; zoneId: string; origin: string; hostname: string }
interface Ask { title: string; text: string; ok: string; danger: boolean; run: () => Promise<string> }

const rowKey = (z: Zone) => z.id;
const provName = (p: string) => (p === "bunnycdn" ? "BunnyCDN" : p === "cloudflare" ? "Cloudflare" : p);
const TTLS: [number, string, string][] = [[0, "不缓存", "No cache"], [3600, "1 小时", "1 hour"], [43200, "12 小时", "12 hours"], [86400, "1 天", "1 day"], [604800, "7 天", "7 days"], [2592000, "30 天", "30 days"], [31536000, "1 年", "1 year"]];
const lines = (s: string) => s.split(/\s+/).filter(Boolean);

function bytes(n: number): string {
  if (!(n > 0)) return "0 B";
  const i = Math.min(4, Math.floor(Math.log(n) / Math.log(1024)));
  return `${(n / 1024 ** i).toFixed(1)} ${["B", "KB", "MB", "GB", "TB"][i]}`;
}

/** 详情弹窗的内容：近 30 天统计、账号下的加速区、基本信息 */
function Detail({ zone }: { zone: Zone }) {
  const t = useT();
  const [stats, setStats] = useState<Stats | null>(null);
  const [statsError, setStatsError] = useState("");
  const [pulls, setPulls] = useState<PullZone[] | null>(null);
  const [pullsError, setPullsError] = useState("");
  const { id, pull_zone_id: zoneId } = zone;
  useEffect(() => {
    let gone = false;
    if (zoneId) api.get<Stats>(`/cdn/zones/${id}/stats`).then((d) => { if (!gone) setStats(d); }).catch((e) => { if (!gone) setStatsError(errText(e)); });
    api.get<{ pull_zones: PullZone[] }>(`/cdn/zones/${id}/pull-zones`).then((d) => { if (!gone) setPulls(d.pull_zones || []); }).catch((e) => { if (!gone) setPullsError(errText(e)); });
    return () => { gone = true; };
  }, [id, zoneId]);

  const num = (n?: number | null) => (n || 0).toLocaleString();
  // BunnyCDN 给的命中率是百分数；小于等于 1 的按小数处理
  const hit = stats?.cache_hit_rate;
  const empty = stats && !stats.total_bandwidth && !stats.total_requests;
  return (
    <>
      <div className="bt-section">
        <div className="bt-section-title mb-3">{t("最近 30 天", "Last 30 days")}</div>
        {!zoneId ? <p className="text-dark-300">{t("没有填写区域 ID，看不了统计，也不能清缓存。", "No zone ID configured, so there are no statistics and the cache cannot be purged.")}</p>
          : statsError ? <BtNotice kind="error">{t("统计读取失败：", "Could not load statistics: ")}{tr(statsError)}</BtNotice>
          : !stats ? <p className="text-dark-300">{t("加载中…", "Loading…")}</p> : (
            <>
              <dl className="bt-kv">
                <div><dt>{t("流量", "Bandwidth")}</dt><dd>{bytes(stats.total_bandwidth || 0)}</dd></div>
                <div><dt>{t("请求数", "Requests")}</dt><dd>{num(stats.total_requests)}</dd></div>
                {hit != null && <div><dt>{t("缓存命中率", "Cache hit rate")}</dt><dd>{(hit > 1 ? hit : hit * 100).toFixed(1)}%</dd></div>}
                {stats.cached_bandwidth != null && <div><dt>{t("缓存流量", "Cached")}</dt><dd>{bytes(stats.cached_bandwidth)}</dd></div>}
                {stats.page_views != null && <div><dt>{t("页面浏览", "Page views")}</dt><dd>{num(stats.page_views)}</dd></div>}
                {!!stats.threats && <div><dt>{t("拦截威胁", "Threats blocked")}</dt><dd className="text-danger-500">{num(stats.threats)}</dd></div>}
              </dl>
              {empty && zone.provider === "cloudflare" && <p className="mt-2 text-xs text-dark-300">{t("全部是 0 时，也可能是令牌没有读取统计的权限，不一定是没有流量。", "All zeros may also mean the token cannot read analytics.")}</p>}
            </>
          )}
      </div>
      <div className="bt-section mt-4">
        <div className="bt-section-title mb-3">{zone.provider === "bunnycdn" ? t("账号下的加速区", "Pull zones on this account") : t("账号下的域名", "Zones on this account")}</div>
        {pullsError ? <BtNotice kind="error">{t("读取失败：", "Could not load: ")}{tr(pullsError)}</BtNotice>
          : !pulls ? <p className="text-dark-300">{t("加载中…", "Loading…")}</p>
          : pulls.length === 0 ? <p className="text-dark-300">{t("没有读到，请确认密钥有列出的权限。", "None found; check that the key may list them.")}</p> : (
            <div className="bt-table-wrap" style={{ maxHeight: 240, overflowY: "auto" }}>
              <table className="bt-table">
                <thead><tr><th>ID</th><th>{t("名称", "Name")}</th><th>{t("源站 / 域名", "Origin / hostnames")}</th><th>{t("本月流量", "This month")}</th><th>{t("状态", "Status")}</th></tr></thead>
                <tbody>
                  {pulls.map((p, i) => (
                    <tr key={p.id ?? i}>
                      <td className="font-mono">{p.id ?? "-"}{zoneId && String(p.id) === zoneId && <span className="bt-tag ml-2">{t("当前", "This one")}</span>}</td>
                      <td>{p.name || "-"}</td>
                      <td>{p.origin_url || (p.hostnames || []).map((h) => (typeof h === "string" ? h : h.Value)).filter(Boolean).join(", ") || "-"}</td>
                      <td>{p.bandwidth_used != null ? bytes(p.bandwidth_used) : "-"}</td>
                      <td>{p.status || (p.enabled == null ? "-" : p.enabled ? t("启用", "Enabled") : t("停用", "Disabled"))}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
      </div>
      <div className="bt-section mt-4">
        <div className="bt-section-title mb-3">{t("基本信息", "Details")}</div>
        <BtRow label={t("服务商", "Provider")}><span className="pt-1.5">{provName(zone.provider)}</span></BtRow>
        <BtRow label={t("区域 ID", "Zone ID")}><span className="pt-1.5 font-mono break-all">{zoneId || "-"}</span></BtRow>
        <BtRow label={t("源站地址", "Origin")}><span className="pt-1.5 font-mono break-all">{zone.origin_url || "-"}</span></BtRow>
        <BtRow label={t("加速域名", "CDN hostname")}><span className="pt-1.5 font-mono break-all">{zone.cdn_hostname || "-"}</span></BtRow>
        <BtRow label={t("添加 / 更新", "Added / updated")}><span className="pt-1.5">{localTime(zone.created_at)}　/　{localTime(zone.updated_at)}</span></BtRow>
      </div>
    </>
  );
}

export default function BtCdn() {
  const t = useT();
  const { user } = useAuth();
  const isAdmin = user?.role === "admin";
  const [zones, setZones] = useState<Zone[] | null>(null);
  const [loadError, setLoadError] = useState("");
  const [search, setSearch] = useState("");
  const [error, setError] = useState("");
  const [ok, setOk] = useState("");
  const [busy, setBusy] = useState("");
  const [add, setAdd] = useState<AddForm | null>(null);
  const [edit, setEdit] = useState<Zone | null>(null);
  const [purge, setPurge] = useState<{ zone: Zone; urls: string } | null>(null);
  const [detail, setDetail] = useState<Zone | null>(null);
  const [ask, setAsk] = useState<Ask | null>(null);

  const seq = useRef(0);
  const load = useCallback(async () => {
    const mine = ++seq.current;
    try {
      const d = await api.get<Zone[]>("/cdn/zones");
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
    if (!isAdmin) return;
    void load();
    return () => { seq.current++; };
  }, [isAdmin, load]);

  if (!user) return null;
  if (!isAdmin) return <Navigate to="/" replace />;

  const act = async (key: string, fn: () => Promise<string>) => {
    setBusy(key);
    setError("");
    setOk("");
    try {
      setOk(await fn());
      return true;
    } catch (err) {
      setError(tr(errText(err)));
      return false;
    } finally {
      setBusy("");
    }
  };
  const test = (z: Zone) => act(`test:${z.id}`, async () => {
    const r = await api.post<{ ok: boolean; message: string }>(`/cdn/zones/${z.id}/test`);
    if (!r.ok) throw new Error(`${z.domain}: ${tr(r.message)}`);
    return t(`${z.domain} 的 API 密钥有效`, `${z.domain}: the API key works`);
  });
  const create = async () => {
    if (!add) return;
    const f = add;
    const done = await act("save", async () => {
      await api.post<Zone>("/cdn/zones", {
        domain: f.domain.trim(), provider: f.provider, api_key: f.key.trim(), pull_zone_id: f.zoneId.trim() || undefined,
        origin_url: f.origin.trim() || undefined, cdn_hostname: (f.provider === "bunnycdn" && f.hostname.trim()) || undefined,
      });
      await load();
      return t(`${f.domain.trim()} 已添加，可以点「测试」确认密钥有效`, `${f.domain.trim()} added; press Test to check the key`);
    });
    if (done) setAdd(null);
  };
  const put = (z: Zone, body: Record<string, unknown>, done: string) => act("save", async () => {
    await api.put(`/cdn/zones/${z.id}`, body);
    await load();
    return done;
  });
  const ttlText = (n: number) => { const o = TTLS.find((x) => x[0] === n); return o ? t(o[1], o[2]) : t(`${n} 秒`, `${n} s`); };

  const columns: BtColumn<Zone>[] = [
    { key: "domain", title: t("域名", "Domain"), sort: (z) => z.domain, render: (z) => <button type="button" className="bt-link font-medium" onClick={() => setDetail(z)}>{z.domain}</button> },
    { key: "provider", title: t("服务商", "Provider"), sort: (z) => z.provider, render: (z) => provName(z.provider) },
    {
      key: "enabled", title: t("状态", "Status"), sort: (z) => (z.enabled ? 0 : 1),
      render: (z) => <BtState on={z.enabled} onText={t("启用", "Enabled")} offText={t("停用", "Disabled")} title={t("点击切换面板里的标记", "Click to change the mark in the panel")} onClick={() => {
        if (busy) return;
        const flip = (on: boolean) => () => put(z, { enabled: on }, on ? t(`${z.domain} 已标为启用`, `${z.domain} marked enabled`) : t(`${z.domain} 已标为停用`, `${z.domain} marked disabled`));
        if (!z.enabled) void flip(true)();
        else setAsk({
          title: t("停用 CDN", "Disable CDN"), ok: t("停用", "Disable"), danger: false,
          text: t(`确定把 ${z.domain} 标为停用吗？这只改面板里的标记，${provName(z.provider)} 那边不会停，域名解析也不会变。以后可以随时改回启用。`, `Mark ${z.domain} as disabled? Only the mark in the panel changes: ${provName(z.provider)} keeps serving and DNS is untouched. You can turn it back on any time.`),
          run: async () => { await api.put(`/cdn/zones/${z.id}`, { enabled: false }); await load(); return t(`${z.domain} 已标为停用`, `${z.domain} marked disabled`); },
        });
      }} />,
    },
    { key: "zone", title: t("区域 ID", "Zone ID"), render: (z) => (z.pull_zone_id ? <span className="font-mono inline-block max-w-[180px] truncate align-middle" title={z.pull_zone_id}>{z.pull_zone_id}</span> : <span className="text-dark-300">{t("未填写", "Not set")}</span>) },
    { key: "origin", title: t("源站地址", "Origin"), render: (z) => <span className="font-mono inline-block max-w-[240px] truncate align-middle" title={z.origin_url || undefined}>{z.origin_url || "-"}</span> },
    { key: "ttl", title: t("缓存时间", "Cache TTL"), sort: (z) => z.cache_ttl, render: (z) => ttlText(z.cache_ttl) },
    { key: "time", title: t("添加时间", "Added"), sort: (z) => z.created_at, render: (z) => localTime(z.created_at) },
    {
      key: "ops", title: t("操作", "Actions"), align: "right",
      render: (z) => <BtActions actions={[
        { label: t("统计", "Stats"), onClick: () => setDetail(z) },
        { label: t("清缓存", "Purge"), disabled: !z.pull_zone_id, title: z.pull_zone_id ? undefined : t("没有填写区域 ID，不能清缓存", "No zone ID configured"), onClick: () => { setError(""); setPurge({ zone: z, urls: "" }); } },
        { label: busy === `test:${z.id}` ? t("测试中", "Testing") : t("测试", "Test"), disabled: !!busy, title: t("测试 API 密钥", "Test the API key"), onClick: () => { void test(z); } },
        { label: t("编辑", "Edit"), onClick: () => { setError(""); setEdit(z); } },
        { label: t("删除", "Delete"), danger: true, onClick: () => setAsk({
          title: t("删除 CDN 域名", "Remove CDN zone"), ok: t("删除", "Remove"), danger: true,
          text: t(`确定从面板删除 ${z.domain} 吗？保存的 API 密钥会一起删掉，不能恢复，以后要用得重新添加。${provName(z.provider)} 那边的配置和缓存不受影响。`, `Remove ${z.domain} from the panel? Its stored API key goes too and cannot be recovered; you would have to add it again. Nothing changes at ${provName(z.provider)}.`),
          run: async () => { await api.delete(`/cdn/zones/${z.id}`); await load(); return t(`${z.domain} 已从面板删除`, `${z.domain} removed`); },
        }) },
      ]} />,
    },
  ];
  const q = search.trim().toLowerCase();
  const rows = (zones || []).filter((z) => !q || z.domain.toLowerCase().includes(q) || (z.origin_url || "").toLowerCase().includes(q) || (z.cdn_hostname || "").toLowerCase().includes(q));
  const bunny = add?.provider === "bunnycdn";
  const setF = (patch: Partial<AddForm>) => add && setAdd({ ...add, ...patch });
  const inDialog = error && <div className="mb-4"><BtNotice kind="error">{error}</BtNotice></div>;
  const purgeUrls = purge ? lines(purge.urls) : [];

  return (
    <BtPage>
      <BtTabs tabs={[{ key: "zones", label: t("CDN 域名", "CDN zones"), count: zones?.length }]} active="zones" onChange={() => {}}
        right={<><Link className="bt-link" to="/dns">{t("域名解析", "DNS")}</Link><Link className="bt-link" to="/cdn?view=orig">{t("原版页面", "Original page")}</Link></>} />
      <BtCard>
        {error && !add && !edit && !purge && <div className="mb-3"><BtNotice kind="error" onClose={() => setError("")}>{error}</BtNotice></div>}
        {ok && <div className="mb-3"><BtNotice kind="ok" onClose={() => setOk("")}>{ok}</BtNotice></div>}
        {loadError && <div className="mb-3"><BtNotice kind="error">{t("CDN 域名加载失败：", "Could not load CDN zones: ")}{loadError}</BtNotice></div>}
        <BtToolbar>
          <BtBtn kind="primary" onClick={() => { setError(""); setAdd({ provider: "bunnycdn", domain: "", key: "", zoneId: "", origin: "", hostname: "" }); }}>{t("添加 CDN 域名", "Add CDN zone")}</BtBtn>
          <span className="flex-1" />
          <BtSearch value={search} onChange={setSearch} placeholder={t("请输入域名或源站", "Search zones")} />
          <BtBtn onClick={() => { setZones(null); void load(); }}>{t("刷新", "Refresh")}</BtBtn>
        </BtToolbar>
        <BtTable rows={rows} columns={columns} rowKey={rowKey} loading={zones === null}
          empty={loadError ? t("加载失败，请点「刷新」重试", "Loading failed; press Refresh to retry") : q ? t("没有符合条件的域名", "No matching zones") : t("还没有 CDN 域名，支持 BunnyCDN 和 Cloudflare", "No CDN zones yet; BunnyCDN and Cloudflare are supported")} />
        <ul className="bt-tips mt-3">
          <li>{t("启用状态、缓存时间、源站地址只记在面板里，不会同步到服务商；真正的加速和缓存规则要到服务商后台改。", "Status, cache TTL and origin are records kept in the panel only; change the real rules at the provider.")}</li>
          <li>{t("清缓存、测试、统计直接调用服务商接口，立即生效。", "Purge, test and statistics call the provider directly.")}</li>
          <li>{t("区域 ID 和 API 密钥添加后不能修改，要换就删除后重新添加。", "The zone ID and API key cannot be changed later; remove and add the zone again.")}</li>
        </ul>
      </BtCard>

      {add && (
        <BtDialog title={t("添加 CDN 域名", "Add CDN zone")} width={600} onClose={() => setAdd(null)}
          footer={<><BtBtn onClick={() => setAdd(null)}>{t("取消", "Cancel")}</BtBtn><BtBtn kind="primary" disabled={!add.domain.trim() || !add.key.trim() || busy === "save"} onClick={() => { void create(); }}>{busy === "save" ? t("添加中…", "Adding…") : t("确定", "OK")}</BtBtn></>}>
          {inDialog}
          <BtRow label={t("服务商", "Provider")} required>
            <select className="bt-select" value={add.provider} onChange={(e) => setF({ provider: e.target.value })}><option value="bunnycdn">BunnyCDN</option><option value="cloudflare">Cloudflare</option></select>
          </BtRow>
          <BtRow label={t("域名", "Domain")} required><input className="bt-input" autoFocus value={add.domain} onChange={(e) => setF({ domain: e.target.value })} placeholder="example.com" /></BtRow>
          <BtRow label={bunny ? "API Key" : "API Token"} required hint={bunny ? t("BunnyCDN 账号的 API Key，添加时会验证。加密保存，之后不再显示。", "Your BunnyCDN account API key; verified on add, stored encrypted and never shown again.") : t("要用 API Token，不能用 Global API Key；需要清缓存和读取统计的权限。添加时不验证，加好后点「测试」。加密保存，之后不再显示。", "An API token, not the Global API Key, allowed to purge cache and read analytics. Not verified on add, so press Test afterwards. Stored encrypted and never shown again.")}>
            <input className="bt-input" type="password" autoComplete="new-password" value={add.key} onChange={(e) => setF({ key: e.target.value })} />
          </BtRow>
          <BtRow label={bunny ? "Pull Zone ID" : "Zone ID"} hint={t("可以不填，但不填就不能清缓存和看统计，而且之后不能补。", "Optional, but without it you cannot purge or see statistics, and it cannot be added later.")}><input className="bt-input font-mono" value={add.zoneId} onChange={(e) => setF({ zoneId: e.target.value })} placeholder={bunny ? "123456" : ""} /></BtRow>
          <BtRow label={t("源站地址", "Origin URL")}><input className="bt-input font-mono" value={add.origin} onChange={(e) => setF({ origin: e.target.value })} placeholder="https://origin.example.com" /></BtRow>
          {bunny && <BtRow label={t("加速域名", "CDN hostname")}><input className="bt-input font-mono" value={add.hostname} onChange={(e) => setF({ hostname: e.target.value })} placeholder="cdn.example.com" /></BtRow>}
        </BtDialog>
      )}

      {edit && (
        <BtDialog title={t(`编辑：${edit.domain}`, `Edit: ${edit.domain}`)} width={560} onClose={() => setEdit(null)}
          footer={<><BtBtn onClick={() => setEdit(null)}>{t("取消", "Cancel")}</BtBtn><BtBtn kind="primary" disabled={busy === "save"} onClick={async () => {
            const z = edit;
            if (await put(z, { enabled: z.enabled, cache_ttl: z.cache_ttl, origin_url: (z.origin_url || "").trim(), cdn_hostname: (z.cdn_hostname || "").trim() }, t(`${z.domain} 已保存`, `${z.domain} saved`))) setEdit(null);
          }}>{busy === "save" ? t("保存中…", "Saving…") : t("保存", "Save")}</BtBtn></>}>
          {inDialog}
          <BtRow label={t("状态", "Status")}>
            <label className="inline-flex items-center gap-2 pt-1.5 cursor-pointer"><input type="checkbox" checked={edit.enabled} onChange={(e) => setEdit({ ...edit, enabled: e.target.checked })} style={{ accentColor: "#17863a" }} />{t("启用", "Enabled")}</label>
          </BtRow>
          <BtRow label={t("缓存时间", "Cache TTL")} hint={t("只记在面板里，不会改服务商的缓存规则。", "Kept in the panel only; the provider's rules do not change.")}>
            <select className="bt-select" style={{ width: 200 }} value={edit.cache_ttl} onChange={(e) => setEdit({ ...edit, cache_ttl: Number(e.target.value) })}>
              {!TTLS.some((x) => x[0] === edit.cache_ttl) && <option value={edit.cache_ttl}>{ttlText(edit.cache_ttl)}</option>}
              {TTLS.map((x) => <option key={x[0]} value={x[0]}>{t(x[1], x[2])}</option>)}
            </select>
          </BtRow>
          <BtRow label={t("源站地址", "Origin URL")}><input className="bt-input font-mono" value={edit.origin_url || ""} onChange={(e) => setEdit({ ...edit, origin_url: e.target.value })} placeholder="https://origin.example.com" /></BtRow>
          <BtRow label={t("加速域名", "CDN hostname")}><input className="bt-input font-mono" value={edit.cdn_hostname || ""} onChange={(e) => setEdit({ ...edit, cdn_hostname: e.target.value })} placeholder="cdn.example.com" /></BtRow>
        </BtDialog>
      )}

      {purge && (
        <BtConfirm title={t(`清缓存：${purge.zone.domain}`, `Purge cache: ${purge.zone.domain}`)} danger busy={busy === "purge"} okText={purgeUrls.length ? t(`清除 ${purgeUrls.length} 个地址`, `Purge ${purgeUrls.length} URL(s)`) : t("清除全部缓存", "Purge everything")} onCancel={() => setPurge(null)}
          onOk={async () => {
            const { zone } = purge;
            const done = await act("purge", async () => {
              if (purgeUrls.length > 30) throw new Error(t("一次最多填 30 个地址", "At most 30 URLs at a time"));
              await api.post(`/cdn/zones/${zone.id}/purge`, purgeUrls.length ? { urls: purgeUrls } : {});
              return purgeUrls.length ? t(`${zone.domain} 的 ${purgeUrls.length} 个地址已清缓存`, `${purgeUrls.length} URL(s) purged for ${zone.domain}`) : t(`${zone.domain} 的缓存已全部清除`, `All cache purged for ${zone.domain}`);
            });
            if (done) setPurge(null);
          }}>
          {inDialog}
          <p>{t(`确定清除 ${purge.zone.domain} 在 ${provName(purge.zone.provider)} 上的缓存吗？立即生效，不能撤销；清掉以后访问会先回到源站，源站压力会暂时变大。网站文件不受影响。`, `Purge the cache of ${purge.zone.domain} at ${provName(purge.zone.provider)}? It takes effect at once and cannot be undone; requests go to the origin until the cache refills. Site files are not touched.`)}</p>
          {purge.zone.provider === "cloudflare" && (
            <div className="mt-3">
              <textarea className="bt-input bt-code" rows={4} value={purge.urls} onChange={(e) => setPurge({ ...purge, urls: e.target.value })} placeholder={`https://${purge.zone.domain}/style.css`} aria-label={t("要清除的地址", "URLs to purge")} />
              <p className="text-xs text-dark-300">{t("只清几个地址就填在这里，一行一个，最多 30 个；留空清除全部。", "To purge specific URLs enter them here, one per line, up to 30; leave empty to purge everything.")}</p>
            </div>
          )}
        </BtConfirm>
      )}

      {detail && <BtDialog title={t(`CDN 详情：${detail.domain}`, `CDN: ${detail.domain}`)} width={820} onClose={() => setDetail(null)}><Detail key={detail.id} zone={detail} /></BtDialog>}
      {ask && (
        <BtConfirm title={ask.title} danger={ask.danger} busy={busy === "ask"} okText={ask.ok} onCancel={() => setAsk(null)} onOk={async () => { await act("ask", ask.run); setAsk(null); }}>
          <p>{ask.text}</p>
        </BtConfirm>
      )}
    </BtPage>
  );
}
