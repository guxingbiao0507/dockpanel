// 安全扫描：所有节点在一张表里。每台节点有两类结果：
//  · 系统风险检查（本分支，几秒）：怎么登录这台机器、哪些端口对外、登录公钥/账号/计划任务有没有变动；
//  · 完整扫描（原版，较慢）：网站文件里的恶意代码、容器漏洞、证书到期、敏感文件泄露等。
import { useState } from "react";
import { api } from "../../api";
import ConfirmDialog from "../../components/ConfirmDialog";
import { longJob } from "../requests";
import { Badge, Btn, Card, Notice, Page, errText, useLoad } from "../ui";

interface Counts { critical: number; warning: number; info: number }
interface Row {
  id: string; name: string; is_local: boolean; status: string; critical: number; warning: number; score: number | null;
  risk: (Counts & { checked_at: string; error: string }) | null;
  scan: (Counts & { id: string; status: string; at: string }) | null;
}
interface Item { key: string; severity: string; title: string; detail: string; advice: string; change?: boolean }
interface Finding { check_type: string; severity: string; title: string; description: string | null; file_path: string | null; remediation: string | null }
interface Overview { servers: Row[]; panel: Item[]; checked?: number; failed?: string[] }
interface Detail { risk: { checked_at: string; error: string; items: Item[] } | null; scan: { id: string; status: string; at: string } | null; findings: Finding[] }

const table = "w-full min-w-[52rem] text-sm [&_th]:pr-4 [&_td]:pr-4 [&_th:last-child]:pr-0 [&_td:last-child]:pr-0";
const when = (iso: string) => new Date(iso).toLocaleString("zh-CN", { hour12: false });
const KIND: Record<string, string> = {
  malware: "恶意代码", open_port: "对外端口", ssl_expiry: "证书到期", container_vuln: "容器漏洞", security_headers: "安全响应头",
  secret_leak: "敏感文件泄露", file_integrity: "文件被改动", file_change: "文件被改动", suspicious_process: "可疑进程", ssh: "SSH 配置", firewall: "防火墙",
};

function Level({ s }: { s: string }) {
  return s === "critical" ? <Badge tone="bad">严重</Badge> : s === "warning" ? <Badge tone="warn">警告</Badge> : <Badge tone="mute">提示</Badge>;
}

function Num({ n, tone }: { n: number; tone: "bad" | "warn" }) {
  return n > 0 ? <Badge tone={tone}>{n}</Badge> : <span className="text-dark-400">0</span>;
}

function ItemList({ items }: { items: Item[] }) {
  return (
    <ul className="space-y-3">
      {items.map((i) => (
        <li key={i.key} className="border border-dark-600 rounded-lg p-3 space-y-1">
          <div className="flex flex-wrap items-center gap-2"><Level s={i.severity} /><span className="text-dark-50 font-medium">{i.title}</span>{i.change && <Badge tone="mute">有变动</Badge>}</div>
          {i.detail && <p className="text-sm text-dark-200 whitespace-pre-wrap break-all" data-no-i18n>{i.detail}</p>}
          {i.advice && <p className="text-sm text-dark-300">处理建议：{i.advice}</p>}
        </li>
      ))}
    </ul>
  );
}

export default function PlusRisk() {
  const list = useLoad(() => api.get<Overview>("/plus/risk"), []);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [msg, setMsg] = useState("");
  const [open, setOpen] = useState<{ row: Row; d: Detail } | null>(null);
  const [acking, setAcking] = useState(false);

  const run = async (key: string, scan: boolean, row?: Row) => {
    setBusy(key); setError(""); setMsg("");
    try {
      const out = await longJob(api.post<Overview>("/plus/risk/check", { server: row?.id, scan }));
      list.setData(out);
      const failed = out.failed?.length ? `；${out.failed.length} 台完整扫描失败：${out.failed.join("；")}` : "";
      (out.failed?.length ? setError : setMsg)(`${scan ? "完整扫描" : "风险检查"}做完了，共 ${out.checked ?? 0} 台节点${failed}`);
    } catch (e) { setError(errText(e)); } finally { setBusy(""); }
  };
  const show = (row: Row) => api.get<Detail>(`/plus/risk/${row.id}`).then((d) => { setError(""); setOpen({ row, d }); }).catch((e) => setError(errText(e)));
  const ack = async () => {
    if (!open) return;
    setBusy("ack"); setError("");
    try {
      const d = await api.post<Detail>(`/plus/risk/${open.row.id}/ack`, {});
      setOpen({ row: open.row, d });
      setMsg(`${open.row.name}：已把现在的登录公钥、账号、计划任务和 sudo 授权确认为正常。`);
      await list.reload();
    } catch (e) { setError(errText(e)); } finally { setBusy(""); setAcking(false); }
  };

  const rows = list.data?.servers ?? [];
  const online = rows.filter((r) => r.status === "online").length;
  const total = rows.reduce((a, r) => ({ c: a.c + r.critical, w: a.w + r.warning }), { c: 0, w: 0 });
  const changed = open?.d.risk?.items.filter((i) => i.change) ?? [];

  return (
    <Page title="安全扫描" subtitle="面板每 6 小时自动对所有在线节点做一次风险检查，发现「严重」项会发告警（告警渠道在「通知」里配置）。完整扫描耗时较长，原版每周自动跑一次，也可以在这里手动跑。检查只读取，不改动节点上的任何东西。"
      actions={<>
        <Btn disabled={!!busy || online === 0} onClick={() => { void run("check", false); }}>{busy === "check" ? "正在检查…" : "检查全部节点"}</Btn>
        <Btn kind="ghost" disabled={!!busy || online === 0} onClick={() => { void run("scan", true); }}>{busy === "scan" ? "正在扫描，可能要几分钟…" : "完整扫描全部节点"}</Btn>
        <span className="text-sm text-dark-300">{rows.length} 台节点，在线 {online} 台 · 严重 {total.c} · 警告 {total.w}</span>
      </>}>
      {(error || list.error) && <Notice kind="error">{error || list.error}</Notice>}
      {msg && <Notice kind="ok">{msg}</Notice>}

      {(list.data?.panel.length ?? 0) > 0 && (
        <Card title="面板自身"><ItemList items={list.data?.panel ?? []} /></Card>
      )}

      <Card title="各节点">
        <table className={table}>
          <thead><tr className="text-left text-dark-300 border-b border-dark-600"><th className="py-2">节点</th><th>评分</th><th>严重</th><th>警告</th><th>系统风险检查</th><th>完整扫描</th><th className="text-right">操作</th></tr></thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.id} className="border-b border-dark-700">
                <td className="py-3"><span className="text-dark-50" data-no-i18n>{r.name}</span>{r.is_local && <span className="ml-2 text-xs text-dark-300">本机</span>}{r.status !== "online" && <span className="ml-2"><Badge tone="mute">{r.status === "offline" ? "离线" : "等待接入"}</Badge></span>}</td>
                <td>{r.score === null ? <span className="text-dark-400">-</span> : <Badge tone={r.score >= 90 ? "ok" : r.score >= 70 ? "warn" : "bad"}>{r.score} 分</Badge>}</td>
                <td><Num n={r.critical} tone="bad" /></td>
                <td><Num n={r.warning} tone="warn" /></td>
                <td className="text-dark-200">{r.risk ? (r.risk.error ? <span className="text-danger-400" title={r.risk.error}>没有检查成：{r.risk.error.length > 28 ? `${r.risk.error.slice(0, 28)}…` : r.risk.error}</span> : `${when(r.risk.checked_at)} · ${r.risk.critical + r.risk.warning} 项`) : "还没有检查过"}</td>
                <td className="text-dark-200">{r.scan ? (r.scan.status === "running" ? "正在扫描" : `${when(r.scan.at)} · ${r.scan.critical + r.scan.warning} 项`) : "还没有扫描过"}</td>
                <td className="text-right whitespace-nowrap space-x-3">
                  <button type="button" className="text-rust-400 hover:underline disabled:opacity-40" disabled={!r.risk && !r.scan} onClick={() => { void show(r); }}>查看</button>
                  <button type="button" className="text-rust-400 hover:underline disabled:opacity-40" disabled={!!busy || r.status !== "online"} onClick={() => { void run(`check:${r.id}`, false, r); }}>{busy === `check:${r.id}` ? "检查中" : "检查"}</button>
                  <button type="button" className="text-rust-400 hover:underline disabled:opacity-40" disabled={!!busy || r.status !== "online"} onClick={() => { void run(`scan:${r.id}`, true, r); }}>{busy === `scan:${r.id}` ? "扫描中" : "完整扫描"}</button>
                </td>
              </tr>
            ))}
            {!list.loading && rows.length === 0 && <tr><td colSpan={7} className="py-8 text-center text-dark-300">没有节点</td></tr>}
          </tbody>
        </table>
      </Card>

      {open && (
        <Card dialog={() => setOpen(null)} title={`${open.row.name} 的检查结果`} actions={<>
          {changed.length > 0 && <Btn kind="ghost" disabled={!!busy} onClick={() => setAcking(true)}>把这些变动确认为正常</Btn>}
          <Btn onClick={() => setOpen(null)}>关闭</Btn>
        </>}>
          <h3 className="text-dark-50 font-semibold">系统风险检查{open.d.risk && <span className="ml-2 text-xs font-normal text-dark-300">{when(open.d.risk.checked_at)}</span>}</h3>
          {open.d.risk?.error && <Notice kind="error">最近一次没有检查成：{open.d.risk.error}{open.d.risk.items.length > 0 && "。下面是上一次成功检查的结果。"}</Notice>}
          {!open.d.risk ? <p className="text-dark-300">还没有检查过。</p> : open.d.risk.items.length === 0 ? (!open.d.risk.error && <p className="text-dark-200">没有发现问题。</p>) : <ItemList items={open.d.risk.items} />}

          <h3 className="text-dark-50 font-semibold pt-2">完整扫描{open.d.scan && <span className="ml-2 text-xs font-normal text-dark-300">{when(open.d.scan.at)}{open.d.scan.status === "running" && " · 正在扫描"}</span>}</h3>
          {!open.d.scan ? <p className="text-dark-300">还没有扫描过。</p> : open.d.findings.length === 0 ? <p className="text-dark-200">没有发现问题。</p> : (
            <ul className="space-y-3">
              {open.d.findings.map((f, i) => (
                <li key={i} className="border border-dark-600 rounded-lg p-3 space-y-1">
                  <div className="flex flex-wrap items-center gap-2"><Level s={f.severity} /><Badge tone="mute">{KIND[f.check_type] || f.check_type}</Badge><span className="text-dark-50 font-medium">{f.title}</span></div>
                  {f.description && <p className="text-sm text-dark-200 whitespace-pre-wrap break-all">{f.description}</p>}
                  {f.file_path && <p className="text-xs font-mono text-dark-300 break-all" data-no-i18n>{f.file_path}</p>}
                  {f.remediation && <p className="text-sm text-dark-300">处理建议：{f.remediation}</p>}
                </li>
              ))}
            </ul>
          )}
        </Card>
      )}
      {acking && open && (
        <ConfirmDialog tone="warn" confirmLabel="确认为正常" onCancel={() => setAcking(false)} onConfirm={() => { void ack(); }}
          label={`把 ${open.row.name} 现在的 SSH 登录公钥、可登录账号、计划任务和 sudo 授权都当作正常状态，之后只提示相对于现在的变动。请先确认这些确实是你或面板做的改动：${changed.map((i) => i.title).join("；")}`} />
      )}
    </Page>
  );
}
