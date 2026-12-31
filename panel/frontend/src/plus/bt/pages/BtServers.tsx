// 宝塔式的「节点管理」页：节点表格、添加节点弹窗（给出安装命令）、节点详情弹窗。
// 数据和操作走原版的 /api/servers；负载均衡和 CDN 在「特色功能 → 负载均衡与 CDN」。
import { useEffect, useState } from "react";
import { Bar, Spark, isBusy, loadPct, rate, useFleetLoad, diskOf, DiskLine } from "../fleet";
import { Link, Navigate } from "react-router-dom";
import { api } from "../../../api";
import { useAuth } from "../../../context/AuthContext";
import { useServer, type Server } from "../../../context/ServerContext";
import {
  BtActions, BtBtn, BtCard, BtConfirm, BtDialog, BtNotice, BtPage, BtRow, BtSearch, BtTable, BtTabs, BtToolbar,
  errText, localTime, useT, type BtColumn,
} from "../kit";

interface Uptime { buckets: boolean[]; window_hours: number; bucket_minutes: number }
interface Ask { title: string; text: string; ok: string; done: string; run: () => Promise<unknown> }

const rowKey = (s: Server) => s.id;
const pctOf = (u?: Uptime) => (u && u.buckets.length ? (u.buckets.filter(Boolean).length / u.buckets.length) * 100 : null);

export default function BtServers() {
  const t = useT();
  const { user } = useAuth();
  const isAdmin = user?.role === "admin";
  // 节点本身的编辑、删除、测试、换令牌只有添加它的那个管理员能做（原版的规则）；别的管理员能管节点上的东西，这几个按钮不给他看
  const mine = (s: Server) => { const owner = (s as Server & { user_id?: string }).user_id; return !owner || owner === user?.id; };
  const { servers, activeServer, setActiveServerId, refreshServers, loading } = useServer();
  const [uptime, setUptime] = useState<Record<string, Uptime>>({});
  const [search, setSearch] = useState("");
  const [error, setError] = useState("");
  const [ok, setOk] = useState("");
  const [busy, setBusy] = useState("");
  const [form, setForm] = useState<{ id: string | null; name: string; ip: string; url: string } | null>(null);
  const [script, setScript] = useState<{ name: string; text: string } | null>(null);
  const [copied, setCopied] = useState(false);
  const [detailId, setDetailId] = useState<string | null>(null);
  const [ask, setAsk] = useState<Ask | null>(null);

  const fleet = useFleetLoad(isAdmin);
  const ids = servers.map((s) => s.id).join(",");
  useEffect(() => {
    if (!isAdmin || !ids) return;
    let gone = false;
    for (const id of ids.split(",")) {
      api.get<Uptime>(`/servers/${id}/uptime`).then((u) => { if (!gone) setUptime((old) => ({ ...old, [id]: u })); }).catch(() => {});
    }
    return () => { gone = true; };
  }, [isAdmin, ids]);

  if (!user) return null;
  if (!isAdmin) return <Navigate to="/" replace />;

  const act = async (key: string, fn: () => Promise<string | void>, done = "") => {
    setBusy(key);
    setError("");
    setOk("");
    try {
      setOk((await fn()) || done);
      await refreshServers();
      return true;
    } catch (err) {
      setError(errText(err));
      return false;
    } finally {
      setBusy("");
    }
  };
  const test = (s: Server) => act(`test:${s.id}`, async () => {
    const r = await api.post<{ version: string }>(`/servers/${s.id}/test`);
    return t(`${s.name} 连接正常，节点代理版本 ${r.version}`, `${s.name} is online, agent ${r.version}`);
  });
  const rejoin = (s: Server) => act(`rejoin:${s.id}`, async () => {
    const r = await api.post<{ install_script: string }>(`/plus/servers/${s.id}/rejoin`, {});
    setCopied(false);
    setDetailId(null);
    setScript({ name: s.name, text: r.install_script });
    return t(`已生成 ${s.name} 的接入命令`, `Join command for ${s.name} is ready`);
  });
  const save = async () => {
    if (!form) return;
    const f = form;
    await act("save", async () => {
      if (f.id) {
        await api.put(`/servers/${f.id}`, { name: f.name.trim() || undefined, ip_address: f.ip.trim() || undefined, agent_url: f.url.trim() || undefined });
        setForm(null);
        return t("节点已保存", "Node saved");
      }
      const r = await api.post<{ install_script: string }>("/servers", { name: f.name.trim(), ip_address: f.ip.trim() || undefined });
      setCopied(false);
      setScript({ name: f.name.trim(), text: r.install_script });
      setForm(null);
      return t(`节点 ${f.name.trim()} 已添加，等它装好代理后就会上线`, `${f.name.trim()} added; it comes online once the agent is installed`);
    });
  };

  const status = (s: Server) => (s.status === "online" ? <span className="bt-state on">● {t("在线", "Online")}</span> : s.status === "offline" ? <span className="bt-state off">● {t("离线", "Offline")}</span> : <span className="text-dark-300">● {t("等待接入", "Pending")}</span>);
  const up = (n: number | null) => (n ? t(`${Math.floor(n / 86400)} 天 ${Math.floor((n % 86400) / 3600)} 小时`, `${Math.floor(n / 86400)}d ${Math.floor((n % 86400) / 3600)}h`) : "-");
  const memPct = (s: Server) => (s.mem_used_mb !== null && s.ram_mb ? (s.mem_used_mb / s.ram_mb) * 100 : null);

  const columns: BtColumn<Server>[] = [
    {
      key: "name", title: t("节点名称", "Node"), sort: (s) => s.name,
      render: (s) => (
        <span className="inline-flex flex-col leading-5">
          <span className="inline-flex items-center gap-2">
            <button type="button" className="bt-link font-medium" onClick={() => setDetailId(s.id)}>{s.name}</button>
            {s.is_local && <span className="bt-tag">{t("本机", "Local")}</span>}
            {s.id === activeServer?.id && servers.length > 1 && <span className="bt-tag">{t("当前管理", "Active")}</span>}
          </span>
          <span className="font-mono text-xs text-dark-300">{s.ip_address || (s.is_local ? "127.0.0.1" : "-")}</span>
        </span>
      ),
    },
    { key: "status", title: t("状态", "Status"), sort: (s) => s.status, render: (s) => <span title={t(`最近心跳：${localTime(s.last_seen_at)}`, `Last seen: ${localTime(s.last_seen_at)}`)}>{status(s)}{s.status === "offline" && s.last_seen_at && <span className="block text-xs text-dark-300">{localTime(s.last_seen_at)}</span>}</span> },
    {
      key: "load", title: t("负载", "Load"), sort: (s) => loadPct(fleet.nodes[s.id]) ?? -1,
      render: (s) => { const n = fleet.nodes[s.id]; const p = loadPct(n); return p === null || !n ? <span className="text-dark-300">-</span> : <span title={t(`1 / 5 / 15 分钟：${n.load1?.toFixed(2)} / ${n.load5?.toFixed(2)} / ${n.load15?.toFixed(2)}`, `1 / 5 / 15 min: ${n.load1?.toFixed(2)} / ${n.load5?.toFixed(2)} / ${n.load15?.toFixed(2)}`)}><Bar pct={p} text={(n.load1 ?? 0).toFixed(2)} /></span>; },
    },
    {
      key: "cpu", title: "CPU", sort: (s) => fleet.nodes[s.id]?.cpu_pct ?? s.cpu_usage ?? -1,
      render: (s) => { const n = fleet.nodes[s.id]; const cores = n?.cpu_cores ?? s.cpu_cores; const pct = s.status === "online" ? n?.cpu_pct ?? s.cpu_usage : null; return <span title={cores ? t(`${cores} 核`, `${cores} cores`) : undefined}><Bar pct={pct} text={pct !== null && pct !== undefined ? `${pct.toFixed(0)}%` : cores ? t(`${cores} 核`, `${cores} cores`) : "-"} /></span>; },
    },
    { key: "spark", title: t("近 1 小时", "Last hour"), render: (s) => <Spark values={fleet.nodes[s.id]?.spark ?? []} label={t(`${s.name} 最近 1 小时 CPU`, `${s.name} CPU, last hour`)} /> },
    {
      key: "mem", title: t("内存", "Memory"), sort: (s) => fleet.nodes[s.id]?.mem_pct ?? memPct(s) ?? -1,
      render: (s) => { const n = fleet.nodes[s.id]; const total = n?.mem_total_mb ?? s.ram_mb; const used = n?.mem_used_mb ?? s.mem_used_mb; const pct = s.status === "online" ? n?.mem_pct ?? memPct(s) : null; return <span title={total ? `${used !== null && used !== undefined ? `${(used / 1024).toFixed(1)} / ` : ""}${(total / 1024).toFixed(1)} GB` : undefined}><Bar pct={pct} text={pct !== null && pct !== undefined ? `${pct.toFixed(0)}%` : total ? `${(total / 1024).toFixed(1)} GB` : "-"} /></span>; },
    },
    {
      key: "disk", title: t("磁盘", "Disk"), sort: (s) => diskOf(fleet.nodes[s.id]).pct ?? -1,
      render: (s) => { const d = diskOf(fleet.nodes[s.id]); const pct = s.status === "online" ? d.pct : null; return <span title={d.title}><Bar pct={pct} text={pct !== null && pct !== undefined ? `${pct.toFixed(0)}%${d.mount !== "/" ? ` ${d.mount}` : ""}` : "-"} /></span>; },
    },
    {
      key: "net", title: t("流量", "Traffic"), sort: (s) => (fleet.nodes[s.id]?.rx_rate ?? -1) + (fleet.nodes[s.id]?.tx_rate ?? 0),
      render: (s) => { const n = fleet.nodes[s.id]; return n?.live ? <span className="inline-flex flex-col font-mono text-xs leading-4"><span>↓ {rate(n.rx_rate)}</span><span>↑ {rate(n.tx_rate)}</span></span> : <span className="text-dark-300">-</span>; },
    },
    {
      key: "ops", title: t("操作", "Actions"), align: "right",
      render: (s) => <BtActions actions={[
        ...(servers.length > 1 && s.id !== activeServer?.id ? [{ label: t("管理", "Manage"), title: t("切换到这个节点，之后各页面显示的都是它", "Switch the panel to this node"), onClick: () => { setActiveServerId(s.id); window.location.href = "/"; } }] : []),
        { label: t("详情", "Details"), onClick: () => setDetailId(s.id) },
        ...(s.status === "online" ? [{ label: t("终端", "Terminal"), title: t("经面板打开这台节点的 root 终端，会话会被记录", "Open a root shell on this node through the panel; the session is recorded"), onClick: () => { window.location.href = `/terminal?node=${s.id}`; } }] : []),
        ...(s.is_local || !mine(s) ? [] : [
          { label: busy === `test:${s.id}` ? t("测试中", "Testing") : t("测试", "Test"), disabled: !!busy, onClick: () => { void test(s); } },
          { label: t("编辑", "Edit"), onClick: () => { setError(""); setForm({ id: s.id, name: s.name, ip: s.ip_address || "", url: s.agent_url || "" }); } },
          { label: t("删除", "Delete"), danger: true, onClick: () => setAsk({
            title: t("删除节点", "Delete node"), ok: t("删除", "Delete"), done: t(`节点 ${s.name} 已删除`, `${s.name} deleted`),
            text: t(`确定删除节点「${s.name}」吗？面板里属于它的网站、数据库、应用、备份等记录会一起删除，不能恢复。如果只是节点连不上、想重新接入，请不要删除，到「详情」里获取接入命令。那台服务器上的文件和正在运行的服务不会被动到，节点代理也要你自己去卸载。`, `Delete ${s.name}? The panel's records of its sites, databases, apps and backups are removed for good. To reconnect a node, do not delete it: get its join command under Details. Files and services on that server are left alone.`),
            run: () => api.delete(`/servers/${s.id}`),
          }) },
        ]),
      ]} />,
    },
  ];

  const q = search.trim().toLowerCase();
  const rows = servers.filter((s) => !q || s.name.toLowerCase().includes(q) || (s.ip_address || "").includes(q));
  const d = servers.find((s) => s.id === detailId);
  const du = d ? uptime[d.id] : undefined;
  const notices = (
    <>
      {error && <div className="mb-3"><BtNotice kind="error" onClose={() => setError("")}>{error}</BtNotice></div>}
      {ok && <div className="mb-3"><BtNotice kind="ok" onClose={() => setOk("")}>{ok}</BtNotice></div>}
    </>
  );

  return (
    <BtPage>
      <BtTabs tabs={[{ key: "nodes", label: t("节点列表", "Nodes"), count: servers.length }]} active="nodes" onChange={() => {}}
        right={<><Link className="bt-link" to="/plus/risk">{t("安全扫描", "Security scan")}</Link><Link className="bt-link" to="/plus/term-audit">{t("终端审计", "Terminal audit")}</Link><Link className="bt-link" to="/plus/edge">{t("负载均衡与 CDN", "Load balancing & CDN")}</Link><Link className="bt-link" to="/servers?view=orig">{t("原版页面", "Original page")}</Link></>} />
      <BtCard>
        {!form && !d && notices}
        <dl className="bt-kv mb-4">
          <div><dt>{t("节点总数", "Nodes")}</dt><dd>{servers.length}</dd></div>
          <div><dt>{t("在线", "Online")}</dt><dd className="text-rust-400">{servers.filter((s) => s.status === "online").length}</dd></div>
          <div><dt>{t("离线", "Offline")}</dt><dd className={servers.some((s) => s.status === "offline") ? "text-danger-500" : undefined}>{servers.filter((s) => s.status === "offline").length}</dd></div>
          <div><dt title={t("负载、CPU、内存、磁盘任何一项达到 90%", "Load, CPU, memory or disk at 90% or more")}>{t("吃紧", "Under pressure")}</dt><dd className={fleet.list.some(isBusy) ? "text-danger-500" : undefined}>{fleet.list.filter(isBusy).length}</dd></div>
          <div><dt>{t("CPU 总核数", "CPU cores")}</dt><dd>{servers.reduce((n, s) => n + (s.cpu_cores || 0), 0)}</dd></div>
        </dl>
        <BtToolbar>
          <BtBtn kind="primary" onClick={() => { setError(""); setForm({ id: null, name: "", ip: "", url: "" }); }}>{t("添加节点", "Add node")}</BtBtn>
          <span className="flex-1" />
          <BtSearch value={search} onChange={setSearch} placeholder={t("请输入节点名称或 IP", "Search nodes")} />
          <BtBtn disabled={busy === "refresh"} onClick={() => { void act("refresh", async () => {}); }}>{t("刷新", "Refresh")}</BtBtn>
        </BtToolbar>
        <div className="bt-dense"><BtTable rows={rows} columns={columns} rowKey={rowKey} loading={loading} empty={t("没有节点", "No nodes")} /></div>
        {isAdmin && <DiskLine />}
        <ul className="bt-tips mt-3">
          <li>{t("添加节点后会给出一条安装命令，到那台服务器上以 root 执行，装好后节点会自动上线。", "Adding a node gives you an install command to run as root on that server; it then comes online by itself.")}</li>
          <li>{t("节点代理默认用 9443 端口，防火墙和云厂商的安全组要放行面板到节点的访问。", "The agent listens on port 9443 by default; allow the panel through firewalls and security groups.")}</li>
        </ul>
      </BtCard>

      {form && (
        <BtDialog title={form.id ? t("编辑节点", "Edit node") : t("添加节点", "Add node")} width={560} onClose={() => setForm(null)}
          footer={<><BtBtn onClick={() => setForm(null)}>{t("取消", "Cancel")}</BtBtn><BtBtn kind="primary" disabled={!form.name.trim() || busy === "save"} onClick={() => { void save(); }}>{busy === "save" ? t("保存中…", "Saving…") : t("确定", "OK")}</BtBtn></>}>
          {error && <div className="mb-4"><BtNotice kind="error">{error}</BtNotice></div>}
          <BtRow label={t("节点名称", "Name")} required><input className="bt-input" autoFocus value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} /></BtRow>
          <BtRow label={t("IP 地址", "IP address")} hint={form.id ? undefined : t("可以先不填，节点上线时会自动登记。", "Optional; registered when the node comes online.")}><input className="bt-input font-mono" value={form.ip} onChange={(e) => setForm({ ...form, ip: e.target.value })} placeholder="203.0.113.10" /></BtRow>
          {form.id && <BtRow label={t("代理地址", "Agent URL")} hint={t("面板访问节点代理用的地址。", "How the panel reaches the agent.")}><input className="bt-input font-mono" value={form.url} onChange={(e) => setForm({ ...form, url: e.target.value })} placeholder="https://203.0.113.10:9443" /></BtRow>}
        </BtDialog>
      )}

      {script && (
        <BtDialog title={t(`安装节点代理：${script.name}`, `Install the agent: ${script.name}`)} width={760} onClose={() => setScript(null)}
          footer={
            <>
              <BtBtn onClick={() => setScript(null)}>{t("关闭", "Close")}</BtBtn>
              <BtBtn kind="primary" onClick={() => { navigator.clipboard.writeText(script.text).then(() => { setCopied(true); setError(""); }).catch((e) => { setCopied(false); setError(errText(e)); }); }}>{copied ? t("已复制", "Copied") : t("复制命令", "Copy")}</BtBtn>
            </>
          }>
          {error && <div className="mb-3"><BtNotice kind="error" onClose={() => setError("")}>{error}</BtNotice></div>}
          <p className="mb-3">{t("在那台服务器上用 root 执行下面的命令，装好后回来点「测试」：", "Run this as root on that server, then come back and press Test:")}</p>
          <pre className="bt-pre" style={{ whiteSpace: "pre-wrap", wordBreak: "break-all" }}>{script.text}</pre>
          {script.text.includes("PANEL-ADDRESS") && <div className="mt-3"><BtNotice kind="info">{t("你现在用的地址节点访问不到。请把命令里两处 PANEL-ADDRESS 换成节点能访问的面板地址（带端口），或者用那个地址打开面板再获取一次。", "Nodes cannot reach the address you are using. Replace both PANEL-ADDRESS with one they can reach (with its port), or open the panel by that address and get the command again.")}</BtNotice></div>}
          <ul className="bt-tips mt-3"><li>{t("命令里带着这个节点的接入令牌，不要发到公开的地方。以后需要时，可以在节点详情里重新获取。", "The command carries this node's token; keep it private. You can get it again under the node's details.")}</li></ul>
        </BtDialog>
      )}

      {d && (
        <BtDialog title={t(`节点详情：${d.name}`, `Node: ${d.name}`)} width={760} onClose={() => setDetailId(null)}>
          {notices}
          <dl className="bt-kv mb-4">
            <div><dt>{t("状态", "Status")}</dt><dd>{status(d)}</dd></div>
            <div><dt>{t("已运行", "Uptime")}</dt><dd>{up(d.uptime_secs)}</dd></div>
            <div><dt>{t("磁盘", "Disk")}</dt><dd>{d.disk_gb ? `${d.disk_gb} GB` : "-"}</dd></div>
            <div><dt>{t("代理版本", "Agent")}</dt><dd>{d.agent_version || "-"}</dd></div>
          </dl>
          <BtRow label={t("操作系统", "System")}><span className="pt-1.5">{d.os_info || "-"}</span></BtRow>
          <BtRow label={t("添加时间", "Added")}><span className="pt-1.5">{localTime(d.created_at)}</span></BtRow>
          {du && (
            <BtRow label={t("在线情况", "Uptime")} hint={t(`最近 ${du.window_hours} 小时在线率 ${pctOf(du)?.toFixed(1) ?? "-"}%，每格 ${du.bucket_minutes} 分钟；灰色表示那段时间没有收到心跳。`, `${pctOf(du)?.toFixed(1) ?? "-"}% over the last ${du.window_hours}h, ${du.bucket_minutes} min each; grey means no heartbeat.`)}>
              <span className="bt-uptime" role="img" aria-label={`${pctOf(du)?.toFixed(1)}%`}>
                {du.buckets.map((on, i) => <span key={i} className={on ? "on" : undefined} title={t(`${(du.buckets.length - i) * du.bucket_minutes} 分钟前：${on ? "在线" : "没有数据"}`, `${(du.buckets.length - i) * du.bucket_minutes} min ago: ${on ? "online" : "no data"}`)} />)}
              </span>
            </BtRow>
          )}
          {!mine(d) && <div className="mb-2"><BtNotice kind="info">{t("这个节点是另一位管理员添加的：你可以管理它上面的网站、数据库和终端，节点本身的编辑、删除、重新接入和更换令牌由添加它的管理员操作。", "Another administrator added this node: you can manage what runs on it; editing, deleting, re-joining and rotating its token are for the administrator who added it.")}</BtNotice></div>}
          {!d.is_local && mine(d) && (
            <BtRow label={t("TLS 证书指纹", "TLS pin")} hint={t("节点第一次接入时记下，之后证书对不上就拒绝连接。只有节点正常更换了证书才需要重新登记。", "Recorded on first contact; later mismatches are refused. Reset only after a legitimate certificate change.")}>
              <span className="font-mono break-all pt-1.5">{d.cert_fingerprint || t("还没有登记", "Not recorded yet")}</span>
              <span><BtBtn onClick={() => setAsk({
                title: t("重新登记证书指纹", "Reset TLS pin"), ok: t("重新登记", "Reset"), done: t("指纹已清除，节点下次心跳时重新登记", "Pin cleared; recorded again at the next check-in"),
                text: t(`确定清除「${d.name}」的证书指纹吗？下一次心跳时面板会信任它看到的证书。如果你没有给节点换过证书，指纹却对不上，那可能是有人在中间冒充，不要清除。`, `Clear the pin of ${d.name}? The next certificate seen will be trusted. If you did not change it, a mismatch may mean interception.`),
                run: () => api.post(`/servers/${d.id}/rotate-cert-pin`),
              })}>{t("重新登记", "Reset pin")}</BtBtn></span>
            </BtRow>
          )}
          {!d.is_local && mine(d) && (
            <BtRow label={t("接入命令", "Join command")} hint={t("节点一直连不上、服务器重装过、面板换了地址或证书时，到节点上重新执行一次。网站等记录都保留。", "Run it again on the node when it cannot connect, was reinstalled, or the panel's address or certificate changed. All records are kept.")}>
              <span><BtBtn disabled={!!busy} onClick={() => { void rejoin(d); }}>{busy === `rejoin:${d.id}` ? t("获取中…", "Loading…") : t("获取命令", "Get command")}</BtBtn></span>
            </BtRow>
          )}
          {mine(d) && <BtRow label={t("接入令牌", "Agent token")} hint={t("面板和节点代理之间的凭据，怀疑泄露时更换。", "The credential between panel and agent; rotate it if it may have leaked.")}>
            <span><BtBtn onClick={() => setAsk({
              title: t("更换接入令牌", "Rotate agent token"), ok: t("更换", "Rotate"), done: t("令牌已更换，面板已经在用新的", "Token rotated; the panel already uses the new one"),
              text: t(`确定更换「${d.name}」的接入令牌吗？旧令牌立即失效。节点连不上时更换会失败，什么都不会变。`, `Rotate the token of ${d.name}? The old one stops working at once. If the node is unreachable nothing changes.`),
              run: () => api.post(`/servers/${d.id}/rotate-token`),
            })}>{t("更换令牌", "Rotate token")}</BtBtn></span>
          </BtRow>}
        </BtDialog>
      )}

      {ask && (
        <BtConfirm title={ask.title} danger busy={busy === "ask"} okText={ask.ok} onCancel={() => setAsk(null)}
          onOk={async () => {
            const a = ask;
            await act("ask", async () => { await a.run(); }, a.done);
            setAsk(null);
          }}>
          <p>{ask.text}</p>
        </BtConfirm>
      )}
    </BtPage>
  );
}
