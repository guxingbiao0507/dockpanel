// 宝塔式的「集成」页：Webhook 接收、扩展、WHMCS 计费、应用迁移记录四个页签。
// 数据和操作走原版的 /api/webhook-gateway、/api/extensions、/api/whmcs、/api/migrations/apps。
import { useCallback, useEffect, useState, type ReactNode } from "react";
import { Link, Navigate, useSearchParams } from "react-router-dom";
import { api } from "../../../api";
import { useAuth } from "../../../context/AuthContext";
import {
  BtActions, BtBtn, BtCard, BtConfirm, BtDialog, BtNotice, BtPage, BtRow, BtSearch, BtState, BtTable, BtTabs, BtToolbar,
  errText, localTime, useT, type BtColumn,
} from "../kit";

interface Endpoint { id: string; name: string; description: string | null; token: string; verify_mode: string; verify_header: string | null; verify_secret_set: boolean; enabled: boolean; total_received: number; last_received_at: string | null; created_at: string }
interface Delivery { id: string; method: string; headers: Record<string, string>; body: string | null; source_ip: string | null; signature_valid: boolean | null; forwarded: boolean; forward_status: number | null; forward_response: string | null; forward_duration_ms: number | null; received_at: string }
interface Route { id: string; name: string; destination_url: string; filter_path: string | null; filter_value: string | null; retry_count: number; enabled: boolean; total_forwarded: number; last_status: number | null }
interface Extension { id: string; name: string; description: string; author: string; version: string; webhook_url: string; api_key_prefix: string | null; enabled: boolean; event_subscriptions: string; api_scopes: string; last_webhook_at: string | null; last_webhook_status: number | null }
interface ExtEvent { id: string; event_type: string; response_status: number | null; response_body: string | null; duration_ms: number | null; delivered_at: string }
interface WhmcsConfig { configured: boolean; api_url?: string; api_identifier?: string; auto_provision?: boolean; auto_suspend?: boolean; auto_terminate?: boolean; webhook_secret?: string | null }
interface WhmcsService { whmcs_service_id: number; plan: string; status: string; created_at: string }
interface AppMigration { id: string; container_name: string; status: string; progress_pct: number; error_message: string | null; started_at: string | null }
interface Ask { title: string; text: string; ok: string; danger?: boolean; run: () => Promise<string | void> }

const idOf = (r: { id: string }) => r.id;
const serviceKey = (s: WhmcsService) => String(s.whmcs_service_id);

const EVENTS: [string, string][] = [
  ["site.created", "网站创建"], ["site.deleted", "网站删除"], ["backup.created", "备份完成"], ["backup.restored", "备份恢复"],
  ["deploy.started", "部署开始"], ["deploy.completed", "部署完成"], ["deploy.failed", "部署失败"], ["app.deployed", "应用部署"],
  ["app.removed", "应用删除"], ["auth.login_failed", "登录失败"], ["ssl.provisioned", "证书签发"], ["database.imported", "数据库导入"],
];
const SCOPES: [string, string][] = [["sites:read", "读取网站"], ["metrics:read", "读取监控"], ["monitors:read", "读取网站监控"]];

function parseList(raw: string): string[] {
  try {
    const v = JSON.parse(raw || "[]");
    return Array.isArray(v) ? v.map(String) : [];
  } catch {
    return [];
  }
}
/** 请求正文不一定是 JSON，解析不了就原样显示 */
function pretty(body: string | null): string {
  if (!body) return "";
  try {
    return JSON.stringify(JSON.parse(body), null, 2);
  } catch {
    return body;
  }
}

/** 一次操作的忙碌、成功、失败状态 */
function useAct() {
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [ok, setOk] = useState("");
  const act = useCallback(async (key: string, fn: () => Promise<string | void>) => {
    setBusy(key);
    setError("");
    setOk("");
    try {
      setOk((await fn()) || "");
      return true;
    } catch (err) {
      setError(errText(err));
      return false;
    } finally {
      setBusy("");
    }
  }, []);
  const notices = (
    <>
      {error && <div className="mb-3"><BtNotice kind="error" onClose={() => setError("")}>{error}</BtNotice></div>}
      {ok && <div className="mb-3"><BtNotice kind="ok" onClose={() => setOk("")}>{ok}</BtNotice></div>}
    </>
  );
  return { busy, error, act, setError, notices };
}

function AskBox({ ask, busy, onDone, act }: { ask: Ask | null; busy: boolean; onDone: () => void; act: (key: string, fn: () => Promise<string | void>) => Promise<boolean> }) {
  if (!ask) return null;
  return (
    <BtConfirm title={ask.title} danger={ask.danger !== false} busy={busy} okText={ask.ok} onCancel={onDone}
      onOk={async () => {
        await act("ask", ask.run);
        onDone();
      }}>
      <p>{ask.text}</p>
    </BtConfirm>
  );
}

function Check({ checked, onChange, children }: { checked: boolean; onChange: (v: boolean) => void; children: ReactNode }) {
  return (
    <label className="inline-flex items-center gap-2 cursor-pointer select-none">
      <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} style={{ accentColor: "#17863a" }} />
      {children}
    </label>
  );
}

/** 默认遮住的一段文字（密钥、带令牌的地址）：prefix 部分照常显示，其余点「显示」才看得到。 */
function Secret({ value, prefix = "" }: { value: string; prefix?: string }) {
  const t = useT();
  const [show, setShow] = useState(false);
  const [state, setState] = useState<"" | "ok" | "bad">("");
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(prefix + value);
      setState("ok");
    } catch {
      // 不是 HTTPS 时浏览器不给剪贴板：显示出来让用户自己选中
      setShow(true);
      setState("bad");
    }
  };
  return (
    <span className="inline-flex flex-wrap items-center gap-2 max-w-full">
      <span className="font-mono break-all select-all whitespace-normal">{prefix}{show ? value : "••••••••••••"}</span>
      <button type="button" className="bt-link" onClick={() => setShow(!show)}>{show ? t("隐藏", "Hide") : t("显示", "Show")}</button>
      <button type="button" className="bt-link" onClick={() => { void copy(); }}>{state === "ok" ? t("已复制", "Copied") : state === "bad" ? t("请手动复制", "Copy by hand") : t("复制", "Copy")}</button>
    </span>
  );
}

function HttpCode({ code, failed }: { code: number | null; failed?: boolean }) {
  const t = useT();
  if (code === null) return failed ? <span className="text-danger-500">{t("没有响应", "No response")}</span> : <span>-</span>;
  return <span className={code >= 200 && code < 400 ? "text-rust-400" : "text-danger-500"}>{code}</span>;
}

/* ── Webhook 接收 ─────────────────────────────────── */

const blankEndpoint = { name: "", description: "", verify_mode: "none", verify_secret: "", verify_header: "" };
const blankRoute = { name: "", destination_url: "", filter_path: "", filter_value: "", retry_count: "3" };

function Webhooks() {
  const t = useT();
  const { busy, act, setError, notices } = useAct();
  const [rows, setRows] = useState<Endpoint[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [search, setSearch] = useState("");
  const [form, setForm] = useState<typeof blankEndpoint | null>(null);
  const [ask, setAsk] = useState<Ask | null>(null);
  const [open, setOpen] = useState<{ kind: "deliveries" | "routes"; id: string } | null>(null);

  const load = useCallback(async () => {
    try {
      setRows(await api.get<Endpoint[]>("/webhook-gateway/endpoints"));
      setFailed(false);
    } catch (err) {
      setRows((old) => old || []);
      setFailed(true);
      setError(errText(err));
    }
  }, [setError]);
  useEffect(() => { void load(); }, [load]);

  const toggle = (e: Endpoint) => {
    const run = async () => {
      await api.put(`/webhook-gateway/endpoints/${e.id}`, { enabled: !e.enabled });
      await load();
      return e.enabled ? t(`${e.name} 已停用，不再接收请求`, `${e.name} paused; it refuses requests now`) : t(`${e.name} 已启用`, `${e.name} resumed`);
    };
    if (!e.enabled) { void act("toggle", run); return; }
    setAsk({ title: t("停用接收地址", "Pause endpoint"), ok: t("停用", "Pause"), run, text: t(`确定停用「${e.name}」吗？停用期间发到这个地址的请求会被拒绝，也不会留下记录。已有的记录和转发规则都保留，随时可以再启用。`, `Pause ${e.name}? Requests are refused and not recorded while it is paused. Existing records and rules are kept.`) });
  };

  // 选了签名方式就必须同时给密钥和请求头：建好后不能再改，只能删掉重建，后端也会拒绝
  const half = !!form && form.verify_mode !== "none" && (!form.verify_secret.trim() || !form.verify_header.trim());
  const create = async () => {
    if (!form || half) return;
    const body = { ...form, name: form.name.trim(), description: form.description.trim() };
    await act("save", async () => {
      await api.post("/webhook-gateway/endpoints", body);
      setForm(null);
      await load();
      return t(`${body.name} 已添加`, `${body.name} added`);
    });
  };

  const verify = (e: Endpoint) => {
    if (e.verify_mode === "none") return <span className="text-dark-300">{t("不校验", "None")}</span>;
    const name = e.verify_mode === "hmac_sha256" ? "HMAC-SHA256" : e.verify_mode === "hmac_sha1" ? "HMAC-SHA1" : e.verify_mode;
    if (e.verify_secret_set) return name;
    return <span className="text-danger-500" title={t("设了签名方式却没有密钥，校验不了，发来的请求全部被拒绝。请删除后重新添加，并填上密钥和请求头。", "No secret is stored, so every request is rejected. Delete it and create it again with a secret and a header.")}>{name} · {t("缺密钥，全部拒绝", "no secret, rejecting")}</span>;
  };
  const columns: BtColumn<Endpoint>[] = [
    { key: "name", title: t("名称", "Name"), sort: (e) => e.name, render: (e) => <span className="font-medium" title={e.description || undefined}>{e.name}</span> },
    { key: "status", title: t("状态", "Status"), sort: (e) => Number(e.enabled), render: (e) => <BtState on={e.enabled} onText={t("接收中", "Receiving")} offText={t("已停用", "Paused")} title={e.enabled ? t("点击停用", "Click to pause") : t("点击启用", "Click to resume")} onClick={busy ? undefined : () => toggle(e)} /> },
    { key: "url", title: t("接收地址", "URL"), render: (e) => <Secret prefix={`${window.location.origin}/api/webhooks/gateway/`} value={e.token} /> },
    { key: "verify", title: t("签名校验", "Signature"), render: verify },
    { key: "n", title: t("已接收", "Received"), sort: (e) => e.total_received, render: (e) => e.total_received },
    { key: "last", title: t("最近接收", "Last"), sort: (e) => e.last_received_at || "", render: (e) => (e.last_received_at ? localTime(e.last_received_at) : t("还没有", "Never")) },
    {
      key: "ops", title: t("操作", "Actions"), align: "right",
      render: (e) => <BtActions actions={[
        { label: t("请求记录", "Requests"), onClick: () => setOpen({ kind: "deliveries", id: e.id }) },
        { label: t("转发规则", "Routes"), onClick: () => setOpen({ kind: "routes", id: e.id }) },
        { label: t("删除", "Delete"), danger: true, onClick: () => setAsk({
          title: t("删除接收地址", "Delete endpoint"), ok: t("删除", "Delete"),
          text: t(`确定删除「${e.name}」吗？这个地址立即失效，它的全部请求记录和转发规则会一起删除，不能恢复。只是想暂停接收的话，点「状态」停用就行。`, `Delete ${e.name}? Its URL stops working and all its requests and routes are removed for good. To stop traffic only, pause it instead.`),
          run: async () => { await api.delete(`/webhook-gateway/endpoints/${e.id}`); await load(); return t(`${e.name} 已删除`, `${e.name} deleted`); },
        }) },
      ]} />,
    },
  ];

  const q = search.trim().toLowerCase();
  const list = (rows || []).filter((e) => !q || e.name.toLowerCase().includes(q));
  const current = open && rows?.find((e) => e.id === open.id);
  return (
    <BtCard>
      {!form && notices}
      <BtToolbar>
        <BtBtn kind="primary" onClick={() => { setError(""); setForm({ ...blankEndpoint }); }}>{t("添加接收地址", "Add endpoint")}</BtBtn>
        <span className="flex-1" />
        <BtSearch value={search} onChange={setSearch} placeholder={t("请输入名称", "Search by name")} />
        <BtBtn disabled={!!busy} onClick={() => { void act("refresh", load); }}>{t("刷新", "Refresh")}</BtBtn>
      </BtToolbar>
      <BtTable rows={list} columns={columns} rowKey={idOf} loading={rows === null} empty={failed ? t("加载失败，请刷新重试", "Could not load; refresh to retry") : t("还没有接收地址", "No endpoints")} />
      <ul className="bt-tips mt-3">
        <li>{t("把接收地址填到 GitHub、支付平台等第三方的 Webhook 设置里，它们发来的 POST 请求会记录在这里，并按转发规则发到别的地址。", "Give the URL to a third party; its POST requests are recorded here and forwarded by your routes.")}</li>
        <li>{t("地址里带着令牌，知道地址的人都能往里发请求，不要公开。重要的用途请打开签名校验。", "The URL carries a token; keep it private and turn on signature verification for anything important.")}</li>
        <li>{t("请求记录默认保留 7 天，过期自动清理。", "Requests are kept for 7 days by default.")}</li>
      </ul>

      {form && (
        <BtDialog title={t("添加接收地址", "Add endpoint")} width={580} onClose={() => setForm(null)}
          footer={<><BtBtn onClick={() => setForm(null)}>{t("取消", "Cancel")}</BtBtn><BtBtn kind="primary" disabled={!form.name.trim() || half || busy === "save"} onClick={() => { void create(); }}>{busy === "save" ? t("保存中…", "Saving…") : t("确定", "OK")}</BtBtn></>}>
          {notices}
          <BtRow label={t("名称", "Name")} required><input className="bt-input" autoFocus maxLength={100} value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} placeholder="GitHub" /></BtRow>
          <BtRow label={t("备注", "Note")}><input className="bt-input" value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} /></BtRow>
          <BtRow label={t("签名校验", "Signature")} hint={t("保存后不能修改，要改只能删除重建。", "Cannot be changed later; delete and create again to change it.")}>
            <select className="bt-select" value={form.verify_mode} onChange={(e) => setForm({ ...form, verify_mode: e.target.value })} aria-label={t("签名校验", "Signature")}>
              <option value="none">{t("不校验", "None")}</option>
              <option value="hmac_sha256">HMAC-SHA256</option>
              <option value="hmac_sha1">HMAC-SHA1</option>
            </select>
          </BtRow>
          {form.verify_mode !== "none" && (
            <>
              <BtRow label={t("密钥", "Secret")} required hint={t("和对方那边填的一样，保存后不再显示。", "Same as on the sender's side; never shown again.")}><input className="bt-input font-mono" type="password" autoComplete="new-password" value={form.verify_secret} onChange={(e) => setForm({ ...form, verify_secret: e.target.value })} /></BtRow>
              <BtRow label={t("签名请求头", "Header")} required hint={t("对方把签名放在哪个请求头里。签名必须是对整个正文算出的十六进制 HMAC。", "The header carrying the signature: a hex HMAC of the raw body.")}><input className="bt-input font-mono" value={form.verify_header} onChange={(e) => setForm({ ...form, verify_header: e.target.value })} placeholder="X-Hub-Signature-256" /></BtRow>
            </>
          )}
        </BtDialog>
      )}

      {open?.kind === "deliveries" && current && <Deliveries endpoint={current} onClose={() => setOpen(null)} />}
      {open?.kind === "routes" && current && <Routes endpoint={current} onClose={() => setOpen(null)} />}
      <AskBox ask={ask} busy={busy === "ask"} act={act} onDone={() => setAsk(null)} />
    </BtCard>
  );
}

function Deliveries({ endpoint, onClose }: { endpoint: Endpoint; onClose: () => void }) {
  const t = useT();
  const { busy, act, setError, notices } = useAct();
  const [rows, setRows] = useState<Delivery[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [nonce, setNonce] = useState(0);
  const [detail, setDetail] = useState<Delivery | null>(null);
  const [ask, setAsk] = useState<Ask | null>(null);

  useEffect(() => {
    let gone = false;
    api.get<Delivery[]>(`/webhook-gateway/endpoints/${endpoint.id}/deliveries?limit=200`)
      .then((d) => { if (!gone) { setRows(d); setFailed(false); } })
      .catch((err) => { if (!gone) { setRows((old) => old || []); setFailed(true); setError(errText(err)); } });
    return () => { gone = true; };
  }, [endpoint.id, nonce, setError]);

  const replay = (d: Delivery) => setAsk({
    title: t("重新转发", "Replay request"), ok: t("重新转发", "Replay"), danger: d.signature_valid === false,
    text: d.signature_valid === false
      ? t("这条请求没有通过签名校验，当时没有转发出去，内容可能是伪造的。重新转发会照样把它发给匹配的转发规则。确认内容可信再继续。", "This request failed signature verification and was never forwarded; it may be forged. Replaying sends it to the matching routes anyway. Continue only if you trust it.")
      : t("把这条请求的正文再发一次给匹配的转发规则，对方会重复收到。", "Send this body again to the matching routes; receivers get it twice."),
    run: async () => {
      const r = await api.post<{ replayed_to: number }>(`/webhook-gateway/deliveries/${d.id}/replay`, {});
      setTimeout(() => setNonce((n) => n + 1), 2000);
      return r.replayed_to ? t(`已发给 ${r.replayed_to} 条转发规则，稍后刷新看结果`, `Sent to ${r.replayed_to} route(s); refresh to see the result`) : t("没有匹配的转发规则，什么都没有发出", "No matching route; nothing was sent");
    },
  });
  const sig = (d: Delivery) => (d.signature_valid === null ? <span className="text-dark-300">{t("未校验", "Not checked")}</span> : d.signature_valid ? <span className="text-rust-400">{t("通过", "Valid")}</span> : <span className="text-danger-500">{t("不通过", "Invalid")}</span>);
  const columns: BtColumn<Delivery>[] = [
    { key: "time", title: t("时间", "Time"), sort: (d) => d.received_at, render: (d) => localTime(d.received_at) },
    { key: "ip", title: t("来源 IP", "From"), render: (d) => <span className="font-mono">{d.source_ip || "-"}</span> },
    { key: "sig", title: t("签名", "Signature"), render: sig },
    { key: "fwd", title: t("转发", "Forwarded"), render: (d) => (d.forwarded ? t("已转发", "Yes") : t("未转发", "No")) },
    { key: "code", title: t("对方返回", "Response"), render: (d) => <HttpCode code={d.forward_status} /> },
    { key: "ms", title: t("耗时", "Time taken"), render: (d) => (d.forward_duration_ms === null ? "-" : `${d.forward_duration_ms} ms`) },
    { key: "ops", title: t("操作", "Actions"), align: "right", render: (d) => <BtActions actions={[{ label: t("详情", "Details"), onClick: () => setDetail(d) }, { label: t("重新转发", "Replay"), disabled: !!busy, onClick: () => replay(d) }]} /> },
  ];
  return (
    <BtDialog title={t(`请求记录：${endpoint.name}`, `Requests: ${endpoint.name}`)} width={960} onClose={onClose}>
      {notices}
      <BtToolbar>
        <span className="text-dark-300">{t("最近 200 条", "Latest 200")}</span>
        <span className="flex-1" />
        <BtBtn onClick={() => setNonce(nonce + 1)}>{t("刷新", "Refresh")}</BtBtn>
      </BtToolbar>
      <BtTable rows={rows || []} columns={columns} rowKey={idOf} loading={rows === null} empty={failed ? t("加载失败，请刷新重试", "Could not load") : t("还没有收到请求", "No requests yet")} />
      {detail && (
        <BtDialog title={t("请求详情", "Request details")} width={760} onClose={() => setDetail(null)}>
          <dl className="bt-kv mb-4">
            <div><dt>{t("时间", "Time")}</dt><dd>{localTime(detail.received_at)}</dd></div>
            <div><dt>{t("方式", "Method")}</dt><dd>{detail.method}</dd></div>
            <div><dt>{t("来源 IP", "From")}</dt><dd>{detail.source_ip || t("未知", "Unknown")}</dd></div>
            <div><dt>{t("签名", "Signature")}</dt><dd>{sig(detail)}</dd></div>
          </dl>
          <h3 className="bt-section-title mb-2">{t("请求头", "Headers")}</h3>
          <pre className="bt-pre mb-4" style={{ maxHeight: 200 }}>{JSON.stringify(detail.headers, null, 2)}</pre>
          <h3 className="bt-section-title mb-2">{t("正文", "Body")}</h3>
          <pre className="bt-pre mb-4" style={{ maxHeight: 280 }}>{pretty(detail.body) || t("（空）", "(empty)")}</pre>
          {detail.forwarded && (
            <>
              <h3 className="bt-section-title mb-2">{t(`转发后对方返回：${detail.forward_status ?? "没有响应"}，${detail.forward_duration_ms ?? "-"} ms`, `Forward response: ${detail.forward_status ?? "none"}, ${detail.forward_duration_ms ?? "-"} ms`)}</h3>
              <pre className="bt-pre" style={{ maxHeight: 200 }}>{detail.forward_response || t("（空）", "(empty)")}</pre>
            </>
          )}
        </BtDialog>
      )}
      <AskBox ask={ask} busy={busy === "ask"} act={act} onDone={() => setAsk(null)} />
    </BtDialog>
  );
}

function Routes({ endpoint, onClose }: { endpoint: Endpoint; onClose: () => void }) {
  const t = useT();
  const { busy, act, setError, notices } = useAct();
  const [rows, setRows] = useState<Route[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [nonce, setNonce] = useState(0);
  const [form, setForm] = useState<typeof blankRoute | null>(null);
  const [ask, setAsk] = useState<Ask | null>(null);
  const base = `/webhook-gateway/endpoints/${endpoint.id}/routes`;

  useEffect(() => {
    let gone = false;
    api.get<Route[]>(base)
      .then((d) => { if (!gone) { setRows(d); setFailed(false); } })
      .catch((err) => { if (!gone) { setRows((old) => old || []); setFailed(true); setError(errText(err)); } });
    return () => { gone = true; };
  }, [base, nonce, setError]);
  const reload = () => setNonce((n) => n + 1);

  const toggle = (r: Route) => {
    const run = async () => {
      await api.put(`/webhook-gateway/routes/${r.id}`, { enabled: !r.enabled });
      reload();
      return r.enabled ? t(`${r.name} 已停用，不再转发`, `${r.name} paused`) : t(`${r.name} 已启用`, `${r.name} resumed`);
    };
    if (!r.enabled) { void act("toggle", run); return; }
    setAsk({ title: t("停用转发规则", "Pause route"), ok: t("停用", "Pause"), run, text: t(`确定停用「${r.name}」吗？停用期间收到的请求不会发到这个地址，之后启用也不会补发。规则和计数都保留。`, `Pause ${r.name}? Requests received meanwhile are not sent there, not even later. The route and its counters are kept.`) });
  };
  const partial = !!form && !!form.filter_path.trim() !== !!form.filter_value;
  const create = async () => {
    if (!form || partial) return;
    const path = form.filter_path.trim();
    const retry = parseInt(form.retry_count, 10);
    await act("save", async () => {
      await api.post(base, {
        name: form.name.trim(), destination_url: form.destination_url.trim(),
        filter_path: path || undefined, filter_value: path ? form.filter_value : undefined,
        retry_count: Number.isFinite(retry) ? retry : 3,
      });
      setForm(null);
      reload();
      return t("转发规则已添加", "Route added");
    });
  };
  const columns: BtColumn<Route>[] = [
    { key: "name", title: t("名称", "Name"), sort: (r) => r.name, render: (r) => <span className="font-medium">{r.name || "-"}</span> },
    { key: "status", title: t("状态", "Status"), render: (r) => <BtState on={r.enabled} onText={t("转发中", "Active")} offText={t("已停用", "Paused")} onClick={busy ? undefined : () => toggle(r)} title={r.enabled ? t("点击停用", "Click to pause") : t("点击启用", "Click to resume")} /> },
    { key: "to", title: t("转发到", "Destination"), render: (r) => <span className="font-mono inline-block max-w-[260px] truncate align-middle" title={r.destination_url}>{r.destination_url}</span> },
    { key: "filter", title: t("条件", "Filter"), render: (r) => (r.filter_path ? <span className="font-mono">{r.filter_path} = {r.filter_value}</span> : t("全部", "All")) },
    { key: "retry", title: t("失败重试", "Retries"), render: (r) => r.retry_count },
    { key: "n", title: t("已转发", "Forwarded"), sort: (r) => r.total_forwarded, render: (r) => r.total_forwarded },
    { key: "last", title: t("最近返回", "Last"), render: (r) => <HttpCode code={r.last_status} /> },
    { key: "ops", title: t("操作", "Actions"), align: "right", render: (r) => <BtActions actions={[{ label: t("删除", "Delete"), danger: true, onClick: () => setAsk({
      title: t("删除转发规则", "Delete route"), ok: t("删除", "Delete"),
      text: t(`确定删除转发规则「${r.name}」吗？之后不再往 ${r.destination_url} 转发，规则和计数不能恢复。已收到的请求记录不受影响。`, `Delete ${r.name}? Nothing is forwarded to ${r.destination_url} any more and the route cannot be restored. Recorded requests are kept.`),
      run: async () => { await api.delete(`/webhook-gateway/routes/${r.id}`); reload(); return t(`${r.name} 已删除`, `${r.name} deleted`); },
    }) }]} /> },
  ];
  return (
    <BtDialog title={t(`转发规则：${endpoint.name}`, `Routes: ${endpoint.name}`)} width={960} onClose={onClose}>
      {!form && notices}
      <BtToolbar>
        <BtBtn kind="primary" onClick={() => { setError(""); setForm({ ...blankRoute }); }}>{t("添加转发", "Add route")}</BtBtn>
        <span className="flex-1" />
        <BtBtn onClick={reload}>{t("刷新", "Refresh")}</BtBtn>
      </BtToolbar>
      <BtTable rows={rows || []} columns={columns} rowKey={idOf} loading={rows === null} empty={failed ? t("加载失败，请刷新重试", "Could not load") : t("还没有转发规则，收到的请求只记录不转发", "No routes; requests are recorded only")} />
      {form && (
        <BtDialog title={t("添加转发规则", "Add route")} width={580} onClose={() => setForm(null)}
          footer={<><BtBtn onClick={() => setForm(null)}>{t("取消", "Cancel")}</BtBtn><BtBtn kind="primary" disabled={!form.name.trim() || !form.destination_url.trim() || partial || busy === "save"} onClick={() => { void create(); }}>{busy === "save" ? t("保存中…", "Saving…") : t("确定", "OK")}</BtBtn></>}>
          {notices}
          <BtRow label={t("名称", "Name")} required><input className="bt-input" autoFocus value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} /></BtRow>
          <BtRow label={t("转发到", "Destination")} required hint={t("不能是内网地址。", "Internal addresses are refused.")}><input className="bt-input font-mono" value={form.destination_url} onChange={(e) => setForm({ ...form, destination_url: e.target.value })} placeholder="https://example.com/hook" /></BtRow>
          <BtRow label={t("只转发", "Only when")} hint={partial ? <span className="text-danger-500">{t("字段和值要么都填，要么都不填。", "Fill in both or neither.")}</span> : t("可选。按 JSON 正文里某个文本字段的值筛选；正文不是 JSON 时照样转发。", "Optional. Matches a text field of a JSON body; bodies that are not JSON are always forwarded.")}>
            <span className="flex items-center gap-2">
              <input className="bt-input font-mono" value={form.filter_path} onChange={(e) => setForm({ ...form, filter_path: e.target.value })} placeholder="/action" aria-label={t("字段路径", "Field path")} />
              <span>=</span>
              <input className="bt-input font-mono" value={form.filter_value} onChange={(e) => setForm({ ...form, filter_value: e.target.value })} placeholder="opened" aria-label={t("字段的值", "Field value")} />
            </span>
          </BtRow>
          <BtRow label={t("失败重试", "Retries")} hint={t("0 到 10 次。", "0 to 10.")}><input className="bt-input" type="number" min={0} max={10} value={form.retry_count} onChange={(e) => setForm({ ...form, retry_count: e.target.value })} /></BtRow>
        </BtDialog>
      )}
      <AskBox ask={ask} busy={busy === "ask"} act={act} onDone={() => setAsk(null)} />
    </BtDialog>
  );
}

/* ── 扩展 ─────────────────────────────────────────── */

interface ExtForm { id: string | null; name: string; author: string; url: string; desc: string; events: string[]; scopes: string[] }
const flip = (list: string[], v: string) => (list.includes(v) ? list.filter((x) => x !== v) : [...list, v]);

function Extensions() {
  const t = useT();
  const { busy, act, setError, notices } = useAct();
  const [rows, setRows] = useState<Extension[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [search, setSearch] = useState("");
  const [form, setForm] = useState<ExtForm | null>(null);
  const [secrets, setSecrets] = useState<{ name: string; key?: string; secret: string } | null>(null);
  const [events, setEvents] = useState<Extension | null>(null);
  const [ask, setAsk] = useState<Ask | null>(null);

  const load = useCallback(async () => {
    try {
      setRows(await api.get<Extension[]>("/extensions"));
      setFailed(false);
    } catch (err) {
      setRows((old) => old || []);
      setFailed(true);
      setError(errText(err));
    }
  }, [setError]);
  useEffect(() => { void load(); }, [load]);

  const save = async () => {
    if (!form) return;
    const f = form;
    const body = { name: f.name.trim(), description: f.desc.trim(), webhook_url: f.url.trim(), event_subscriptions: JSON.stringify(f.events), api_scopes: JSON.stringify(f.scopes) };
    await act("save", async () => {
      if (f.id) {
        await api.put(`/extensions/${f.id}`, body);
      } else {
        const r = await api.post<{ api_key: string; webhook_secret: string }>("/extensions", { ...body, author: f.author.trim() });
        setSecrets({ name: body.name, key: r.api_key, secret: r.webhook_secret });
      }
      setForm(null);
      await load();
      return t(`${body.name} 已保存`, `${body.name} saved`);
    });
  };
  const test = (x: Extension) => act(`test:${x.id}`, async () => {
    const r = await api.post<{ ok: boolean; status: number | null; response_body: string }>(`/extensions/${x.id}/test`);
    await load();
    // 对方没响应或返回错误码时，这个接口本身仍然是 200
    if (!r.ok) throw new Error(r.status === null ? t(`测试失败，对方没有响应：${r.response_body}`, `Test failed: ${r.response_body}`) : t(`测试失败，对方返回 HTTP ${r.status}`, `Test failed: HTTP ${r.status}`));
    return t(`测试成功，对方返回 HTTP ${r.status}`, `Test delivered: HTTP ${r.status}`);
  });
  const toggle = (x: Extension) => {
    const run = async () => {
      await api.put(`/extensions/${x.id}`, { enabled: !x.enabled });
      await load();
      return x.enabled ? t(`${x.name} 已停用`, `${x.name} disabled`) : t(`${x.name} 已启用`, `${x.name} enabled`);
    };
    if (!x.enabled) { void act("toggle", run); return; }
    setAsk({ title: t("停用扩展", "Disable extension"), ok: t("停用", "Disable"), run, text: t(`确定停用「${x.name}」吗？停用期间发生的事件不会通知它，之后启用也不会补发。`, `Disable ${x.name}? Events that happen meanwhile are not sent, not even later.`) });
  };

  const columns: BtColumn<Extension>[] = [
    { key: "name", title: t("名称", "Name"), sort: (x) => x.name, render: (x) => <span title={x.description || undefined}><span className="font-medium">{x.name}</span> <span className="text-dark-300">v{x.version}{x.author ? ` · ${x.author}` : ""}</span></span> },
    { key: "status", title: t("状态", "Status"), sort: (x) => Number(x.enabled), render: (x) => <BtState on={x.enabled} onText={t("已启用", "Enabled")} offText={t("已停用", "Disabled")} onClick={busy ? undefined : () => toggle(x)} title={x.enabled ? t("点击停用", "Click to disable") : t("点击启用", "Click to enable")} /> },
    { key: "url", title: t("通知地址", "Webhook URL"), render: (x) => <span className="font-mono inline-block max-w-[280px] truncate align-middle" title={x.webhook_url}>{x.webhook_url}</span> },
    { key: "key", title: t("API 密钥", "API key"), render: (x) => <span className="font-mono">{x.api_key_prefix ? `${x.api_key_prefix}…` : "-"}</span> },
    { key: "last", title: t("最近通知", "Last delivery"), sort: (x) => x.last_webhook_at || "", render: (x) => (x.last_webhook_at ? <span>{localTime(x.last_webhook_at)} <HttpCode code={x.last_webhook_status} failed /></span> : t("还没有", "Never")) },
    {
      key: "ops", title: t("操作", "Actions"), align: "right",
      render: (x) => <BtActions actions={[
        { label: busy === `test:${x.id}` ? t("测试中", "Testing") : t("测试", "Test"), disabled: !!busy, onClick: () => { void test(x); } },
        { label: t("记录", "Log"), onClick: () => setEvents(x) },
        { label: t("编辑", "Edit"), onClick: () => { setError(""); setForm({ id: x.id, name: x.name, author: x.author, url: x.webhook_url, desc: x.description, events: parseList(x.event_subscriptions), scopes: parseList(x.api_scopes) }); } },
        { label: t("更换密钥", "Rotate secret"), onClick: () => setAsk({
          title: t("更换签名密钥", "Rotate webhook secret"), ok: t("更换", "Rotate"),
          text: t(`确定更换「${x.name}」的签名密钥吗？旧密钥立即失效，对方在换上新密钥之前会校验失败。新密钥只显示一次。`, `Rotate the secret of ${x.name}? The old one stops verifying at once. The new one is shown only once.`),
          run: async () => { const r = await api.post<{ webhook_secret: string }>(`/extensions/${x.id}/rotate-secret`); setSecrets({ name: x.name, secret: r.webhook_secret }); return t("签名密钥已更换", "Secret rotated"); },
        }) },
        { label: t("删除", "Delete"), danger: true, onClick: () => setAsk({
          title: t("删除扩展", "Delete extension"), ok: t("删除", "Delete"),
          text: t(`确定删除扩展「${x.name}」吗？它的密钥和全部通知记录会一起删除，不能恢复，之后也不再给它发通知。`, `Delete ${x.name}? Its keys and delivery log are removed for good and it gets no more events.`),
          run: async () => { await api.delete(`/extensions/${x.id}`); await load(); return t(`${x.name} 已删除`, `${x.name} deleted`); },
        }) },
      ]} />,
    },
  ];
  const q = search.trim().toLowerCase();
  const list = (rows || []).filter((x) => !q || `${x.name} ${x.webhook_url}`.toLowerCase().includes(q));
  return (
    <BtCard>
      {!form && notices}
      <BtToolbar>
        <BtBtn kind="primary" onClick={() => { setError(""); setForm({ id: null, name: "", author: "", url: "", desc: "", events: [], scopes: [] }); }}>{t("添加扩展", "Add extension")}</BtBtn>
        <span className="flex-1" />
        <BtSearch value={search} onChange={setSearch} placeholder={t("请输入名称或地址", "Search extensions")} />
        <BtBtn disabled={!!busy} onClick={() => { void act("refresh", load); }}>{t("刷新", "Refresh")}</BtBtn>
      </BtToolbar>
      <BtTable rows={list} columns={columns} rowKey={idOf} loading={rows === null} empty={failed ? t("加载失败，请刷新重试", "Could not load; refresh to retry") : t("还没有扩展", "No extensions")} />
      <ul className="bt-tips mt-3">
        <li>{t("扩展是你自己的一个网址：面板里发生事件时，会把内容 POST 过去，并在 X-DockPanel-Signature 请求头里带上签名。", "An extension is a URL of yours: panel events are POSTed to it, signed in the X-DockPanel-Signature header.")}</li>
        <li>{t("当前版本会把面板发出的所有事件都通知给每个已启用的扩展，勾选的事件和 API 权限只是记录，请在接收端按 X-DockPanel-Event 自己筛选。", "This version sends every event to every enabled extension; the ticked events and scopes are only recorded. Filter by X-DockPanel-Event on your side.")}</li>
      </ul>

      {form && (
        <BtDialog title={form.id ? t("编辑扩展", "Edit extension") : t("添加扩展", "Add extension")} width={640} onClose={() => setForm(null)}
          footer={<><BtBtn onClick={() => setForm(null)}>{t("取消", "Cancel")}</BtBtn><BtBtn kind="primary" disabled={!form.name.trim() || !form.url.trim() || busy === "save"} onClick={() => { void save(); }}>{busy === "save" ? t("保存中…", "Saving…") : t("确定", "OK")}</BtBtn></>}>
          {notices}
          <BtRow label={t("名称", "Name")} required><input className="bt-input" autoFocus maxLength={100} value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} /></BtRow>
          <BtRow label={t("通知地址", "Webhook URL")} required hint={t("不能是内网地址。", "Internal addresses are refused.")}><input className="bt-input font-mono" value={form.url} onChange={(e) => setForm({ ...form, url: e.target.value })} placeholder="https://example.com/webhook" /></BtRow>
          {!form.id && <BtRow label={t("作者", "Author")}><input className="bt-input" value={form.author} onChange={(e) => setForm({ ...form, author: e.target.value })} /></BtRow>}
          <BtRow label={t("说明", "Description")}><input className="bt-input" value={form.desc} onChange={(e) => setForm({ ...form, desc: e.target.value })} /></BtRow>
          <BtRow label={t("事件", "Events")}>
            <span className="grid grid-cols-2 gap-2 pt-1.5">{EVENTS.map(([key, zh]) => <Check key={key} checked={form.events.includes(key)} onChange={() => setForm({ ...form, events: flip(form.events, key) })}>{t(zh, key)}</Check>)}</span>
          </BtRow>
          <BtRow label={t("API 权限", "API scopes")}>
            <span className="grid grid-cols-2 gap-2 pt-1.5">{SCOPES.map(([key, zh]) => <Check key={key} checked={form.scopes.includes(key)} onChange={() => setForm({ ...form, scopes: flip(form.scopes, key) })}>{t(zh, key)}</Check>)}</span>
          </BtRow>
        </BtDialog>
      )}
      {secrets && (
        <BtDialog title={t(`密钥：${secrets.name}`, `Credentials: ${secrets.name}`)} width={640} onClose={() => setSecrets(null)} footer={<BtBtn kind="primary" onClick={() => setSecrets(null)}>{t("我已保存", "I saved them")}</BtBtn>}>
          <div className="mb-4"><BtNotice kind="info">{t("只显示这一次，关掉后看不到了，请先复制保存。", "Shown only once. Copy it before closing.")}</BtNotice></div>
          {secrets.key && <BtRow label={t("API 密钥", "API key")}><span className="pt-1.5"><Secret value={secrets.key} /></span></BtRow>}
          <BtRow label={t("签名密钥", "Webhook secret")} hint={t("用来校验通知确实是面板发的。", "Use it to verify that deliveries come from the panel.")}><span className="pt-1.5"><Secret value={secrets.secret} /></span></BtRow>
        </BtDialog>
      )}
      {events && <ExtLog ext={events} onClose={() => setEvents(null)} />}
      <AskBox ask={ask} busy={busy === "ask"} act={act} onDone={() => setAsk(null)} />
    </BtCard>
  );
}

function ExtLog({ ext, onClose }: { ext: Extension; onClose: () => void }) {
  const t = useT();
  const [rows, setRows] = useState<ExtEvent[] | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    let gone = false;
    api.get<ExtEvent[]>(`/extensions/${ext.id}/events`).then((d) => { if (!gone) setRows(d); }).catch((err) => { if (!gone) { setRows([]); setError(errText(err)); } });
    return () => { gone = true; };
  }, [ext.id]);
  const zh = (key: string) => EVENTS.find((e) => e[0] === key)?.[1] || (key === "test" ? "测试" : key);
  const columns: BtColumn<ExtEvent>[] = [
    { key: "time", title: t("时间", "Time"), sort: (e) => e.delivered_at, render: (e) => localTime(e.delivered_at) },
    { key: "type", title: t("事件", "Event"), render: (e) => t(zh(e.event_type), e.event_type) },
    { key: "code", title: t("对方返回", "Response"), render: (e) => <HttpCode code={e.response_status} failed /> },
    { key: "ms", title: t("耗时", "Time taken"), render: (e) => (e.duration_ms === null ? "-" : `${e.duration_ms} ms`) },
    { key: "body", title: t("返回内容", "Body"), render: (e) => <span className="inline-block max-w-[280px] truncate align-middle" title={e.response_body || undefined}>{e.response_body || "-"}</span> },
  ];
  return (
    <BtDialog title={t(`通知记录：${ext.name}`, `Deliveries: ${ext.name}`)} width={860} onClose={onClose}>
      {error && <div className="mb-3"><BtNotice kind="error">{error}</BtNotice></div>}
      <BtTable rows={rows || []} columns={columns} rowKey={idOf} loading={rows === null} empty={error ? t("加载失败", "Could not load") : t("还没有通知记录", "No deliveries yet")} />
      <ul className="bt-tips mt-3"><li>{t("只显示最近 50 条。", "Latest 50 only.")}</li></ul>
    </BtDialog>
  );
}

/* ── WHMCS ────────────────────────────────────────── */

const serviceName: Record<string, string> = { active: "正常", suspended: "已暂停", terminated: "已终止" };

function Whmcs() {
  const t = useT();
  const { busy, act, setError, notices } = useAct();
  const [config, setConfig] = useState<WhmcsConfig | null>(null);
  const [failed, setFailed] = useState(false);
  const [services, setServices] = useState<WhmcsService[] | null>(null);
  const [serviceError, setServiceError] = useState("");
  const [form, setForm] = useState({ url: "", ident: "", secret: "", provision: true, suspend: true, terminate: false });
  const [ask, setAsk] = useState<Ask | null>(null);

  const load = useCallback(async () => {
    api.get<{ services: WhmcsService[] }>("/whmcs/services").then((d) => { setServices(d.services || []); setServiceError(""); }).catch((err) => { setServices([]); setServiceError(errText(err)); });
    try {
      const c = await api.get<WhmcsConfig>("/whmcs/config");
      setConfig(c);
      setFailed(false);
      // 后端返回的标识是打过码的（abcd...wxyz），填回输入框再保存就会把打码的串存进去，所以每次都要重填
      setForm({ url: c.api_url || "", ident: "", secret: "", provision: c.auto_provision ?? true, suspend: c.auto_suspend ?? true, terminate: c.auto_terminate ?? false });
      return c;
    } catch (err) {
      setFailed(true);
      setError(errText(err));
      return null;
    }
  }, [setError]);
  useEffect(() => { void load(); }, [load]);

  const save = () => act("save", async () => {
    await api.put("/whmcs/config", { api_url: form.url.trim(), api_identifier: form.ident.trim(), api_secret: form.secret, auto_provision: form.provision, auto_suspend: form.suspend, auto_terminate: form.terminate });
    await load();
    return t("WHMCS 设置已保存", "WHMCS settings saved");
  });
  const columns: BtColumn<WhmcsService>[] = [
    { key: "id", title: t("WHMCS 服务编号", "WHMCS ID"), sort: (s) => s.whmcs_service_id, render: (s) => `#${s.whmcs_service_id}` },
    { key: "plan", title: t("套餐", "Plan"), sort: (s) => s.plan, render: (s) => s.plan },
    { key: "status", title: t("状态", "Status"), sort: (s) => s.status, render: (s) => <span className={s.status === "active" ? "text-rust-400" : "text-danger-500"}>{t(serviceName[s.status] || s.status, s.status)}</span> },
    { key: "time", title: t("开通时间", "Created"), sort: (s) => s.created_at, render: (s) => localTime(s.created_at) },
  ];
  return (
    <BtCard>
      {notices}
      {!config ? <div className="bt-empty">{failed ? <>{t("加载失败。", "Could not load. ")}<button type="button" className="bt-link" onClick={() => { setError(""); void load(); }}>{t("重试", "Retry")}</button></> : t("加载中…", "Loading…")}</div> : (
        <div className="bt-section" style={{ maxWidth: 720 }}>
          <h3 className="bt-section-title mb-4">{t("WHMCS 对接", "WHMCS connection")} <span className={`ml-2 text-xs font-normal ${config.configured ? "text-rust-400" : "text-dark-300"}`}>{config.configured ? t("已配置", "Configured") : t("未配置", "Not configured")}</span></h3>
          <BtRow label={t("API 地址", "API URL")} required><input className="bt-input font-mono" type="url" value={form.url} onChange={(e) => setForm({ ...form, url: e.target.value })} placeholder="https://billing.example.com/includes/api.php" /></BtRow>
          <BtRow label={t("API 标识", "Identifier")} required hint={config.configured ? t(`当前是 ${config.api_identifier}（已打码），保存时要重新填完整的。`, `Currently ${config.api_identifier} (masked); enter it in full to save.`) : undefined}><input className="bt-input font-mono" autoComplete="off" value={form.ident} onChange={(e) => setForm({ ...form, ident: e.target.value })} /></BtRow>
          <BtRow label={t("API 密钥", "API secret")} required hint={config.configured ? t("保存过的密钥不会显示，改任何一项都要重新填。", "The stored secret is never shown; re-enter it with any change.") : undefined}><input className="bt-input font-mono" type="password" autoComplete="new-password" value={form.secret} onChange={(e) => setForm({ ...form, secret: e.target.value })} /></BtRow>
          <BtRow label={t("自动处理", "Automation")}>
            <span className="flex flex-col items-start gap-2 pt-1.5">
              <Check checked={form.provision} onChange={(v) => setForm({ ...form, provision: v })}>{t("开通服务时自动创建面板账号", "Create an account when a service is provisioned")}</Check>
              <Check checked={form.suspend} onChange={(v) => setForm({ ...form, suspend: v })}>{t("服务暂停、恢复时同步停用、恢复账号", "Suspend and un-suspend accounts with the service")}</Check>
              <span className="bt-row-hint">{t("关闭后计费系统不会再动账号，暂停和恢复都不会。恢复时按暂停前的角色还原，但管理员和分销商账号不会被计费系统停用或恢复。", "When off, billing never changes accounts. Un-suspending restores the previous role; admins and resellers are never touched.")}</span>
              <Check checked={form.terminate} onChange={(v) => setForm({ ...form, terminate: v })}>{t("服务取消时标记为已终止（不删除账号和数据）", "Mark the service terminated on cancellation (accounts and data are kept)")}</Check>
            </span>
          </BtRow>
          {config.webhook_secret && (
            <BtRow label={t("回调地址", "Webhook URL")} hint={t("填到 WHMCS 里。里面带着密钥，不要公开；再次保存设置不会改变它。", "Enter it in WHMCS. It carries a secret; saving again does not change it.")}><span className="pt-1.5"><Secret prefix={`${window.location.origin}/api/whmcs/webhook?secret=`} value={config.webhook_secret} /></span></BtRow>
          )}
          <BtRow label="">
            <span className="flex gap-2">
              <BtBtn kind="primary" disabled={!form.url.trim() || !form.ident.trim() || !form.secret || !!busy} onClick={() => { void save(); }}>{busy === "save" ? t("保存中…", "Saving…") : t("保存", "Save")}</BtBtn>
              {config.configured && <BtBtn disabled={!!busy} onClick={() => setAsk({
                title: t("取消 WHMCS 对接", "Remove WHMCS"), ok: t("取消对接", "Remove"),
                text: t("确定删除 WHMCS 设置吗？回调地址立即失效，计费系统的开通、暂停等不再同步到面板。已开通的账号和服务对应记录保留。以后重新配置会生成新的回调地址，要在 WHMCS 里重填。", "Remove the WHMCS settings? The webhook stops working at once. Accounts and service mappings are kept. Setting it up again creates a new webhook URL."),
                run: async () => {
                  await api.delete("/whmcs/config");
                  const c = await load();
                  if (c?.configured) throw new Error(t("没有删掉，请再试一次", "It was not removed; try again"));
                  return t("WHMCS 对接已取消", "WHMCS removed");
                },
              })}>{t("取消对接", "Remove")}</BtBtn>}
            </span>
          </BtRow>
        </div>
      )}
      <div className="bt-section mt-4">
        <h3 className="bt-section-title mb-3">{t("服务对应", "Service mappings")}</h3>
        {serviceError && <div className="mb-3"><BtNotice kind="error">{serviceError}</BtNotice></div>}
        <BtTable rows={services || []} columns={columns} rowKey={serviceKey} loading={services === null} empty={serviceError ? t("加载失败", "Could not load") : t("还没有通过 WHMCS 开通的服务", "No services yet")} />
      </div>
      <AskBox ask={ask} busy={busy === "ask"} act={act} onDone={() => setAsk(null)} />
    </BtCard>
  );
}

/* ── 应用迁移记录 ──────────────────────────────────── */

function Migrations() {
  const t = useT();
  const [rows, setRows] = useState<AppMigration[] | null>(null);
  const [error, setError] = useState("");
  const load = useCallback(() => api.get<{ migrations: AppMigration[] }>("/migrations/apps").then((d) => { setRows(d.migrations || []); setError(""); }).catch((err) => { setRows((old) => old || []); setError(errText(err)); }), []);
  useEffect(() => { void load(); }, [load]);
  const columns: BtColumn<AppMigration>[] = [
    { key: "name", title: t("容器", "Container"), sort: (m) => m.container_name, render: (m) => m.container_name },
    { key: "status", title: t("状态", "Status"), render: (m) => <span title={m.error_message || undefined} className={m.status === "completed" ? "text-rust-400" : m.status === "failed" ? "text-danger-500" : "text-dark-300"}>{m.status === "completed" ? t("已完成", "Completed") : m.status === "failed" ? t("失败", "Failed") : t("已登记，不会执行", "Recorded, not processed")}</span> },
    { key: "pct", title: t("进度", "Progress"), render: (m) => `${m.progress_pct}%` },
    { key: "time", title: t("登记时间", "Requested"), sort: (m) => m.started_at || "", render: (m) => localTime(m.started_at) },
  ];
  return (
    <BtCard>
      {error && <div className="mb-3"><BtNotice kind="error" onClose={() => setError("")}>{error}</BtNotice></div>}
      <div className="mb-3"><BtNotice kind="info">{t("应用在节点之间迁移的功能还没有做完：通过接口提交的迁移请求只会登记在这里，不会执行，进度一直是 0%。要把容器换到别的节点，请到目标节点上重新部署。", "Moving apps between nodes is not implemented: requests are only recorded here and stay at 0%. To move a container, redeploy it on the target node.")}</BtNotice></div>
      <BtToolbar><span className="flex-1" /><BtBtn onClick={() => { void load(); }}>{t("刷新", "Refresh")}</BtBtn></BtToolbar>
      <BtTable rows={rows || []} columns={columns} rowKey={idOf} loading={rows === null} empty={error ? t("加载失败，请刷新重试", "Could not load") : t("没有迁移记录", "No migrations")} />
    </BtCard>
  );
}

/* ── 页面 ─────────────────────────────────────────── */

const TABS = ["webhooks", "extensions", "whmcs", "migrations"];

export default function BtIntegrations() {
  const t = useT();
  const { user } = useAuth();
  const [params, setParams] = useSearchParams();
  const raw = params.get("tab") || "";
  const tab = TABS.includes(raw) ? raw : "webhooks";
  if (!user) return null;
  if (user.role !== "admin") return <Navigate to="/" replace />;
  return (
    <BtPage>
      <BtTabs active={tab} onChange={(k) => setParams(k === "webhooks" ? {} : { tab: k }, { replace: true })}
        tabs={[{ key: "webhooks", label: t("Webhook 接收", "Webhooks") }, { key: "extensions", label: t("扩展", "Extensions") }, { key: "whmcs", label: t("WHMCS 计费", "WHMCS") }, { key: "migrations", label: t("应用迁移记录", "App migrations") }]}
        right={<Link className="bt-link" to="/integrations?view=orig">{t("原版页面", "Original page")}</Link>} />
      {tab === "webhooks" && <Webhooks />}
      {tab === "extensions" && <Extensions />}
      {tab === "whmcs" && <Whmcs />}
      {tab === "migrations" && <Migrations />}
    </BtPage>
  );
}
