// 推送服务：给脚本、定时任务、CI 或设备一个地址，一个 HTTP 请求就把消息发到「通知设置」里配好的所有渠道，
// 同时出现在面板右上角的通知里。地址里的密钥只在创建时显示一次，面板只存它的摘要。
import { useState } from "react";
import { Link } from "react-router-dom";
import { api } from "../../api";
import { Badge, Btn, Card, Field, Notice, Page, errText, inputCls, useLoad } from "../ui";

interface Key { id: string; name: string; hint: string; enabled: boolean; used_count: number; last_used_at: string | null; created_at: string }
interface Keys { keys: Key[]; channels: string[]; per_minute: number }
interface Sent { key: string; title: string; level: string; channels: number; sent_at: string }

const when = (iso: string | null) => (iso ? new Date(iso).toLocaleString("zh-CN", { hour12: false }) : "-");
const table = "w-full text-sm";
const th = "text-left font-medium px-3 py-2 border-b border-dark-600 text-dark-200 whitespace-nowrap";
const td = "px-3 py-2 border-b border-dark-700 align-top";
const pre = "text-xs font-mono p-3 rounded bg-dark-900/40 border border-dark-600 overflow-x-auto whitespace-pre-wrap break-all";
const LEVEL: Record<string, { text: string; tone: "ok" | "bad" | "warn" | "mute" }> = { info: { text: "普通", tone: "mute" }, warning: { text: "警告", tone: "warn" }, critical: { text: "严重", tone: "bad" } };

export default function PlusPush() {
  const keys = useLoad(() => api.get<Keys>("/plus/push/keys"), []);
  const log = useLoad(() => api.get<{ log: Sent[] }>("/plus/push/log"), []);
  const [name, setName] = useState("");
  const [fresh, setFresh] = useState<{ name: string; url: string } | null>(null);
  const [error, setError] = useState("");
  const [msg, setMsg] = useState("");
  const [busy, setBusy] = useState(false);
  const run = async (fn: () => Promise<unknown>, done: string) => {
    setBusy(true); setError(""); setMsg("");
    try { await fn(); if (done) setMsg(done); await keys.reload(); await log.reload(); } catch (e) { setError(errText(e)); } finally { setBusy(false); }
  };
  const create = () => run(async () => {
    const r = await api.post<{ name: string; token: string }>("/plus/push/keys", { name: name.trim() });
    setFresh({ name: r.name, url: `${window.location.origin}/api/plus/push/send/${r.token}` });
    setName("");
  }, "");
  const test = () => fresh && run(async () => {
    const r = await fetch(fresh.url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ title: "推送测试", content: `这是推送地址「${fresh.name}」的一条测试消息。` }) });
    const j = await r.json().catch(() => ({})) as { channels?: number; error?: string; message?: string };
    if (!r.ok) throw new Error(j.error || j.message || `HTTP ${r.status}`);
    setMsg(j.channels ? `测试消息已发出，送往 ${j.channels} 个通知渠道，也会出现在面板的通知里。` : "测试消息已收到，只出现在面板的通知里：还没有配置任何通知渠道。");
  }, "");
  const k = keys.data;
  return (
    <Page title="推送服务" subtitle="一个 HTTP 请求，把脚本、定时任务或设备的消息发到已配置的通知渠道。">
      {(error || keys.error) && <Notice kind="error">{error || keys.error}</Notice>}
      {msg && <Notice kind="ok">{msg}</Notice>}
      {k && k.channels.length === 0 && <Notice kind="info">还没有配置通知渠道，推送的消息只会出现在面板的通知里。到 <Link className="underline" to="/settings">面板设置 → 通知设置</Link> 配置邮件或群机器人。</Notice>}

      {fresh && (
        <Card title={`推送地址「${fresh.name}」已创建`} hint="这个地址只显示这一次，请现在复制保存。丢了就删掉重建。" actions={<><Btn kind="ghost" disabled={busy} onClick={() => { void test(); }}>发一条测试</Btn><Btn kind="ghost" onClick={() => setFresh(null)}>我已保存</Btn></>}>
          <pre className={pre}>{fresh.url}</pre>
          <div className="text-sm text-dark-200 mt-3 mb-1">在脚本里这样用：</div>
          <pre className={pre}>{`curl -fsS -X POST '${fresh.url}' \\\n  -H 'Content-Type: application/json' \\\n  -d '{"title":"备份完成","content":"用时 3 分钟","level":"info"}'`}</pre>
          <div className="text-sm text-dark-200 mt-3 mb-1">不方便发 JSON 的地方（例如路由器、简单的监控脚本），直接请求网址也可以：</div>
          <pre className={pre}>{`curl -fsS '${fresh.url}?title=磁盘告警&content=/data+已用+95%25&level=warning'`}</pre>
        </Card>
      )}

      <Card title="推送地址" hint={k ? `每个地址每分钟最多 ${k.per_minute} 条。当前会送往：${k.channels.length ? k.channels.join("、") : "仅面板通知"}。` : undefined}>
        <div className="flex flex-wrap items-end gap-2 mb-4">
          <div style={{ flex: "1 1 260px", maxWidth: 360 }}><Field label="新建一个地址" hint="起个能看出用途的名字，例如“数据库备份脚本”。一个用途一个地址，泄露了只需要停掉那一个。"><input className={inputCls} value={name} maxLength={60} onChange={(e) => setName(e.target.value)} placeholder="名称" /></Field></div>
          <Btn disabled={busy || !name.trim()} onClick={() => { void create(); }}>创建</Btn>
        </div>
        {k && k.keys.length === 0 ? <div className="text-sm text-dark-300">还没有推送地址。</div> : (
          <div className="overflow-x-auto"><table className={table}>
            <thead><tr><th className={th}>名称</th><th className={th}>密钥结尾</th><th className={th}>状态</th><th className={th}>已推送</th><th className={th}>最近一次</th><th className={th}>创建时间</th><th className={th} style={{ textAlign: "right" }}>操作</th></tr></thead>
            <tbody>{(k?.keys ?? []).map((x) => (
              <tr key={x.id}>
                <td className={td}>{x.name}</td>
                <td className={`${td} font-mono`}>…{x.hint}</td>
                <td className={td}>{x.enabled ? <Badge tone="ok">启用</Badge> : <Badge tone="mute">已停用</Badge>}</td>
                <td className={td}>{x.used_count}</td>
                <td className={td}>{when(x.last_used_at)}</td>
                <td className={td}>{when(x.created_at)}</td>
                <td className={td} style={{ textAlign: "right", whiteSpace: "nowrap" }}>
                  <Btn kind="ghost" disabled={busy} onClick={() => { void run(() => api.put(`/plus/push/keys/${x.id}`, { enabled: !x.enabled }), x.enabled ? `「${x.name}」已停用，用它推送会被拒绝` : `「${x.name}」已启用`); }}>{x.enabled ? "停用" : "启用"}</Btn>{" "}
                  <Btn kind="danger" disabled={busy} onClick={() => { if (window.confirm(`确定删除推送地址「${x.name}」吗？还在用它的脚本会推送失败，它的推送记录也会一起删除。`)) void run(() => api.delete(`/plus/push/keys/${x.id}`), `「${x.name}」已删除`); }}>删除</Btn>
                </td>
              </tr>
            ))}</tbody>
          </table></div>
        )}
      </Card>

      <Card title="最近的推送" hint="每个地址保留最近 200 条；这里显示最新的 100 条。" actions={<Btn kind="ghost" onClick={() => { void log.reload(); }}>刷新</Btn>}>
        {(log.data?.log ?? []).length === 0 ? <div className="text-sm text-dark-300">还没有推送记录。</div> : (
          <div className="overflow-x-auto"><table className={table}>
            <thead><tr><th className={th}>时间</th><th className={th}>地址</th><th className={th}>级别</th><th className={th}>标题</th><th className={th}>送往渠道</th></tr></thead>
            <tbody>{(log.data?.log ?? []).map((x, i) => (
              <tr key={i}><td className={`${td} whitespace-nowrap`}>{when(x.sent_at)}</td><td className={td}>{x.key}</td><td className={td}><Badge tone={(LEVEL[x.level] ?? LEVEL.info).tone}>{(LEVEL[x.level] ?? LEVEL.info).text}</Badge></td><td className={td}>{x.title}</td><td className={td}>{x.channels ? `${x.channels} 个` : "仅面板通知"}</td></tr>
            ))}</tbody>
          </table></div>
        )}
      </Card>

      <Card title="说明">
        <ul className="text-sm text-dark-200 list-disc pl-5 space-y-1">
          <li>参数：<code>title</code> 标题、<code>content</code> 正文（也认 <code>body</code>、<code>message</code>、<code>text</code>）、<code>level</code> 级别（<code>info</code> / <code>warning</code> / <code>critical</code>，不填是 info）。标题和正文至少要有一个。</li>
          <li>消息走的是「通知设置」里已经配好的渠道：邮件、Slack、Discord、PagerDuty，以及 Webhook（飞书、钉钉、企业微信的群机器人地址填在这里）。</li>
          <li>地址本身就是凭据，拿到它的人只能发消息，不能读取或修改面板里的任何东西。怀疑泄露时停用或删除它。</li>
          <li>电话和短信需要另外的付费通道，这里不提供；可以把支持电话通知的服务的 Webhook 地址填到通知设置里。</li>
        </ul>
      </Card>
    </Page>
  );
}
