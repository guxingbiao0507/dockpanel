// 宝塔式的「安全」页：系统防火墙（端口规则）、SSH 管理、入侵防御（fail2ban）、登录日志。
// 数据和操作走原版的 /api/security 接口；安全扫描、紧急锁定、审计日志等留在原版页面。
import { useCallback, useEffect, useState } from "react";
import { Link, Navigate } from "react-router-dom";
import { api } from "../../../api";
import { useAuth } from "../../../context/AuthContext";
import { BtBtn, BtCard, BtConfirm, BtDialog, BtNotice, BtPage, BtRow, BtState, BtTabs, BtToolbar, errText, localTime, useT } from "../kit";

interface Overview { firewall_active: boolean; firewall_rules_count: number; fail2ban_running: boolean; fail2ban_banned_total: number; ssh_port: number; ssh_password_auth: boolean; ssh_root_login: boolean; ssl_certs_count: number }
interface Rule { number: number; to: string; action: string; from: string }
interface Firewall { active: boolean; default_policy: string; rules: Rule[] }
interface Fail2ban { running: boolean; jails: { name: string; banned_count: number }[] }
interface PanelLogin { time: string; action: string; success: boolean; user: string; ip: string | null }
interface SshLogin { time: string; user: string; ip: string; method: string; success: boolean; server_name?: string }
interface Audit { panel: PanelLogin[]; ssh: SshLogin[]; ssh_partial?: boolean; panel_query_failed?: boolean }

interface Ask { title: string; text: string; ok: string; run: () => Promise<unknown>; done: string }

export default function BtSecurity() {
  const t = useT();
  const { user } = useAuth();
  const [tab, setTab] = useState("firewall");
  const [ov, setOv] = useState<Overview | null>(null);
  const [fw, setFw] = useState<Firewall | null>(null);
  const [fb, setFb] = useState<Fail2ban | null>(null);
  const [audit, setAudit] = useState<Audit | null>(null);
  const [auditErr, setAuditErr] = useState("");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [ok, setOk] = useState("");
  const [busy, setBusy] = useState(false);
  const [ask, setAsk] = useState<Ask | null>(null);
  const [adding, setAdding] = useState(false);
  const [rule, setRule] = useState({ port: "", proto: "tcp", action: "allow", from: "" });
  const [sshPort, setSshPort] = useState("");
  const [jail, setJail] = useState("");
  const [banned, setBanned] = useState<string[] | null>(null);
  const [banIp, setBanIp] = useState("");

  const load = useCallback(async () => {
    const [a, b, c] = await Promise.all([
      api.get<Overview>("/security/overview").catch(() => null),
      api.get<Firewall>("/security/firewall").catch(() => null),
      api.get<Fail2ban>("/security/fail2ban").catch(() => null),
    ]);
    setOv(a);
    setFw(b);
    setFb(c);
    setLoading(false);
  }, []);
  const loadBanned = useCallback((name: string) => {
    setJail(name);
    setBanned(null);
    api.get<{ ips: string[] }>(`/security/fail2ban/${name}/banned`).then((d) => setBanned(d.ips || [])).catch(() => setBanned([]));
  }, []);
  const loadAudit = useCallback(() => {
    setAudit(null);
    api.get<Audit>("/security/login-audit").then((d) => { setAudit(d); setAuditErr(""); }).catch((e) => { setAudit({ panel: [], ssh: [] }); setAuditErr(errText(e)); });
  }, []);
  useEffect(() => {
    void load();
  }, [load]);
  useEffect(() => {
    if (tab === "logins" && audit === null) loadAudit();
    if (tab === "f2b" && !jail && fb?.jails.length) loadBanned(fb.jails[0].name);
  }, [tab, audit, loadAudit, jail, fb, loadBanned]);

  const act = async (fn: () => Promise<unknown>, done: string) => {
    setBusy(true);
    setError("");
    setOk("");
    try {
      await fn();
      setOk(done);
      await load();
      return true;
    } catch (err) {
      setError(errText(err));
      return false;
    } finally {
      setBusy(false);
    }
  };

  if (user?.role !== "admin") return <Navigate to="/" replace />;

  const yes = t("已开启", "On");
  const no = t("已关闭", "Off");
  const actionName = (a: string) => (/allow/i.test(a) ? t("放行", "Allow") : /deny|reject/i.test(a) ? t("拒绝", "Deny") : /limit/i.test(a) ? t("限速", "Limit") : a);
  const empty = (cols: number, wait: boolean, text: string) => <tr><td colSpan={cols}><div className="bt-empty">{wait ? t("加载中…", "Loading…") : text}</div></td></tr>;

  return (
    <BtPage>
      <BtTabs
        tabs={[
          { key: "firewall", label: t("系统防火墙", "Firewall"), count: fw?.rules.length },
          { key: "ssh", label: t("SSH 管理", "SSH") },
          { key: "f2b", label: t("入侵防御", "Fail2ban"), count: ov?.fail2ban_banned_total || undefined },
          { key: "logins", label: t("登录日志", "Logins") },
        ]}
        active={tab}
        onChange={setTab}
        right={<><Link className="bt-link" to="/plus/risk" title={t("所有节点的风险检查和完整扫描", "Risk checks and scans of every node")}>{t("安全扫描", "Security scan")}</Link><Link className="bt-link" to="/plus/term-audit" title={t("谁连过哪台节点的终端、敲了什么、录像回放", "Terminal sessions, commands and replay")}>{t("终端审计", "Terminal audit")}</Link><Link className="bt-link" to="/security?view=orig" title={t("紧急锁定、审计日志、诊断、审批", "Lockdown, audit log, diagnostics, approvals")}>{t("紧急锁定与高级功能", "Lockdown & advanced")}</Link></>}
      />
      <BtCard>
        {error && <div className="mb-3"><BtNotice kind="error" onClose={() => setError("")}>{error}</BtNotice></div>}
        {ok && <div className="mb-3"><BtNotice kind="ok" onClose={() => setOk("")}>{ok}</BtNotice></div>}

        <dl className="bt-kv mb-4">
          <div><dt>{t("防火墙", "Firewall")}</dt><dd className={ov?.firewall_active ? "!text-rust-400" : "!text-danger-500"}>{ov ? (ov.firewall_active ? yes : t("未开启", "Inactive")) : "-"}</dd></div>
          <div><dt>{t("端口规则", "Rules")}</dt><dd>{ov ? ov.firewall_rules_count : "-"}</dd></div>
          <div><dt>{t("SSH 端口", "SSH port")}</dt><dd>{ov ? ov.ssh_port : "-"}</dd></div>
          <div><dt>{t("已封禁 IP", "Banned IPs")}</dt><dd>{ov ? ov.fail2ban_banned_total : "-"}</dd></div>
        </dl>

        {tab === "firewall" && (
          <>
            <BtToolbar>
              <BtBtn kind="primary" onClick={() => { setRule({ port: "", proto: "tcp", action: "allow", from: "" }); setAdding(true); }}>{t("添加端口规则", "Add rule")}</BtBtn>
              <span className="text-dark-300">{t("默认策略：", "Default policy: ")}{fw?.default_policy || "-"}</span>
              <span className="flex-1" />
              <BtBtn onClick={() => { setLoading(true); void load(); }}>{t("刷新", "Refresh")}</BtBtn>
            </BtToolbar>
            <div className="bt-table-wrap">
              <table className="bt-table">
                <thead><tr><th style={{ width: 70 }}>{t("序号", "#")}</th><th>{t("端口 / 协议", "Port / protocol")}</th><th>{t("策略", "Action")}</th><th>{t("来源", "Source")}</th><th style={{ textAlign: "right" }}>{t("操作", "Actions")}</th></tr></thead>
                <tbody>
                  {(fw?.rules || []).map((r) => (
                    <tr key={r.number}>
                      <td>{r.number}</td>
                      <td className="font-mono">{r.to}</td>
                      <td className={/allow/i.test(r.action) ? "text-rust-400" : "text-danger-500"}>{actionName(r.action)}</td>
                      <td className="font-mono">{/anywhere/i.test(r.from) ? t("所有 IP", "Anywhere") : r.from}</td>
                      <td style={{ textAlign: "right" }}>
                        <button type="button" className="bt-link bt-link-danger" onClick={() => setAsk({
                          title: t("删除端口规则", "Delete rule"), ok: t("删除", "Delete"), done: t("规则已删除", "Rule deleted"),
                          text: t(`确定删除第 ${r.number} 条规则（${r.to}，${actionName(r.action)}）吗？删掉放行 SSH 或面板端口的规则会让你连不上服务器。`, `Delete rule ${r.number} (${r.to})? Removing the rule for SSH or the panel port locks you out.`),
                          run: async () => {
                            // 接口只认序号：规则在打开页面后变过的话，同一个序号可能已经是别的规则
                            const now = (await api.get<Firewall>("/security/firewall")).rules.find((x) => x.number === r.number);
                            if (!now || now.to !== r.to || now.action !== r.action || now.from !== r.from) throw new Error(t("防火墙规则已经变过，列表已刷新，请重新选择要删除的规则", "The rules have changed; the list was refreshed, please pick the rule again"));
                            await api.delete(`/security/firewall/rules/${r.number}`);
                          },
                        })}>{t("删除", "Delete")}</button>
                      </td>
                    </tr>
                  ))}
                  {(fw?.rules || []).length === 0 && empty(5, loading, fw ? t("没有端口规则", "No rules") : t("读不到防火墙状态（这台机器可能没有装 ufw）", "Firewall status unavailable"))}
                </tbody>
              </table>
            </div>
            <ul className="bt-tips mt-3">
              <li>{t("规则按序号从上到下匹配；删除一条后，后面的序号会前移。", "Rules match top-down; numbers shift after a deletion.")}</li>
              <li>{t("云服务器还要在云厂商的安全组里放行同一个端口。", "On cloud servers the port must also be opened in the provider's security group.")}</li>
            </ul>
          </>
        )}

        {tab === "ssh" && (
          <div style={{ maxWidth: 720 }}>
            <BtRow label={t("SSH 端口", "SSH port")} hint={t("改端口前先在「系统防火墙」里放行新端口，否则会连不上。", "Allow the new port in the firewall first, or you will be locked out.")}>
              <span className="flex flex-wrap items-center gap-2">
                <input className="bt-input" style={{ width: 140 }} value={sshPort} onChange={(e) => setSshPort(e.target.value.replace(/\D/g, ""))} placeholder={ov ? String(ov.ssh_port) : "22"} aria-label={t("新的 SSH 端口", "New SSH port")} />
                <BtBtn disabled={!sshPort || Number(sshPort) === ov?.ssh_port} onClick={() => setAsk({
                  title: t("修改 SSH 端口", "Change SSH port"), ok: t("修改", "Change"), done: t(`SSH 端口已改为 ${sshPort}`, `SSH port changed to ${sshPort}`),
                  text: t(`确定把 SSH 端口从 ${ov?.ssh_port ?? "-"} 改为 ${sshPort} 吗？当前的 SSH 连接不会断，但新连接要用新端口；请确认防火墙和安全组已经放行它。`, `Change the SSH port to ${sshPort}? New connections must use it; make sure it is allowed in the firewall.`),
                  run: async () => { await api.post("/security/ssh/change-port", { port: Number(sshPort) }); setSshPort(""); },
                })}>{t("修改", "Change")}</BtBtn>
              </span>
            </BtRow>
            <BtRow label={t("密码登录", "Password login")} hint={t("关闭后只能用密钥登录。关闭前请确认密钥已经能登录。", "When off only keys work; confirm your key works first.")}>
              <span className="flex items-center gap-3">
                <BtState on={!!ov?.ssh_password_auth} onText={yes} offText={no} />
                <BtBtn disabled={!ov} onClick={() => ov && setAsk({
                  title: ov.ssh_password_auth ? t("关闭 SSH 密码登录", "Disable password login") : t("开启 SSH 密码登录", "Enable password login"),
                  ok: ov.ssh_password_auth ? t("关闭", "Disable") : t("开启", "Enable"),
                  done: ov.ssh_password_auth ? t("SSH 密码登录已关闭", "Password login disabled") : t("SSH 密码登录已开启", "Password login enabled"),
                  text: ov.ssh_password_auth ? t("关闭后只能用密钥登录 SSH。没有配置好密钥的话会连不上服务器。", "Only key logins will work afterwards.") : t("开启后可以用密码登录 SSH，更容易被暴力破解。", "Password logins are easier to brute-force."),
                  run: () => api.post(ov.ssh_password_auth ? "/security/ssh/disable-password" : "/security/ssh/enable-password", {}),
                })}>{ov?.ssh_password_auth ? t("关闭", "Disable") : t("开启", "Enable")}</BtBtn>
              </span>
            </BtRow>
            <BtRow label={t("root 登录", "Root login")} hint={t("禁止后要用普通用户登录再 sudo。面板里只能禁止，重新允许要改服务器上的 sshd 配置。", "Once disabled, log in as a normal user and use sudo. Re-enabling means editing sshd's configuration on the server.")}>
              <span className="flex items-center gap-3">
                <BtState on={!!ov?.ssh_root_login} onText={t("允许", "Allowed")} offText={t("已禁止", "Disabled")} />
                {ov?.ssh_root_login && (
                  <BtBtn onClick={() => setAsk({
                    title: t("禁止 root 登录 SSH", "Disable root login"), ok: t("禁止", "Disable"), done: t("已禁止 root 登录 SSH", "Root login disabled"),
                    text: t("禁止后 root 不能再直接登录 SSH。请先确认有另一个能 sudo 的用户可以登录，面板里不能把它改回来。", "Root can no longer log in over SSH. Make sure another sudo user can; the panel cannot undo this."),
                    run: () => api.post("/security/ssh/disable-root", {}),
                  })}>{t("禁止", "Disable")}</BtBtn>
                )}
              </span>
            </BtRow>
          </div>
        )}

        {tab === "f2b" && (
          <>
            <BtToolbar>
              <span className="inline-flex items-center gap-2">{t("防护状态", "Status")}<BtState on={!!fb?.running} onText={t("运行中", "Running")} offText={t("未运行", "Not running")} /></span>
              <select className="bt-select" value={jail} onChange={(e) => loadBanned(e.target.value)} aria-label={t("防护规则", "Jail")}>
                {(fb?.jails || []).map((j) => <option key={j.name} value={j.name}>{j.name}（{j.banned_count}）</option>)}
                {(fb?.jails || []).length === 0 && <option value="">{t("没有防护规则", "No jails")}</option>}
              </select>
              <input className="bt-input" style={{ width: 200 }} value={banIp} onChange={(e) => setBanIp(e.target.value.trim())} placeholder={t("要封禁的 IP", "IP to ban")} aria-label={t("要封禁的 IP", "IP to ban")} />
              <BtBtn kind="primary" disabled={!jail || !banIp || busy} onClick={async () => { if (await act(() => api.post("/security/fail2ban/ban", { jail, ip: banIp }), t(`已封禁 ${banIp}`, `Banned ${banIp}`))) { setBanIp(""); loadBanned(jail); } }}>{t("封禁", "Ban")}</BtBtn>
              <span className="flex-1" />
              <BtBtn onClick={() => { void load(); if (jail) loadBanned(jail); }}>{t("刷新", "Refresh")}</BtBtn>
            </BtToolbar>
            <div className="bt-table-wrap">
              <table className="bt-table">
                <thead><tr><th>{t("被封禁的 IP", "Banned IP")}</th><th>{t("防护规则", "Jail")}</th><th style={{ textAlign: "right" }}>{t("操作", "Actions")}</th></tr></thead>
                <tbody>
                  {(banned || []).map((ip) => (
                    <tr key={ip}><td className="font-mono">{ip}</td><td>{jail}</td>
                      <td style={{ textAlign: "right" }}><button type="button" className="bt-link" disabled={busy} onClick={async () => { if (await act(() => api.post("/security/fail2ban/unban", { jail, ip }), t(`已解封 ${ip}`, `Unbanned ${ip}`))) loadBanned(jail); }}>{t("解封", "Unban")}</button></td></tr>
                  ))}
                  {(banned || []).length === 0 && empty(3, !!jail && banned === null, jail ? t("这条规则下没有被封禁的 IP", "No banned IPs in this jail") : t("fail2ban 没有在运行", "fail2ban is not running"))}
                </tbody>
              </table>
            </div>
            <ul className="bt-tips mt-3"><li>{t("多次登录失败的 IP 会被自动封禁一段时间，到期自动解封；这里可以手动封禁或提前解封。", "IPs with repeated failed logins are banned for a while automatically; ban or unban by hand here.")}</li></ul>
          </>
        )}

        {tab === "logins" && (
          <>
            <BtToolbar>
              <span className="text-dark-300">{t("最近的面板登录和 SSH 登录", "Recent panel and SSH logins")}</span>
              <span className="flex-1" />
              <BtBtn onClick={loadAudit}>{t("刷新", "Refresh")}</BtBtn>
            </BtToolbar>
            {auditErr && <div className="mb-3"><BtNotice kind="error">{auditErr}</BtNotice></div>}
            {audit?.panel_query_failed && <div className="mb-3"><BtNotice kind="error">{t("面板登录记录没有读出来，下面的「面板登录」为空不代表没有人登录过。", "The panel login records could not be read; an empty list below does not mean nobody logged in.")}</BtNotice></div>}
            {audit?.ssh_partial && <div className="mb-3"><BtNotice kind="info">{t("有服务器的 SSH 登录记录没有读到，下面的 SSH 列表不完整；完整的覆盖情况见原版页面。", "Some servers' SSH logs could not be read; the SSH list below is incomplete.")}</BtNotice></div>}
            <h3 className="bt-section-title mb-2">{t("面板登录", "Panel logins")}</h3>
            <div className="bt-table-wrap mb-4">
              <table className="bt-table">
                <thead><tr><th>{t("时间", "Time")}</th><th>{t("账号", "Account")}</th><th>IP</th><th>{t("操作", "Action")}</th><th>{t("结果", "Result")}</th></tr></thead>
                <tbody>
                  {(audit?.panel || []).slice(0, 50).map((r, i) => (
                    <tr key={i}><td>{localTime(r.time)}</td><td>{r.user}</td><td className="font-mono">{r.ip || "-"}</td><td>{r.action}</td><td className={r.success ? "text-rust-400" : "text-danger-500"}>{r.success ? t("成功", "OK") : t("失败", "Failed")}</td></tr>
                  ))}
                  {(audit?.panel || []).length === 0 && empty(5, audit === null, t("没有记录", "No records"))}
                </tbody>
              </table>
            </div>
            <h3 className="bt-section-title mb-2">{t("SSH 登录", "SSH logins")}</h3>
            <div className="bt-table-wrap">
              <table className="bt-table">
                <thead><tr><th>{t("时间", "Time")}</th><th>{t("用户", "User")}</th><th>IP</th><th>{t("方式", "Method")}</th><th>{t("服务器", "Server")}</th><th>{t("结果", "Result")}</th></tr></thead>
                <tbody>
                  {(audit?.ssh || []).slice(0, 50).map((r, i) => (
                    <tr key={i}><td>{r.time}</td><td>{r.user}</td><td className="font-mono">{r.ip}</td><td>{r.method}</td><td>{r.server_name || "-"}</td><td className={r.success ? "text-rust-400" : "text-danger-500"}>{r.success ? t("成功", "OK") : t("失败", "Failed")}</td></tr>
                  ))}
                  {(audit?.ssh || []).length === 0 && empty(6, audit === null, t("没有记录", "No records"))}
                </tbody>
              </table>
            </div>
          </>
        )}
      </BtCard>

      {adding && (
        <BtDialog title={t("添加端口规则", "Add port rule")} onClose={() => setAdding(false)} width={560}
          footer={
            <>
              <BtBtn onClick={() => setAdding(false)}>{t("取消", "Cancel")}</BtBtn>
              <BtBtn kind="primary" disabled={!rule.port || busy} onClick={async () => {
                if (await act(() => api.post("/security/firewall/rules", { port: parseInt(rule.port, 10), proto: rule.proto, action: rule.action, from: rule.from.trim() || null }), t(`端口 ${rule.port} 的规则已添加`, `Rule for port ${rule.port} added`))) setAdding(false);
              }}>{busy ? t("提交中…", "Submitting…") : t("确定", "OK")}</BtBtn>
            </>
          }>
          {error && <div className="mb-4"><BtNotice kind="error">{error}</BtNotice></div>}
          <BtRow label={t("协议", "Protocol")}>
            <select className="bt-select" style={{ width: 200 }} value={rule.proto} onChange={(e) => setRule({ ...rule, proto: e.target.value })}><option value="tcp">TCP</option><option value="udp">UDP</option></select>
          </BtRow>
          <BtRow label={t("端口", "Port")} required><input className="bt-input" style={{ width: 200 }} value={rule.port} onChange={(e) => setRule({ ...rule, port: e.target.value.replace(/\D/g, "") })} placeholder="8080" autoFocus /></BtRow>
          <BtRow label={t("策略", "Action")}>
            <select className="bt-select" style={{ width: 200 }} value={rule.action} onChange={(e) => setRule({ ...rule, action: e.target.value })}><option value="allow">{t("放行", "Allow")}</option><option value="deny">{t("拒绝", "Deny")}</option></select>
          </BtRow>
          <BtRow label={t("来源", "Source")} hint={t("留空 = 所有 IP；也可以填一个 IP 或网段，例如 203.0.113.0/24", "Empty = anywhere; or one IP or CIDR")}>
            <input className="bt-input font-mono" value={rule.from} onChange={(e) => setRule({ ...rule, from: e.target.value })} />
          </BtRow>
        </BtDialog>
      )}
      {ask && (
        <BtConfirm title={ask.title} danger busy={busy} okText={ask.ok} onCancel={() => setAsk(null)}
          onOk={async () => {
            const a = ask;
            await act(a.run, a.done);
            setAsk(null);
          }}>
          <p>{ask.text}</p>
        </BtConfirm>
      )}
    </BtPage>
  );
}
