// 宝塔式的「面板设置」页：面板、安全、通知（邮件）、系统四个页签，一行一项、标签在左。
// 数据走原版的 /api/settings 等接口（PUT 只改提交的那几项）；外观主题、菜单选项、
// 第三方登录、告警规则、镜像扫描等其余设置留在原版页面。
import { useCallback, useEffect, useState, type ReactNode } from "react";
import { Link, Navigate } from "react-router-dom";
import { api } from "../../../api";
import { useAuth } from "../../../context/AuthContext";
import { getLang, setLang } from "../../i18n";
import { setUiMode } from "../mode";
import { BtBtn, BtCard, BtConfirm, BtNotice, BtPage, BtRow, BtState, BtTabs, errText, useT } from "../kit";

type Settings = Record<string, string>;
interface SshKey { type: string; fingerprint: string; comment: string }
interface Ask { title: string; text: string; ok: string; run: () => Promise<unknown>; done: string }

const RETENTION: [string, string, string, string][] = [
  ["retention_activity_days", "面板操作日志", "Panel activity", "365"],
  ["retention_system_log_days", "面板运行日志", "Panel events", "30"],
  ["retention_alert_days", "告警记录", "Alerts", "90"],
  ["retention_monitor_days", "监控检查记录", "Monitor checks", "30"],
  ["retention_notification_days", "站内通知", "Notifications", "30"],
];

export default function BtSettings() {
  const t = useT();
  const { user } = useAuth();
  const isAdmin = user?.role === "admin";
  const [tab, setTab] = useState("panel");
  const [s, setS] = useState<Settings | null>(null);
  const [draft, setDraft] = useState<Settings>({});
  const [health, setHealth] = useState<{ db: string; agent: string; uptime: string } | null>(null);
  const [hostname, setHostname] = useState("");
  const [smtpPass, setSmtpPass] = useState("");
  const [keys, setKeys] = useState<SshKey[] | null>(null);
  const [newKey, setNewKey] = useState("");
  const [auto, setAuto] = useState<{ installed: boolean; enabled: boolean } | null>(null);
  const [error, setError] = useState("");
  const [ok, setOk] = useState("");
  const [busy, setBusy] = useState("");
  const [ask, setAsk] = useState<Ask | null>(null);

  const load = useCallback(async () => {
    try {
      const data = await api.get<Settings>("/settings");
      setS(data);
      setDraft({});
    } catch (err) {
      setS({});
      setError(errText(err));
    }
  }, []);
  const loadKeys = useCallback(() => api.get<{ keys: SshKey[] }>("/ssh-keys").then((d) => setKeys(d.keys || [])).catch(() => setKeys([])), []);
  useEffect(() => {
    if (!isAdmin) return;
    void load();
    api.get<{ db: string; agent: string; uptime: string }>("/settings/health").then(setHealth).catch(() => {});
    api.get<{ hostname?: string }>("/system/info").then((d) => setHostname(d.hostname || "")).catch(() => {});
    api.get<{ installed: boolean; enabled: boolean }>("/auto-updates/status").then(setAuto).catch(() => {});
  }, [isAdmin, load]);
  useEffect(() => {
    if (isAdmin && tab === "security" && keys === null) void loadKeys();
  }, [isAdmin, tab, keys, loadKeys]);

  if (!user) return null;
  // 普通账号的设置（外观、两步验证）在原版页面里
  if (!isAdmin) return <Navigate to="/settings?view=orig" replace />;

  /** 读一项：草稿里有就用草稿，否则用已保存的值 */
  const v = (key: string, fallback = "") => draft[key] ?? s?.[key] ?? fallback;
  const edit = (key: string, value: string) => setDraft({ ...draft, [key]: value });
  const run = async (key: string, fn: () => Promise<unknown>, done: string) => {
    setBusy(key);
    setError("");
    setOk("");
    try {
      await fn();
      setOk(done);
      return true;
    } catch (err) {
      setError(errText(err));
      return false;
    } finally {
      setBusy("");
    }
  };
  /** 保存若干项，然后重新读一遍 */
  const save = (key: string, names: string[], done: string, extra: Settings = {}) =>
    run(key, async () => { await api.put("/settings", { ...Object.fromEntries(names.map((n) => [n, v(n)])), ...extra }); await load(); }, done);
  const flip = (key: string, onText: string, offText: string, invert = false) => {
    const stored = v(key) === "true";
    const on = invert ? !stored : stored;
    return (
      <BtState on={on} onText={onText} offText={offText} title={t("点击切换", "Click to toggle")}
        onClick={() => { void run(key, async () => { await api.put("/settings", { [key]: stored ? "false" : "true" }); await load(); }, t("已保存", "Saved")); }} />
    );
  };
  const saveBtn = (key: string, names: string[], done: string, disabled = false) => (
    <BtBtn kind="primary" disabled={disabled || busy === key} onClick={() => { void save(key, names, done); }}>{busy === key ? t("保存中…", "Saving…") : t("保存", "Save")}</BtBtn>
  );
  const section = (title: string, children: ReactNode) => (
    <section className="bt-section">
      <h2 className="bt-section-title mb-4">{title}</h2>
      <div style={{ maxWidth: 760 }}>{children}</div>
    </section>
  );
  const zh = getLang() === "zh-CN";

  return (
    <BtPage>
      <BtTabs
        tabs={[
          { key: "panel", label: t("面板设置", "Panel") },
          { key: "security", label: t("安全设置", "Security") },
          { key: "notify", label: t("通知设置", "Notifications") },
          { key: "system", label: t("系统", "System") },
        ]}
        active={tab}
        onChange={(k) => { setTab(k); setDraft({}); }}
        right={<Link className="bt-link" to="/settings?view=orig" title={t("外观主题、菜单选项、第三方登录、告警规则、镜像扫描、导入导出", "Themes, menu options, OAuth, alert rules, scans, import/export")}>{t("全部设置", "All settings")}</Link>}
      />
      <BtCard>
        {error && <div className="mb-3"><BtNotice kind="error" onClose={() => setError("")}>{error}</BtNotice></div>}
        {ok && <div className="mb-3"><BtNotice kind="ok" onClose={() => setOk("")}>{ok}</BtNotice></div>}
        {s === null ? <div className="bt-empty">{t("加载中…", "Loading…")}</div> : (
          <>
            {tab === "panel" && (
              <>
                {section(t("面板", "Panel"), (
                  <>
                    <BtRow label={t("面板名称", "Panel name")} hint={t("显示在侧栏顶部、浏览器标题和登录页。", "Shown in the sidebar, the browser title and the login page.")}>
                      <input className="bt-input" style={{ width: 320 }} value={v("panel_name")} onChange={(e) => edit("panel_name", e.target.value)} />
                    </BtRow>
                    <BtRow label={t("面板地址", "Panel URL")} hint={t("别人访问面板用的完整地址，邮件里的链接和第三方登录回调都用它。例如 https://panel.example.com", "The public URL of the panel; used in e-mail links and OAuth callbacks.")}>
                      <input className="bt-input font-mono" value={v("base_url")} onChange={(e) => edit("base_url", e.target.value)} placeholder="https://panel.example.com" />
                    </BtRow>
                    <BtRow label="">{saveBtn("panel", ["panel_name", "base_url"], t("面板设置已保存", "Panel settings saved"))}</BtRow>
                  </>
                ))}
                {section(t("界面", "Interface"), (
                  <>
                    <BtRow label={t("界面语言", "Language")}>
                      <span className="flex gap-2">
                        <BtBtn kind={zh ? "primary" : "default"} onClick={() => setLang("zh-CN")}>中文</BtBtn>
                        <BtBtn kind={zh ? "default" : "primary"} onClick={() => setLang("en")}>English</BtBtn>
                      </span>
                    </BtRow>
                    <BtRow label={t("界面风格", "Interface style")} hint={t("只影响当前浏览器。切到原版后，页面右下角有按钮切回来。", "Only affects this browser; a button in the corner switches back.")}>
                      <span className="flex gap-2">
                        <BtBtn kind="primary">{t("宝塔风格（当前）", "BaoTa style (current)")}</BtBtn>
                        <BtBtn onClick={() => setUiMode("orig")}>{t("切换为原版界面", "Switch to the original")}</BtBtn>
                      </span>
                    </BtRow>
                    <BtRow label={t("更多", "More")}>
                      <span className="flex flex-wrap gap-2">
                        <Link className="bt-btn bt-btn-default" to="/account">{t("我的账号、修改密码", "My account, password")}</Link>
                        <Link className="bt-btn bt-btn-default" to="/settings?view=orig">{t("菜单选项、品牌外观", "Menu options, branding")}</Link>
                      </span>
                    </BtRow>
                  </>
                ))}
                {section(t("运行状态", "Status"), (
                  <dl className="bt-kv">
                    <div><dt>{t("面板数据库", "Panel database")}</dt><dd>{health ? health.db : "-"}</dd></div>
                    <div><dt>{t("节点代理", "Agent")}</dt><dd>{health ? health.agent : "-"}</dd></div>
                    <div><dt>{t("面板已运行", "Panel uptime")}</dt><dd>{health ? health.uptime : "-"}</dd></div>
                    <div><dt>{t("面板版本", "Version")}</dt><dd>{s.update_available_version ? <Link className="bt-link" to="/telemetry">{t(`有新版本 ${s.update_available_version}`, `Update ${s.update_available_version}`)}</Link> : <Link className="bt-link" to="/telemetry">{t("检查更新", "Check for updates")}</Link>}</dd></div>
                  </dl>
                ))}
              </>
            )}

            {tab === "security" && (
              <>
                {section(t("登录与访问", "Login & access"), (
                  <>
                    <BtRow label={t("两步验证", "Two-factor")} hint={t("开启后，所有账号都必须先设置两步验证才能继续使用面板。", "When on, every account must set up two-factor before using the panel.")}>
                      <span className="pt-1.5">{flip("enforce_2fa", t("强制开启", "Enforced"), t("不强制", "Optional"))}</span>
                    </BtRow>
                    <BtRow label={t("开放注册", "Self-registration")} hint={t("开启后，任何能打开登录页的人都可以自己注册账号。", "When on, anyone who can reach the login page can register.")}>
                      <span className="pt-1.5">{flip("self_registration_enabled", t("已开放", "Open"), t("已关闭", "Closed"))}</span>
                    </BtRow>
                    <BtRow label={t("新账号审批", "Approval")} hint={t("开启后，新注册的账号要管理员批准才能登录。", "New accounts need an admin's approval before they can log in.")}>
                      <span className="pt-1.5">{flip("security_approval_required", t("需要审批", "Required"), t("不需要", "Not required"))}</span>
                    </BtRow>
                    <BtRow label={t("授权 IP", "Allowed IPs")} hint={t("只有这些 IP 或网段能访问面板，逗号分隔；留空 = 不限制。保存前请确认你自己的 IP 在里面，否则会把自己挡在外面。", "Only these IPs or CIDRs may reach the panel, comma separated; empty = no restriction. Make sure yours is included.")}>
                      <span className="flex gap-2">
                        <input className="bt-input font-mono" value={v("allowed_panel_ips")} onChange={(e) => edit("allowed_panel_ips", e.target.value)} placeholder="203.0.113.10, 198.51.100.0/24" />
                        <BtBtn disabled={draft.allowed_panel_ips === undefined} onClick={() => setAsk({
                          title: t("修改授权 IP", "Change allowed IPs"), ok: t("保存", "Save"), done: t("授权 IP 已保存", "Allowed IPs saved"),
                          text: v("allowed_panel_ips").trim() ? t(`保存后只有这些地址能访问面板：${v("allowed_panel_ips")}。如果你现在用的 IP 不在里面，保存后你会立刻被挡在外面，只能登到服务器上改回来。`, `Only these addresses will reach the panel: ${v("allowed_panel_ips")}. If yours is not among them you are locked out immediately.`) : t("留空表示取消限制，任何 IP 都能访问面板的登录页。", "Empty removes the restriction; any IP can reach the login page."),
                          run: async () => { await api.put("/settings", { allowed_panel_ips: v("allowed_panel_ips").trim() }); await load(); },
                        })}>{t("保存", "Save")}</BtBtn>
                      </span>
                    </BtRow>
                    <BtRow label={t("在线会话", "Sessions")} hint={t("让所有账号在所有设备上重新登录，包括你自己。怀疑账号被盗用时用。", "Signs every account out everywhere, including you.")}>
                      <span>
                        <BtBtn kind="danger" onClick={() => setAsk({
                          title: t("全部下线", "Sign everyone out"), ok: t("全部下线", "Sign out all"), done: t("所有会话已失效", "All sessions revoked"),
                          text: t("确定让所有账号在所有设备上下线吗？你自己也要重新登录。", "Sign every account out on every device? You will have to log in again too."),
                          run: () => api.post("/auth/revoke-all"),
                        })}>{t("全部下线", "Sign everyone out")}</BtBtn>
                      </span>
                    </BtRow>
                  </>
                ))}
                {section(t("终端", "Terminal"), (
                  <>
                    <BtRow label={t("网页终端", "Web terminal")} hint={t("关闭后，面板里不能再打开服务器终端。", "When off, the server terminal cannot be opened from the panel.")}>
                      <span className="pt-1.5">{flip("server_terminal_disabled", t("已开启", "Enabled"), t("已关闭", "Disabled"), true)}</span>
                    </BtRow>
                    <BtRow label={t("终端录像", "Recording")} hint={t("记录网页终端里的操作，可以在「安全」的原版页面里回放。", "Records web-terminal sessions for later replay.")}>
                      <span className="pt-1.5">{flip("security_session_recording", t("已开启", "On"), t("已关闭", "Off"))}</span>
                    </BtRow>
                  </>
                ))}
                {section(t("SSH 公钥", "SSH keys"), (
                  <>
                    <div className="flex gap-2 mb-3">
                      <input className="bt-input font-mono" value={newKey} onChange={(e) => setNewKey(e.target.value)} placeholder="ssh-ed25519 AAAA… user@host" aria-label={t("要添加的公钥", "Public key to add")} />
                      <BtBtn kind="primary" disabled={!newKey.trim() || busy === "key"} onClick={async () => { if (await run("key", async () => { await api.post("/ssh-keys", { key: newKey.trim() }); await loadKeys(); }, t("公钥已添加", "Key added"))) setNewKey(""); }}>{t("添加公钥", "Add key")}</BtBtn>
                    </div>
                    <table className="bt-table">
                      <thead><tr><th>{t("类型", "Type")}</th><th>{t("指纹", "Fingerprint")}</th><th>{t("备注", "Comment")}</th><th style={{ textAlign: "right" }}>{t("操作", "Actions")}</th></tr></thead>
                      <tbody>
                        {(keys || []).map((k) => (
                          <tr key={k.fingerprint}><td>{k.type}</td><td className="font-mono">{k.fingerprint}</td><td>{k.comment || "-"}</td>
                            <td style={{ textAlign: "right" }}><button type="button" className="bt-link bt-link-danger" onClick={() => setAsk({
                              title: t("删除 SSH 公钥", "Remove SSH key"), ok: t("删除", "Remove"), done: t("公钥已删除", "Key removed"),
                              text: t(`确定删除这把公钥吗（${k.comment || k.fingerprint}）？用它登录 root 的人将不能再登录。如果 SSH 密码登录已经关闭、这又是最后一把钥匙，你会连不上服务器。`, `Remove this key (${k.comment || k.fingerprint})? Whoever uses it can no longer log in as root.`),
                              run: async () => { await api.delete(`/ssh-keys/${encodeURIComponent(k.fingerprint)}`); await loadKeys(); },
                            })}>{t("删除", "Remove")}</button></td></tr>
                        ))}
                        {(keys || []).length === 0 && <tr><td colSpan={4}><div className="bt-empty">{keys === null ? t("加载中…", "Loading…") : t("root 账号还没有授权的公钥", "No authorized keys for root")}</div></td></tr>}
                      </tbody>
                    </table>
                    <ul className="bt-tips mt-3"><li>{t("这里管理的是服务器 root 账号的 authorized_keys。SSH 端口、密码登录在「安全 → SSH 管理」。", "These are root's authorized_keys. The SSH port and password login are under Security → SSH.")}</li></ul>
                  </>
                ))}
              </>
            )}

            {tab === "notify" && section(t("发信邮箱（SMTP）", "Outgoing mail (SMTP)"), (
              <>
                <BtRow label={t("SMTP 服务器", "SMTP host")} required><input className="bt-input font-mono" style={{ width: 320 }} value={v("smtp_host")} onChange={(e) => edit("smtp_host", e.target.value)} placeholder="smtp.example.com" /></BtRow>
                <BtRow label={t("端口", "Port")}>
                  <span className="flex flex-wrap gap-2">
                    <input className="bt-input" style={{ width: 110 }} value={v("smtp_port")} onChange={(e) => edit("smtp_port", e.target.value.replace(/\D/g, ""))} placeholder="587" />
                    <select className="bt-select" value={v("smtp_encryption", "starttls")} onChange={(e) => edit("smtp_encryption", e.target.value)} aria-label={t("加密方式", "Encryption")}>
                      <option value="starttls">STARTTLS（587）</option>
                      <option value="tls">TLS/SSL（465）</option>
                      <option value="none">{t("不加密（25）", "None (25)")}</option>
                    </select>
                  </span>
                </BtRow>
                <BtRow label={t("用户名", "User name")}><input className="bt-input" style={{ width: 320 }} value={v("smtp_username", s.smtp_user || "")} onChange={(e) => edit("smtp_username", e.target.value)} autoComplete="off" /></BtRow>
                <BtRow label={t("密码", "Password")} hint={t("留空 = 不修改已保存的密码。", "Empty keeps the saved password.")}>
                  <input className="bt-input" style={{ width: 320 }} type="password" value={smtpPass} onChange={(e) => setSmtpPass(e.target.value)} autoComplete="new-password" placeholder={s.smtp_password || s.smtp_pass ? "********" : ""} />
                </BtRow>
                <BtRow label={t("发件人邮箱", "From address")} required><input className="bt-input" style={{ width: 320 }} value={v("smtp_from")} onChange={(e) => edit("smtp_from", e.target.value)} placeholder="panel@example.com" /></BtRow>
                <BtRow label={t("发件人名称", "From name")}><input className="bt-input" style={{ width: 320 }} value={v("smtp_from_name")} onChange={(e) => edit("smtp_from_name", e.target.value)} /></BtRow>
                <BtRow label="">
                  <span className="flex flex-wrap gap-2">
                    <BtBtn kind="primary" disabled={busy === "smtp" || !v("smtp_host")} onClick={async () => {
                      if (await run("smtp", async () => {
                        const r = await api.put<{ warning?: string }>("/settings", {
                          smtp_host: v("smtp_host"), smtp_port: v("smtp_port"), smtp_username: v("smtp_username", s.smtp_user || ""), smtp_from: v("smtp_from"), smtp_from_name: v("smtp_from_name"), smtp_encryption: v("smtp_encryption", "starttls"),
                          ...(smtpPass ? { smtp_password: smtpPass } : {}),
                        });
                        await load();
                        if (r?.warning) throw new Error(r.warning);
                      }, t("邮件设置已保存", "Mail settings saved"))) setSmtpPass("");
                    }}>{busy === "smtp" ? t("保存中…", "Saving…") : t("保存", "Save")}</BtBtn>
                    <BtBtn disabled={busy === "test" || !s.smtp_host} title={t("用已保存的设置给当前账号发一封测试邮件", "Sends a test message to your account using the saved settings")} onClick={() => { void run("test", async () => { const r = await api.post<{ message?: string }>("/settings/smtp/test", {}); if (r?.message) setOk(r.message); }, t("测试邮件已发出", "Test e-mail sent")); }}>{busy === "test" ? t("发送中…", "Sending…") : t("发送测试邮件", "Send test e-mail")}</BtBtn>
                    <Link className="bt-btn bt-btn-default" to="/settings?view=orig">{t("Slack、Discord、告警规则", "Slack, Discord, alert rules")}</Link>
                  </span>
                </BtRow>
                <ul className="bt-tips"><li>{t("告警、找回密码、新账号验证都通过这个邮箱发信；多台服务器时，保存会同时推给所有节点。", "Alerts, password resets and verification mail go out through this account; saving pushes it to every server.")}</li></ul>
              </>
            ))}

            {tab === "system" && (
              <>
                {section(t("服务器", "Server"), (
                  <>
                    <BtRow label={t("主机名", "Hostname")}>
                      <span className="flex gap-2">
                        <input className="bt-input font-mono" style={{ width: 320 }} value={hostname} onChange={(e) => setHostname(e.target.value.trim())} placeholder="server.example.com" />
                        <BtBtn disabled={!hostname} onClick={() => setAsk({
                          title: t("修改主机名", "Change hostname"), ok: t("修改", "Change"), done: t("主机名已修改", "Hostname updated"),
                          text: t(`确定把这台服务器的主机名改为 ${hostname} 吗？`, `Change this server's hostname to ${hostname}?`),
                          run: () => api.post("/system/hostname", { hostname }),
                        })}>{t("修改", "Change")}</BtBtn>
                      </span>
                    </BtRow>
                    <BtRow label={t("磁盘清理", "Disk cleanup")} hint={t("清掉 apt 缓存、旧日志、临时文件和没有标签的 Docker 镜像。", "Clears the apt cache, old logs, temp files and dangling Docker images.")}>
                      <span>
                        <BtBtn disabled={busy === "clean"} onClick={() => setAsk({
                          title: t("磁盘清理", "Disk cleanup"), ok: t("清理", "Clean up"), done: t("清理完成", "Cleanup finished"),
                          text: t("确定清理吗？apt 缓存、旧日志、临时文件和没有标签的 Docker 镜像会被删除，不能恢复。", "Clean up? The apt cache, old logs, temp files and dangling Docker images are deleted for good."),
                          run: () => api.post("/system/cleanup"),
                        })}>{t("立即清理", "Clean up now")}</BtBtn>
                      </span>
                    </BtRow>
                    <BtRow label={t("自动安全更新", "Security updates")} hint={auto && !auto.installed ? t("这台服务器没有安装 unattended-upgrades，开启时会先安装。", "unattended-upgrades is not installed; enabling installs it.") : t("系统自动安装安全补丁。", "The system installs security patches by itself.")}>
                      <span className="flex items-center gap-3">
                        <BtState on={!!auto?.enabled} onText={t("已开启", "On")} offText={t("已关闭", "Off")} />
                        <BtBtn disabled={!auto || busy === "auto"} onClick={() => { void run("auto", async () => { await api.post(auto?.enabled ? "/auto-updates/disable" : "/auto-updates/enable", {}); setAuto(await api.get<{ installed: boolean; enabled: boolean }>("/auto-updates/status")); }, auto?.enabled ? t("自动安全更新已关闭", "Automatic updates disabled") : t("自动安全更新已开启", "Automatic updates enabled")); }}>{auto?.enabled ? t("关闭", "Disable") : t("开启", "Enable")}</BtBtn>
                        <Link className="bt-btn bt-btn-default" to="/system">{t("系统更新", "System updates")}</Link>
                      </span>
                    </BtRow>
                  </>
                ))}
                {section(t("记录保留天数", "Retention (days)"), (
                  <>
                    {RETENTION.map(([key, zhName, enName, def]) => (
                      <BtRow key={key} label={t(zhName, enName)}>
                        <span className="flex items-center gap-2">
                          <input className="bt-input" style={{ width: 120 }} type="number" min={1} max={3650} value={v(key, def)} onChange={(e) => edit(key, e.target.value)} />
                          <span className="text-dark-300">{t("天", "days")}</span>
                        </span>
                      </BtRow>
                    ))}
                    <BtRow label="">{saveBtn("retention", RETENTION.map((r) => r[0]).filter((k) => draft[k] !== undefined), t("保留天数已保存", "Retention saved"), !RETENTION.some((r) => draft[r[0]] !== undefined))}</BtRow>
                    <ul className="bt-tips"><li>{t("超过天数的记录由面板自动删除。", "Records older than this are removed automatically.")}</li></ul>
                  </>
                ))}
              </>
            )}
          </>
        )}
      </BtCard>

      {ask && (
        <BtConfirm title={ask.title} danger busy={busy === "ask"} okText={ask.ok} onCancel={() => setAsk(null)}
          onOk={async () => {
            const a = ask;
            await run("ask", a.run, a.done);
            setAsk(null);
          }}>
          <p>{ask.text}</p>
        </BtConfirm>
      )}
    </BtPage>
  );
}
