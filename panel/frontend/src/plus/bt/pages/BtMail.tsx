// 宝塔式的「邮局」页：域名、邮箱、别名转发、DNS 记录、发送队列、日志、邮箱备份、服务与设置。
// 数据和操作走原版的 /api/mail/*。
// 这一页所有角色都能进：站点所有者管理和自己站点同名的邮件域名（邮箱、别名、看 DNS 记录）；
// 整台机器的东西（服务、队列、日志、备份、增删域名、检测 DNS）后端只答应管理员，别的角色不显示，也不发请求。
import { useCallback, useEffect, useState, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { api } from "../../../api";
import type { PrereqResult } from "../../../components/Prerequisite";
import ProvisionLog from "../../../components/ProvisionLog";
import { useAuth } from "../../../context/AuthContext";
import {
  BtActions, BtBtn, BtCard, BtConfirm, BtDialog, BtNotice, BtPage, BtRow, BtSearch, BtState, BtTable, BtTabs, BtToolbar,
  errText, localTime, useT, type BtAction, type BtColumn,
} from "../kit";

interface Domain { id: string; domain: string; dkim_public_key: string | null; enabled: boolean; created_at: string }
interface Account { id: string; email: string; display_name: string | null; quota_mb: number; enabled: boolean; forward_to: string | null; autoresponder_enabled: boolean; autoresponder_subject: string | null; autoresponder_body: string | null; created_at: string }
interface Alias { id: string; source_email: string; destination_email: string; created_at: string }
interface Dns { type: string; name: string; content: string; description: string }
interface DnsCheck { checks: { type: string; status: string; host: string }[]; all_pass: boolean; prereq?: PrereqResult }
interface Queued { id: string; sender: string; recipients: string; size: string; arrival_time: string; status: string }
interface Backup { file: string; email: string; size: number; time: string }
interface Logs { stats: { sent: number; received: number; bounced: number; rejected: number }; recent: { time: string; message: string; level?: string }[] }
interface Unit { installed: boolean; running: boolean }
interface Rbl { ip: string; results: { rbl: string; name: string; listed: boolean | null; checked: boolean; refused?: boolean }[]; listed_count: number; checked_count: number; total_count: number; status: "clean" | "listed" | "unknown" }
interface Svc {
  /** running 要 Postfix、Dovecot、OpenDKIM 都在跑并且 configured 为真；configured 指安装程序写的配置都在 */
  status?: Unit & { configured?: boolean; postfix?: Unit; dovecot?: Unit; opendkim?: Unit };
  rspamd?: Unit;
  webmail?: Unit & { port: number; mail_host?: string | null };
  relay?: { configured: boolean; relayhost: string };
  rate?: { configured: boolean; rate: string };
  tls?: { inbound_tls: string; outbound_tls: string; inbound_enforced: boolean; outbound_enforced: boolean };
}
/** 当前域名的数据；null 是还没加载完，errors 里有内容就是加载失败 */
interface Detail { id: string; accounts: Account[] | null; aliases: Alias[] | null; dns: Dns[] | null; errors: Record<string, string> }
interface Ask { title: string; text: string; ok: string; done: string; safe?: boolean; run: () => Promise<unknown>; reload?: () => unknown }
interface AccForm { id: string | null; email: string; password: string; name: string; quota: string; forward: string; auto: boolean; subject: string; body: string }

const SVC_PATH: Record<keyof Svc, string> = {
  status: "/mail/status", rspamd: "/mail/rspamd/status", webmail: "/mail/webmail/status",
  relay: "/mail/relay/status", rate: "/mail/rate-limit/status", tls: "/mail/tls/status",
};
const RATES = ["50/hour", "100/hour", "500/hour", "1000/day", "5000/day"];
const noDetail = (id: string): Detail => ({ id, accounts: null, aliases: null, dns: null, errors: {} });
const newAccount = (): AccForm => ({ id: null, email: "", password: "", name: "", quota: "1024", forward: "", auto: false, subject: "", body: "" });
const newRelay = () => ({ host: "", port: "587", user: "", pass: "" });
const idKey = (r: { id: string }) => r.id;
const fileKey = (r: Backup) => r.file;
const dnsKey = (r: Dns) => `${r.type}:${r.name}:${r.content}`;
const mb = (n: number) => (n >= 1024 ? `${(n / 1024).toFixed(1)} GB` : `${n} MB`);
const importLines = (s: string) => s.split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));
/** 检测结果里 TXT 记录按用途分开叫，这里用同样的叫法 */
const dnsLabel = (r: Dns) => (r.content.startsWith("v=spf1") ? "SPF" : r.content.startsWith("v=DMARC1") ? "DMARC" : r.content.startsWith("v=DKIM1") ? "DKIM" : r.type);

/** 备份文件名是「用户名_域名_时间戳」。域名里没有下划线，所以从右边拆；
 *  后端给的 email 是从左边拆的，用户名带下划线时是错的，照它恢复会找不到目录。 */
function readBackup(b: { file: string; email: string; size: number }): Backup {
  const m = /([^/]+)_([^_/]+)_(\d+)\.tar\.gz$/.exec(b.file);
  return m ? { ...b, email: `${m[1]}@${m[2]}`, time: new Date(Number(m[3]) * 1000).toISOString() } : { ...b, time: "" };
}

function Secret({ value, onChange, placeholder }: { value: string; onChange: (v: string) => void; placeholder?: string }) {
  const t = useT();
  const [show, setShow] = useState(false);
  return (
    <span className="flex items-center gap-3">
      <input className="bt-input" type={show ? "text" : "password"} autoComplete="new-password" value={value} onChange={(e) => onChange(e.target.value)} placeholder={placeholder} />
      <button type="button" className="bt-link shrink-0" onClick={() => setShow(!show)}>{show ? t("隐藏", "Hide") : t("显示", "Show")}</button>
    </span>
  );
}

export default function BtMail() {
  const t = useT();
  const { user } = useAuth();
  const isAdmin = user?.role === "admin";
  const [tab, setTab] = useState("domains");
  const [domains, setDomains] = useState<Domain[] | null>(null);
  const [domainsErr, setDomainsErr] = useState("");
  const [domainId, setDomainId] = useState("");
  const [detail, setDetail] = useState<Detail>(noDetail(""));
  const [rev, setRev] = useState(0);
  const [check, setCheck] = useState<{ id: string; data: DnsCheck } | null>(null);
  const [svc, setSvc] = useState<Svc>({});
  const [svcErr, setSvcErr] = useState<Partial<Record<keyof Svc, string>>>({});
  const [storage, setStorage] = useState<Record<string, number>>({});
  const [queue, setQueue] = useState<Queued[] | null>(null);
  const [logs, setLogs] = useState<Logs | null>(null);
  const [backups, setBackups] = useState<Backup[] | null>(null);
  const [listErr, setListErr] = useState<Record<string, string>>({});
  const [rbl, setRbl] = useState<Rbl | null>(null);
  const [rate, setRate] = useState("100/hour");
  const [search, setSearch] = useState("");
  const [error, setError] = useState("");
  const [ok, setOk] = useState("");
  const [busy, setBusy] = useState("");
  const [ask, setAsk] = useState<Ask | null>(null);
  const [adding, setAdding] = useState<string | null>(null);
  const [acc, setAcc] = useState<AccForm | null>(null);
  const [alias, setAlias] = useState<{ source: string; dest: string } | null>(null);
  const [bulk, setBulk] = useState<string | null>(null);
  const [relay, setRelay] = useState<ReturnType<typeof newRelay> | null>(null);
  // host 为 null 表示没动过，不传给后端，让服务器自己选
  const [webmail, setWebmail] = useState<{ host: string | null } | null>(null);
  const [installId, setInstallId] = useState("");

  const domain = domains?.find((d) => d.id === domainId) || domains?.[0];
  const currentId = domain?.id || "";

  const loadDomains = useCallback(async () => {
    try {
      setDomains(await api.get<Domain[]>("/mail/domains"));
      setDomainsErr("");
    } catch (e) {
      setDomains([]);
      setDomainsErr(errText(e));
    }
  }, []);
  const loadSvc = useCallback(async (...keys: (keyof Svc)[]) => {
    const list = keys.length ? keys : (Object.keys(SVC_PATH) as (keyof Svc)[]);
    await Promise.all(list.map(async (k) => {
      try {
        const v = await api.get(SVC_PATH[k]);
        setSvc((old) => ({ ...old, [k]: v }));
        setSvcErr((old) => ({ ...old, [k]: "" }));
      } catch (e) {
        setSvc((old) => ({ ...old, [k]: undefined }));
        setSvcErr((old) => ({ ...old, [k]: errText(e) }));
      }
    }));
  }, []);
  const loadStorage = useCallback(async () => {
    try {
      const d = await api.get<{ accounts: { email: string; mb: number }[] }>("/mail/storage");
      setStorage(Object.fromEntries(d.accounts.map((a) => [a.email, a.mb])));
    } catch {
      // 用量只是附带信息，取不到就不显示
    }
  }, []);
  const loadList = useCallback(async (key: string) => {
    try {
      if (key === "queue") setQueue((await api.get<{ queue: Queued[] }>("/mail/queue")).queue || []);
      if (key === "logs") setLogs(await api.get<Logs>("/mail/logs"));
      if (key === "backups") setBackups(((await api.get<{ backups: { file: string; email: string; size: number }[] }>("/mail/backups")).backups || []).map(readBackup));
      setListErr((old) => ({ ...old, [key]: "" }));
    } catch (e) {
      setListErr((old) => ({ ...old, [key]: errText(e) }));
    }
  }, []);

  // 域名列表是这一页唯一一个对所有角色都开放的总入口；没有对应站点的账号得到空列表
  useEffect(() => { void loadDomains(); }, [loadDomains]);
  useEffect(() => {
    if (!isAdmin) return;
    void loadSvc();
    void loadStorage();
  }, [isAdmin, loadSvc, loadStorage]);
  useEffect(() => {
    if (isAdmin && ["queue", "logs", "backups"].includes(tab)) void loadList(tab);
  }, [isAdmin, tab, loadList]);
  useEffect(() => {
    if (!currentId) return;
    let gone = false;
    const put = (key: string, value: unknown, err = "") => {
      if (gone) return;
      setDetail((old) => {
        const base = old.id === currentId ? old : noDetail(currentId);
        return { ...base, [key]: value, errors: { ...base.errors, [key]: err } };
      });
    };
    api.get<Account[]>(`/mail/domains/${currentId}/accounts`).then((d) => put("accounts", d)).catch((e) => put("accounts", [], errText(e)));
    api.get<Alias[]>(`/mail/domains/${currentId}/aliases`).then((d) => put("aliases", d)).catch((e) => put("aliases", [], errText(e)));
    api.get<{ records: Dns[] }>(`/mail/domains/${currentId}/dns`).then((d) => put("dns", d.records || [])).catch((e) => put("dns", [], errText(e)));
    return () => { gone = true; };
  }, [currentId, rev]);

  const cur = detail.id === currentId ? detail : noDetail(currentId);
  const reloadDomain = () => {
    setRev((n) => n + 1);
    if (isAdmin) void loadStorage();
  };

  // 不管成败都重新加载：批量操作做到一半失败时，前面几条已经生效了
  const act = async (key: string, fn: () => Promise<string | void>, done = "", reload?: () => unknown) => {
    setBusy(key);
    setError("");
    setOk("");
    try {
      setOk((await fn()) || done);
      return true;
    } catch (e) {
      setError(errText(e));
      return false;
    } finally {
      await reload?.();
      setBusy("");
    }
  };
  /** 逐个执行，全部试完再把失败的一起报出来 */
  const each = async <T,>(rows: T[], name: (r: T) => string, fn: (r: T) => Promise<unknown>) => {
    const bad: string[] = [];
    for (const r of rows) {
      try {
        await fn(r);
      } catch (e) {
        bad.push(`${name(r)}：${errText(e)}`);
      }
    }
    if (bad.length) throw new Error(t(`${rows.length - bad.length} 个成功，${bad.length} 个失败。${bad.join("；")}`, `${rows.length - bad.length} succeeded, ${bad.length} failed. ${bad.join("; ")}`));
  };
  const copy = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setError("");
      setOk(t("已复制", "Copied"));
    } catch {
      // 用 http 打开面板时浏览器不给剪贴板
      setOk("");
      setError(t("浏览器不允许复制，请手动选中内容复制。", "The browser blocked copying; select the text and copy it yourself."));
    }
  };
  const go = (key: string, id?: string) => {
    if (id) setDomainId(id);
    setTab(key);
    setSearch("");
    setError("");
    setOk("");
  };
  const open = (fn: () => void) => { setError(""); setOk(""); fn(); };
  const full = (addr: string) => (addr.includes("@") ? addr.trim() : `${addr.trim()}@${domain?.domain}`);
  const base = `/mail/domains/${currentId}`;

  const saveDomain = () => act("domain", async () => {
    const d = await api.post<Domain>("/mail/domains", { domain: (adding || "").trim() });
    await loadDomains();
    setAdding(null);
    setDomainId(d.id);
    setTab("dns");
    return d.dkim_public_key
      ? t(`域名 ${d.domain} 已添加。域名在面板的 DNS 里时，记录会自动添加；否则请照下面的列表到 DNS 服务商那里添加。`, `${d.domain} added. Records are created automatically if its zone is managed here; otherwise add the ones below at your DNS provider.`)
      : t(`域名 ${d.domain} 已添加，但 DKIM 密钥没有生成，发出的邮件不会带签名。请检查 OpenDKIM 服务后删除并重新添加这个域名。`, `${d.domain} added, but no DKIM key was generated, so mail will be unsigned. Check OpenDKIM, then remove and re-add the domain.`);
  });
  const saveAccount = async () => {
    if (!acc) return;
    const quota_mb = parseInt(acc.quota, 10) || 1024;
    if (await act("account", async () => {
      if (!acc.id) {
        await api.post(`${base}/accounts`, { email: full(acc.email), password: acc.password, display_name: acc.name.trim() || null, quota_mb });
        return t(`邮箱 ${full(acc.email)} 已创建`, `${full(acc.email)} created`);
      }
      // forward_to 传空字符串才会清掉转发；传 null 后端当作「不改」
      await api.put(`${base}/accounts/${acc.id}`, {
        ...(acc.password ? { password: acc.password } : {}),
        display_name: acc.name.trim(), quota_mb, forward_to: acc.forward.trim(),
        autoresponder_enabled: acc.auto, autoresponder_subject: acc.subject, autoresponder_body: acc.body,
      });
      return t(`邮箱 ${acc.email} 已保存`, `${acc.email} saved`);
    }, "", reloadDomain)) setAcc(null);
  };
  const saveAlias = async () => {
    if (!alias) return;
    if (await act("alias", () => api.post(`${base}/aliases`, { source_email: full(alias.source), destination_email: alias.dest.trim() }).then(() => {}), t("别名已添加", "Alias created"), reloadDomain)) setAlias(null);
  };
  const runImport = async () => {
    const left: string[] = [];
    const bad: string[] = [];
    let made = 0;
    const lines = importLines(bulk || "");
    setBusy("import");
    setError("");
    setOk("");
    for (const [i, line] of lines.entries()) {
      const [email, password, quota] = line.split(":").map((s) => s.trim());
      const quota_mb = quota ? Number(quota) : 1024;
      try {
        // 只报行号，不把整行写出来：里面有密码
        if (!email || !password || !Number.isInteger(quota_mb)) throw new Error(t("格式不对", "bad format"));
        await api.post(`${base}/accounts`, { email: full(email), password, quota_mb });
        made += 1;
      } catch (e) {
        left.push(line);
        bad.push(t(`第 ${i + 1} 行：${errText(e)}`, `line ${i + 1}: ${errText(e)}`));
      }
    }
    setBusy("");
    reloadDomain();
    if (bad.length) {
      setBulk(left.join("\n"));
      setError(t(`已创建 ${made} 个，${bad.length} 个失败（失败的留在下面，改好后可以再导入）。${bad.join("；")}`, `${made} created, ${bad.length} failed and kept below. ${bad.join("; ")}`));
    } else {
      setBulk(null);
      setOk(t(`已创建 ${made} 个邮箱`, `${made} mailboxes created`));
    }
  };
  const verifyDns = () => act("dns", async () => {
    const data = await api.get<DnsCheck>(`${base}/dns-check`);
    setCheck({ id: currentId, data });
  });
  const saveRelay = async () => {
    if (!relay) return;
    if (await act("relay", () => api.post("/mail/relay/configure", { host: relay.host.trim(), port: parseInt(relay.port, 10), username: relay.user, password: relay.pass }).then(() => {}), t("SMTP 中继已启用", "SMTP relay configured"), () => loadSvc("relay", "tls"))) setRelay(null);
  };
  const installWebmail = async () => {
    if (!webmail) return;
    if (await act("webmail", () => api.post("/mail/webmail/install", { domain: domain?.domain || "localhost", port: 8888, ...(webmail.host !== null ? { mail_host: webmail.host.trim() } : {}) }).then(() => {}), t("网页邮箱已安装", "Webmail installed"), () => loadSvc("webmail"))) setWebmail(null);
  };
  const installMail = async () => {
    const r = await api.post<{ install_id?: string }>("/mail/install", {});
    if (r.install_id) setInstallId(r.install_id);
  };

  const st = svc.status;
  const q = search.trim().toLowerCase();
  const unitNames = { postfix: "Postfix", dovecot: "Dovecot", opendkim: "OpenDKIM" };
  const stopped = st ? (["postfix", "dovecot", "opendkim"] as const).filter((k) => st[k] && !st[k]!.running).map((k) => unitNames[k]) : [];
  // 装了一半：软件包在，但安装程序的配置没写完。agent 这时会把 installed 也报成 false
  const halfway = !!st && st.configured === false && !!st.postfix?.installed;
  const mailProblem = !st ? "" : halfway
    ? t(`邮件服务器的软件已经装上，但配置没有完成${stopped.length ? `，${stopped.join("、")} 也没有运行` : ""}。请到「服务与设置」点「继续安装」。`, `The mail packages are installed but setup did not finish${stopped.length ? `, and ${stopped.join(", ")} is stopped` : ""}. Use Finish install under Services.`)
    : !st.installed ? t("邮件服务器还没有安装，装好以后才能添加域名和收发邮件。", "The mail server is not installed yet.")
    : !st.running ? (stopped.length ? t(`邮件服务器没有正常运行：${stopped.join("、")} 已停止。`, `The mail server is not running: ${stopped.join(", ")} stopped.`) : t("邮件服务器没有正常运行，请检查 Postfix、Dovecot、OpenDKIM 服务。", "The mail server is not running; check Postfix, Dovecot and OpenDKIM.")) : "";

  const domainColumns: BtColumn<Domain>[] = [
    { key: "domain", title: t("域名", "Domain"), sort: (d) => d.domain, render: (d) => <button type="button" className="bt-link font-medium" onClick={() => go("accounts", d.id)}>{d.domain}</button> },
    {
      key: "enabled", title: t("状态", "Status"),
      render: (d) => <BtState on={d.enabled} onText={t("正常", "Enabled")} offText={t("已停用", "Disabled")} title={isAdmin ? (d.enabled ? t("点击停用", "Click to disable") : t("点击启用", "Click to enable")) : undefined}
        onClick={!isAdmin ? undefined : () => setAsk({
          title: d.enabled ? t("停用域名", "Disable domain") : t("启用域名", "Enable domain"), ok: d.enabled ? t("停用", "Disable") : t("启用", "Enable"), safe: !d.enabled,
          done: d.enabled ? t(`${d.domain} 已停用`, `${d.domain} disabled`) : t(`${d.domain} 已启用`, `${d.domain} enabled`),
          text: d.enabled
            ? t(`确定停用「${d.domain}」吗？停用后本机不再接收发往这个域名的邮件；邮箱账号和已有邮件都保留，随时可以重新启用。`, `Disable ${d.domain}? This server stops accepting mail for it. Mailboxes and stored mail are kept, and you can enable it again.`)
            : t(`确定启用「${d.domain}」吗？启用后本机重新接收发往这个域名的邮件。`, `Enable ${d.domain}? This server accepts mail for it again.`),
          run: () => api.put(`/mail/domains/${d.id}`, { enabled: !d.enabled }), reload: loadDomains,
        })} />,
    },
    { key: "dkim", title: "DKIM", render: (d) => (d.dkim_public_key ? <span className="text-rust-400">{t("已生成", "Ready")}</span> : <span className="text-danger-500">{t("没有密钥", "No key")}</span>) },
    { key: "time", title: t("添加时间", "Added"), sort: (d) => d.created_at, render: (d) => localTime(d.created_at) },
    {
      key: "ops", title: t("操作", "Actions"), align: "right",
      render: (d) => <BtActions actions={[
        { label: t("邮箱", "Mailboxes"), onClick: () => go("accounts", d.id) },
        { label: t("别名", "Aliases"), onClick: () => go("aliases", d.id) },
        { label: t("DNS 记录", "DNS"), onClick: () => go("dns", d.id) },
        // 域名由管理员给、由管理员收；站点所有者只管域名下面的邮箱
        ...(isAdmin ? [{ label: t("删除", "Delete"), danger: true, onClick: () => setAsk({
          title: t("删除域名", "Delete domain"), ok: t("删除", "Delete"), done: t(`域名 ${d.domain} 已删除`, `${d.domain} deleted`),
          text: t(`确定删除邮件域名「${d.domain}」吗？它下面的邮箱账号、别名和 DKIM 密钥会一起删除，不能恢复；服务器上已经收到的邮件文件不会删。如果这个域名的 DNS 由面板管理，面板自动添加的 MX、SPF、DMARC、DKIM 记录会一起删掉；A 记录和其他记录保留，不影响网站。`, `Delete ${d.domain}? Its mailboxes, aliases and DKIM key are removed for good; stored mail files stay on the server. If the panel manages this domain's DNS, the MX, SPF, DMARC and DKIM records it added are deleted too; the A record and all others stay, so the website is not affected.`),
          run: () => api.delete(`/mail/domains/${d.id}`), reload: loadDomains,
        }) }] : []),
      ]} />,
    },
  ];
  const removeAccounts = (rows: Account[]) => setAsk({
    title: t("删除邮箱", "Delete mailbox"), ok: t("删除", "Delete"), done: t(`已删除 ${rows.length} 个邮箱`, `${rows.length} deleted`),
    text: t(`确定删除 ${rows.map((a) => a.email).join("、")} 吗？账号立即不能登录和收信，密码和设置不能恢复。服务器上的邮件文件不会删，以后重新创建同名邮箱还能看到旧邮件。`, `Delete ${rows.map((a) => a.email).join(", ")}? Sign-in and delivery stop at once and the settings are gone. The mail files stay on the server and reappear if the same address is created again.`),
    run: () => each(rows, (a) => a.email, (a) => api.delete(`${base}/accounts/${a.id}`)), reload: reloadDomain,
  });
  const backupAccounts = (rows: Account[]) => { void act("backup", () => each(rows, (a) => a.email, (a) => api.post("/mail/backup", { email: a.email })), t(`已备份 ${rows.length} 个邮箱，可以在「邮箱备份」里查看`, `${rows.length} backed up; see Backups`), () => loadList("backups")); };
  const accountColumns: BtColumn<Account>[] = [
    {
      key: "email", title: t("邮箱", "Mailbox"), sort: (a) => a.email,
      render: (a) => <span className="inline-flex items-center gap-2"><span className="font-medium text-dark-50">{a.email}</span>{a.forward_to && <span className="bt-tag" title={a.forward_to}>{t("转发", "Forward")}</span>}{a.autoresponder_enabled && <span className="bt-tag">{t("自动回复", "Auto-reply")}</span>}</span>,
    },
    { key: "name", title: t("名称", "Name"), render: (a) => a.display_name || "-" },
    {
      key: "enabled", title: t("状态", "Status"),
      render: (a) => <BtState on={a.enabled} onText={t("正常", "Enabled")} offText={t("已停用", "Disabled")} title={a.enabled ? t("点击停用", "Click to disable") : t("点击启用", "Click to enable")}
        onClick={() => {
          const run = () => api.put(`${base}/accounts/${a.id}`, { enabled: !a.enabled });
          if (!a.enabled) void act("toggle", () => run().then(() => {}), t(`${a.email} 已启用`, `${a.email} enabled`), reloadDomain);
          else setAsk({ title: t("停用邮箱", "Disable mailbox"), ok: t("停用", "Disable"), done: t(`${a.email} 已停用`, `${a.email} disabled`), run, reload: reloadDomain,
            text: t(`确定停用「${a.email}」吗？停用后不能登录，发来的邮件会被退回，转发也会停；已有邮件保留，随时可以重新启用。`, `Disable ${a.email}? It can no longer sign in, incoming mail is refused and forwarding stops. Stored mail is kept and you can enable it again.`) });
        }} />,
    },
    {
      key: "quota", title: t("已用 / 容量", "Used / quota"), sort: (a) => storage[a.email] ?? a.quota_mb,
      render: (a) => {
        const used = storage[a.email];
        if (used === undefined) return mb(a.quota_mb);
        const pct = Math.min(100, (used / a.quota_mb) * 100);
        return <span className="bt-bar"><span className="bt-bar-track"><span style={{ width: `${pct}%`, background: pct >= 90 ? "#c62828" : pct >= 80 ? "#c2710c" : "#1f9d3d" }} /></span><span>{mb(used)} / {mb(a.quota_mb)}</span></span>;
      },
    },
    { key: "time", title: t("创建时间", "Created"), sort: (a) => a.created_at, render: (a) => localTime(a.created_at) },
    {
      key: "ops", title: t("操作", "Actions"), align: "right",
      render: (a) => <BtActions actions={[
        { label: t("编辑", "Edit"), onClick: () => open(() => setAcc({ id: a.id, email: a.email, password: "", name: a.display_name || "", quota: String(a.quota_mb), forward: a.forward_to || "", auto: a.autoresponder_enabled, subject: a.autoresponder_subject || "", body: a.autoresponder_body || "" })) },
        ...(isAdmin ? [{ label: t("备份", "Back up"), disabled: !!busy, onClick: () => backupAccounts([a]) }] : []),
        { label: t("删除", "Delete"), danger: true, onClick: () => removeAccounts([a]) },
      ]} />,
    },
  ];
  const removeAliases = (rows: Alias[]) => setAsk({
    title: t("删除别名", "Delete alias"), ok: t("删除", "Delete"), done: t(`已删除 ${rows.length} 个别名`, `${rows.length} deleted`),
    text: t(`确定删除别名 ${rows.map((a) => a.source_email).join("、")} 吗？发往这些地址的邮件不再转到目标邮箱。需要时可以重新添加。`, `Delete ${rows.map((a) => a.source_email).join(", ")}? Mail to these addresses is no longer redirected. You can add them again.`),
    run: () => each(rows, (a) => a.source_email, (a) => api.delete(`${base}/aliases/${a.id}`)), reload: reloadDomain,
  });
  const aliasColumns: BtColumn<Alias>[] = [
    { key: "src", title: t("别名地址", "Alias"), sort: (a) => a.source_email, render: (a) => <span className="font-medium text-dark-50">{a.source_email}</span> },
    { key: "dst", title: t("转到", "Deliver to"), sort: (a) => a.destination_email, render: (a) => <span className="whitespace-normal break-all">{a.destination_email}</span> },
    { key: "time", title: t("添加时间", "Added"), sort: (a) => a.created_at, render: (a) => localTime(a.created_at) },
    { key: "ops", title: t("操作", "Actions"), align: "right", render: (a) => <BtActions actions={[{ label: t("删除", "Delete"), danger: true, onClick: () => removeAliases([a]) }]} /> },
  ];
  const dnsCheck = check?.id === currentId ? check.data : null;
  const dnsUse = (r: Dns) => ({
    A: t("别的邮件服务器连接的地址，不能开 CDN 代理", "The address other mail servers connect to; must not be proxied"),
    MX: t("收信：发往这个域名的邮件送到哪里", "Where mail for the domain is delivered"),
    SPF: t("允许本机代表这个域名发信", "Authorises this server to send for the domain"),
    DMARC: t("SPF 或 DKIM 不通过时让对方怎么处理", "What receivers do when SPF or DKIM fails"),
    DKIM: t("对方用来验证签名的公钥", "The public key that verifies our signature"),
  }[dnsLabel(r)] || r.description);
  const dnsState = (r: Dns) => {
    const s = dnsCheck?.checks.find((c) => c.host === r.name && c.type === dnsLabel(r))?.status;
    if (s === "pass") return <span className="text-rust-400">{t("已生效", "Verified")}</span>;
    if (s === "fail") return <span className="text-danger-500">{t("没有或指向别处", "Missing or points elsewhere")}</span>;
    // 查不出来不等于没有这条记录
    return <span className="text-dark-300">{dnsCheck ? t("没能检测", "Could not check") : t("未检测", "Not checked")}</span>;
  };
  const dnsColumns: BtColumn<Dns>[] = [
    { key: "type", title: t("类型", "Type"), render: (r) => <span>{r.type}{dnsLabel(r) !== r.type && <span className="bt-tag ml-2">{dnsLabel(r)}</span>}</span> },
    { key: "name", title: t("主机记录", "Name"), render: (r) => <span className="font-mono">{r.name}</span> },
    { key: "content", title: t("记录值", "Value"), render: (r) => <span className="font-mono whitespace-normal break-all inline-block min-w-60">{r.content}</span> },
    { key: "use", title: t("用途", "Purpose"), render: (r) => <span className="whitespace-normal inline-block min-w-40">{dnsUse(r)}</span> },
    ...(isAdmin ? [{ key: "state", title: t("检测结果", "Check"), render: dnsState }] : []),
    { key: "ops", title: t("操作", "Actions"), align: "right", render: (r) => <BtActions actions={[{ label: t("复制记录值", "Copy value"), onClick: () => { void copy(r.content); } }]} /> },
  ];
  const removeQueued = (rows: Queued[]) => setAsk({
    title: t("删除排队邮件", "Delete queued mail"), ok: t("删除", "Delete"), done: t(`已删除 ${rows.length} 封`, `${rows.length} deleted`),
    text: t(`确定删除队列里的 ${rows.length} 封邮件吗？它们不会再投递，也不会通知发件人，不能恢复。`, `Delete ${rows.length} queued message(s)? They will not be delivered, senders are not told, and this cannot be undone.`),
    run: () => each(rows, (m) => m.id, (m) => api.delete(`/mail/queue/${encodeURIComponent(m.id)}`)), reload: () => loadList("queue"),
  });
  const queueColumns: BtColumn<Queued>[] = [
    { key: "id", title: "ID", render: (m) => <span className="font-mono">{m.id}</span> },
    { key: "from", title: t("发件人", "From"), sort: (m) => m.sender, render: (m) => m.sender },
    { key: "to", title: t("收件人", "To"), render: (m) => <span className="whitespace-normal break-all">{m.recipients || "-"}</span> },
    { key: "size", title: t("大小（字节）", "Size (bytes)"), sort: (m) => Number(m.size) || 0, render: (m) => m.size },
    { key: "time", title: t("进入队列", "Queued at"), render: (m) => m.arrival_time },
    { key: "status", title: t("状态", "Status"), sort: (m) => m.status, render: (m) => ({ active: t("投递中", "Sending"), hold: t("已挂起", "On hold"), deferred: t("等待重试", "Deferred") }[m.status] || m.status) },
    { key: "ops", title: t("操作", "Actions"), align: "right", render: (m) => <BtActions actions={[{ label: t("删除", "Delete"), danger: true, onClick: () => removeQueued([m]) }]} /> },
  ];
  const removeBackups = (rows: Backup[]) => setAsk({
    title: t("删除邮箱备份", "Delete backup"), ok: t("删除", "Delete"), done: t(`已删除 ${rows.length} 份备份`, `${rows.length} deleted`),
    text: t(`确定删除 ${rows.map((b) => `${b.email}（${localTime(b.time)}）`).join("、")} 的备份吗？删除后不能恢复，邮箱里的邮件不受影响。`, `Delete the backup of ${rows.map((b) => `${b.email} (${localTime(b.time)})`).join(", ")}? This cannot be undone; the mailboxes are not touched.`),
    run: () => each(rows, (b) => b.email, (b) => api.post("/mail/backups/delete", { file: b.file })), reload: () => loadList("backups"),
  });
  const backupColumns: BtColumn<Backup>[] = [
    { key: "email", title: t("邮箱", "Mailbox"), sort: (b) => b.email, render: (b) => <span className="font-medium text-dark-50">{b.email}</span> },
    { key: "size", title: t("大小", "Size"), sort: (b) => b.size, render: (b) => (b.size >= 1048576 ? `${(b.size / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(b.size / 1024))} KB`) },
    { key: "time", title: t("备份时间", "Created"), sort: (b) => b.time, render: (b) => localTime(b.time) },
    { key: "file", title: t("文件", "File"), render: (b) => <span className="font-mono">{b.file}</span> },
    {
      key: "ops", title: t("操作", "Actions"), align: "right",
      render: (b) => <BtActions actions={[
        { label: t("恢复", "Restore"), onClick: () => setAsk({
          title: t("恢复邮箱", "Restore mailbox"), ok: t("恢复", "Restore"), done: t(`${b.email} 已恢复`, `${b.email} restored`),
          text: t(`确定把「${b.email}」恢复到 ${localTime(b.time)} 的备份吗？备份里的邮件会解压回邮箱目录，同名文件被覆盖；备份之后新收到的邮件会保留，备份之后删掉的邮件会重新出现。恢复后不能撤销，建议先再备份一次。`, `Restore ${b.email} from ${localTime(b.time)}? The backup is unpacked over the mailbox: files of the same name are overwritten, newer mail stays, and mail deleted since comes back. This cannot be undone; back up again first.`),
          run: () => api.post("/mail/restore", { email: b.email, file: b.file }), reload: loadStorage,
        }) },
        { label: t("删除", "Delete"), danger: true, onClick: () => removeBackups([b]) },
      ]} />,
    },
  ];

  const tlsName = (v: string) => ({ may: t("能加密就加密", "Opportunistic"), encrypt: t("必须加密", "Required"), none: t("不加密", "Off") }[v] || v || t("未设置", "Not set"));
  const setTls = (level: "encrypt" | "may") => setAsk({
    title: level === "encrypt" ? t("强制加密", "Require TLS") : t("改为能加密就加密", "Opportunistic TLS"), ok: t("确定", "OK"), done: t("加密设置已保存", "TLS setting saved"),
    text: level === "encrypt"
      ? t("确定强制加密吗？不支持加密的服务器将不能给你发信，你也不能发信给它们。随时可以改回来。", "Require TLS both ways? Servers without TLS can no longer send to you or receive from you. You can change this back.")
      : t("确定改为「能加密就加密」吗？对方不支持加密时，邮件会以明文传输。随时可以改回来。", "Use TLS only when available? Mail to and from servers without TLS travels in plain text. You can change this back.") + (level === "may" && svc.relay?.configured ? t("你启用了 SMTP 中继，改了以后连接中继也不再强制加密，中继密码可能以明文发送。", " An SMTP relay is configured; its connection, including the password, is no longer forced to be encrypted.") : ""),
    run: () => api.post("/mail/tls/enforce", { inbound: level, outbound: level }), reload: () => loadSvc("tls"),
  });
  const unitState = (u: Unit) => (u.installed ? <BtState on={u.running} onText={t("运行中", "Running")} offText={t("已停止", "Stopped")} /> : <span className="text-dark-300">{t("未安装", "Not installed")}</span>);
  const rateName = (r: string) => r.replace("/hour", t(" 封/小时", " / hour")).replace("/day", t(" 封/天", " / day"));
  const wait = (key: string, label: string) => (busy === key ? t("处理中…", "Working…") : label);
  const services: { key: keyof Svc | "rbl"; name: string; state: ReactNode; note: ReactNode; ops: ReactNode }[] = [
    {
      key: "status", name: t("邮件服务器", "Mail server"), state: st && (halfway ? <span className="bt-state off">{t("安装未完成", "Setup unfinished")}</span> : unitState(st)),
      note: st && <span className="inline-flex flex-wrap gap-x-4">{(["postfix", "dovecot", "opendkim"] as const).map((k) => st[k] && <span key={k}>{unitNames[k]} {unitState(st[k]!)}</span>)}</span>,
      ops: st && (st.installed && st.running
        ? <Link className="bt-link" to="/settings?tab=services">{t("卸载", "Uninstall")}</Link>
        : <BtActions actions={[{ label: (halfway ? t("继续安装", "Finish install") : st.installed ? t("重新安装", "Reinstall") : t("安装", "Install")), disabled: !!busy, onClick: () => setAsk({
          title: t("安装邮件服务器", "Install mail server"), ok: t("安装", "Install"), done: t("已开始安装邮件服务器", "Mail server install started"), safe: true,
          text: t("会在当前节点上安装 Postfix、Dovecot、OpenDKIM，写入它们的配置并放行邮件端口。如果这台机器上已经有自己配置的 Postfix 或 Dovecot，面板的设置会加进它的配置里，原来的收发信可能受影响。需要几分钟。", "Installs Postfix, Dovecot and OpenDKIM on the current node, writes their configuration and opens the mail ports. Its settings are added to any Postfix or Dovecot setup already there, which may change how that behaves. Takes a few minutes."),
          run: installMail, reload: () => loadSvc("status", "tls"),
        }) }]} />),
    },
    {
      key: "rspamd", name: t("反垃圾（Rspamd）", "Spam filter (Rspamd)"), state: svc.rspamd && unitState(svc.rspamd), note: t("给收到的邮件打分，拦截垃圾邮件", "Scores incoming mail and blocks spam"),
      ops: svc.rspamd && <BtActions actions={[!svc.rspamd.installed
        ? { label: wait("rspamd", t("安装", "Install")), disabled: !!busy, onClick: () => setAsk({ title: t("安装反垃圾", "Install Rspamd"), ok: t("安装", "Install"), done: t("反垃圾已安装", "Rspamd installed"), safe: true, text: t("会安装 Rspamd 和 Redis，并接到 Postfix 上。需要几分钟，期间不要关闭页面。", "Installs Rspamd and Redis and connects them to Postfix. Takes a few minutes; keep this page open."), run: () => api.post("/mail/rspamd/install", {}), reload: () => loadSvc("rspamd") }) }
        : svc.rspamd.running
          ? { label: t("停用", "Disable"), danger: true, onClick: () => setAsk({ title: t("停用反垃圾", "Disable spam filter"), ok: t("停用", "Disable"), done: t("反垃圾已停用", "Spam filter disabled"), text: t("确定停用反垃圾吗？邮件照常收发，但不再过滤垃圾邮件；开机也不会自动启动。随时可以重新启用。", "Disable the spam filter? Mail keeps flowing but is no longer filtered, and it does not start at boot. You can enable it again."), run: () => api.post("/mail/rspamd/toggle", { enable: false }), reload: () => loadSvc("rspamd") }) }
          : { label: wait("rspamd", t("启用", "Enable")), disabled: !!busy, onClick: () => { void act("rspamd", () => api.post("/mail/rspamd/toggle", { enable: true }).then(() => {}), t("已发出启用命令，结果以左边的状态为准", "Enable requested; see the state on the left"), () => loadSvc("rspamd")); } }]} />,
    },
    {
      key: "webmail", name: t("网页邮箱（Roundcube）", "Webmail (Roundcube)"), state: svc.webmail && unitState(svc.webmail), note: t("在浏览器里收发邮件，地址是面板地址后加 /webmail/", "Read and send mail in the browser at /webmail/ on the panel address"),
      ops: svc.webmail && (svc.webmail.installed ? (
        <span className="inline-flex items-center">
          {svc.webmail.running && <><a className="bt-link" href="/webmail/" target="_blank" rel="noopener noreferrer">{t("打开", "Open")}</a><span className="bt-actions-sep" aria-hidden="true">|</span></>}
          <button type="button" className="bt-link bt-link-danger" onClick={() => setAsk({ title: t("卸载网页邮箱", "Remove webmail"), ok: t("卸载", "Remove"), done: t("网页邮箱已卸载", "Webmail removed"), text: t("确定卸载网页邮箱吗？/webmail/ 会打不开，邮件和邮箱账号不受影响。通讯录等个人设置留在服务器上，重新安装后还在。", "Remove webmail? /webmail/ stops working; mail and mailboxes are not touched. Contacts and preferences stay on the server and return after a reinstall."), run: () => api.post("/mail/webmail/remove", {}), reload: () => loadSvc("webmail") })}>{t("卸载", "Remove")}</button>
        </span>
      ) : <BtActions actions={[{ label: t("安装", "Install"), disabled: !!busy, onClick: () => open(() => setWebmail({ host: null })) }]} />),
    },
    {
      key: "relay", name: t("SMTP 中继", "SMTP relay"), state: svc.relay && <BtState on={svc.relay.configured} onText={t("已启用", "On")} offText={t("直接投递", "Direct delivery")} />,
      note: svc.relay?.configured ? <span className="font-mono">{svc.relay.relayhost}</span> : t("云厂商封了 25 端口，或本机 IP 信誉不好时，把发信交给第三方", "Send through a third party when port 25 is blocked or the IP has a poor reputation"),
      ops: svc.relay && <BtActions actions={[
        { label: svc.relay.configured ? t("修改", "Change") : t("设置", "Configure"), onClick: () => open(() => setRelay(newRelay())) },
        ...(svc.relay.configured ? [{ label: t("移除", "Remove"), danger: true, onClick: () => setAsk({ title: t("移除 SMTP 中继", "Remove relay"), ok: t("移除", "Remove"), done: t("中继已移除，改为直接投递", "Relay removed; mail is delivered directly"), text: t("确定移除 SMTP 中继吗？之后邮件由本机直接投递，保存的中继账号密码会删除，再用要重新填写；发信的加密设置也会一起清掉，需要的话在下面重新设置。", "Remove the relay? Mail is then delivered directly and the stored credentials are deleted. The outbound TLS setting is cleared too; set it again below if you need it."), run: () => api.post("/mail/relay/remove", {}), reload: () => loadSvc("relay", "tls") }) }] : []),
      ]} />,
    },
    {
      key: "rate", name: t("发信限速", "Rate limit"), state: svc.rate && (svc.rate.configured ? rateName(svc.rate.rate) : t("不限速", "No limit")), note: t("按收件域名算：控制发往同一个域名的两次投递之间的间隔，不是总量上限", "Per destination domain: spaces out deliveries to the same domain; it is not a total cap"),
      ops: svc.rate && (
        <span className="inline-flex items-center gap-2">
          <select className="bt-select" value={rate} onChange={(e) => setRate(e.target.value)} aria-label={t("发信限速", "Rate limit")}>{RATES.map((r) => <option key={r} value={r}>{rateName(r)}</option>)}</select>
          <BtActions actions={[
            { label: wait("rate", t("保存", "Save")), disabled: !!busy, onClick: () => { void act("rate", () => api.post("/mail/rate-limit/set", { rate }).then(() => {}), t("限速已保存", "Rate limit saved"), () => loadSvc("rate")); } },
            ...(svc.rate.configured ? [{ label: t("取消限速", "Remove"), danger: true, onClick: () => setAsk({ title: t("取消限速", "Remove rate limit"), ok: t("取消限速", "Remove"), done: t("已取消限速", "Rate limit removed"), text: t("确定取消发信限速吗？排队的邮件会立即全速投递。随时可以重新设置。", "Remove the limit? Queued mail is delivered at full speed. You can set it again."), run: () => api.post("/mail/rate-limit/remove"), reload: () => loadSvc("rate") }) }] : []),
          ]} />
        </span>
      ),
    },
    {
      key: "tls", name: t("传输加密（TLS）", "TLS"), state: svc.tls && (svc.tls.inbound_enforced && svc.tls.outbound_enforced ? <span className="bt-state on">{t("已强制", "Enforced")}</span> : <span>{t("未强制", "Not enforced")}</span>),
      note: svc.tls && t(`收信：${tlsName(svc.tls.inbound_tls)}；发信：${tlsName(svc.tls.outbound_tls)}`, `Inbound: ${tlsName(svc.tls.inbound_tls)}; outbound: ${tlsName(svc.tls.outbound_tls)}`),
      ops: svc.tls && <BtActions actions={[
        ...(svc.tls.inbound_enforced && svc.tls.outbound_enforced ? [] : [{ label: t("强制加密", "Enforce"), onClick: () => setTls("encrypt") }]),
        ...(svc.tls.inbound_enforced || svc.tls.outbound_enforced || !svc.tls.outbound_tls ? [{ label: t("能加密就加密", "Opportunistic"), onClick: () => setTls("may") }] : []),
      ] as BtAction[]} />,
    },
    {
      key: "rbl", name: t("IP 黑名单", "IP reputation"),
      state: !rbl ? t("未检测", "Not checked") : rbl.status === "clean" ? <span className="bt-state on">{t("没有被列入", "Clean")}</span> : rbl.status === "listed" ? <span className="bt-state off">{t(`被 ${rbl.listed_count} 个名单列入`, `${rbl.listed_count} listed`)}</span> : <span>{t(`${rbl.total_count} 个里有 ${rbl.total_count - rbl.checked_count} 个没能检测`, `Could not check ${rbl.total_count - rbl.checked_count} of ${rbl.total_count}`)}</span>,
      note: rbl && rbl.status !== "clean" ? (
        <span className="whitespace-normal inline-block"><span className="font-mono">{rbl.ip}</span>：{rbl.results.map((r) => <span key={r.rbl} className={`mr-3 inline-block ${r.listed ? "text-danger-500" : r.checked ? "text-rust-400" : "text-dark-300"}`}>{r.name} {r.listed ? t("已列入", "listed") : r.checked ? t("正常", "clean") : r.refused ? t("拒绝查询（公共 DNS 被限制，要用本地解析）", "refused (use a local resolver)") : t("没有应答", "no answer")}</span>)}</span>
      ) : t("检查本机 IP 是否在常见的垃圾邮件黑名单里", "Checks whether this server's IP is on common blocklists"),
      ops: <BtActions actions={[{ label: busy === "rbl" ? t("检测中…", "Checking…") : t("检测", "Check"), disabled: !!busy, onClick: () => { void act("rbl", async () => { setRbl(await api.get<Rbl>("/mail/blacklist-check")); }); } }]} />,
    },
  ];

  const formOpen = adding !== null || !!acc || !!alias || bulk !== null || !!relay || !!webmail;
  const notices = (
    <>
      {error && <div className="mb-3"><BtNotice kind="error" onClose={() => setError("")}>{error}</BtNotice></div>}
      {ok && <div className="mb-3"><BtNotice kind="ok" onClose={() => setOk("")}>{ok}</BtNotice></div>}
    </>
  );
  const formError = error && <div className="mb-4"><BtNotice kind="error">{error}</BtNotice></div>;
  const failed = (msg: string) => t(`加载失败：${msg}`, `Failed to load: ${msg}`);
  const foot = (close: () => void, save: () => void, key: string, disabled: boolean, label?: string) => (
    <><BtBtn onClick={close}>{t("取消", "Cancel")}</BtBtn><BtBtn kind="primary" disabled={disabled || busy === key} onClick={save}>{busy === key ? t("处理中…", "Working…") : label || t("确定", "OK")}</BtBtn></>
  );
  const picker = domains && domains.length > 0 && (
    <select className="bt-select" value={currentId} onChange={(e) => { setDomainId(e.target.value); setOk(""); setError(""); }} aria-label={t("选择域名", "Domain")}>
      {domains.map((d) => <option key={d.id} value={d.id}>{d.domain}</option>)}
    </select>
  );
  // 站点所有者不能自己添加域名，空列表里要告诉他找谁，而不是让他「添加一个」
  const noDomains = domainsErr ? failed(domainsErr) : isAdmin ? t("还没有邮件域名，点「添加域名」开始", "No mail domains yet; add one to start") : t("还没有邮件域名。管理员添加了和你网站同名的邮件域名后，会出现在这里，你可以自己管理它的邮箱和别名。", "No mail domains yet. When an administrator adds one matching your site, it appears here and you manage its mailboxes and aliases.");
  const perDomain = ["accounts", "aliases", "dns"].includes(tab);
  const editing = !!acc?.id;

  return (
    <BtPage>
      <BtTabs active={tab} onChange={(k) => go(k)}
        tabs={[
          { key: "domains", label: t("域名", "Domains"), count: domains?.length },
          { key: "accounts", label: t("邮箱", "Mailboxes") },
          { key: "aliases", label: t("别名转发", "Aliases") },
          { key: "dns", label: t("DNS 记录", "DNS records") },
          ...(isAdmin ? [
            { key: "queue", label: t("发送队列", "Queue") },
            { key: "logs", label: t("邮件日志", "Logs") },
            { key: "backups", label: t("邮箱备份", "Backups") },
            { key: "service", label: t("服务与设置", "Services") },
          ] : []),
        ]}
        right={<Link className="bt-link" to="/mail?view=orig">{t("原版页面", "Original page")}</Link>} />
      <BtCard>
        {!formOpen && notices}
        {isAdmin && tab !== "service" && (svcErr.status || mailProblem) && (
          <div className="mb-3"><BtNotice kind={svcErr.status ? "error" : "info"}>
            {svcErr.status ? t(`读不到邮件服务器的状态：${svcErr.status}`, `Could not read the mail server status: ${svcErr.status}`) : mailProblem}{" "}
            <button type="button" className="bt-link" onClick={() => go("service")}>{t("去服务与设置", "Open services")}</button>
          </BtNotice></div>
        )}

        {tab === "domains" && (
          <>
            <BtToolbar>
              {isAdmin && <BtBtn kind="primary" disabled={!st?.installed} title={st?.installed ? undefined : t("先安装邮件服务器", "Install the mail server first")} onClick={() => open(() => setAdding(""))}>{t("添加域名", "Add domain")}</BtBtn>}
              <span className="flex-1" />
              <BtSearch value={search} onChange={setSearch} placeholder={t("请输入域名", "Search domains")} />
              <BtBtn onClick={() => { void loadDomains(); if (isAdmin) void loadSvc("status"); }}>{t("刷新", "Refresh")}</BtBtn>
            </BtToolbar>
            <BtTable rows={(domains || []).filter((d) => !q || d.domain.includes(q))} columns={domainColumns} rowKey={idKey} loading={domains === null} empty={q && !domainsErr ? undefined : noDomains} />
            <ul className="bt-tips mt-3">
              <li>{t("某个账号名下有同域名的网站时，他也能管理这个邮件域名下的邮箱和别名。", "The owner of a site with the same domain can manage its mailboxes and aliases.")}</li>
              <li>{t("收发邮件需要放行 25、465、587、993 端口，很多云厂商默认封 25 端口，要单独申请。", "Mail needs ports 25, 465, 587 and 993; many cloud providers block 25 by default.")}</li>
            </ul>
          </>
        )}

        {perDomain && !domain && <div className="bt-empty">{domains === null ? t("加载中…", "Loading…") : noDomains}</div>}

        {tab === "accounts" && domain && (
          <>
            <BtToolbar>
              <BtBtn kind="primary" onClick={() => open(() => setAcc(newAccount()))}>{t("添加邮箱", "Add mailbox")}</BtBtn>
              <BtBtn onClick={() => open(() => setBulk(""))}>{t("批量导入", "Bulk import")}</BtBtn>
              {picker}
              <span className="flex-1" />
              <BtSearch value={search} onChange={setSearch} placeholder={t("请输入邮箱或名称", "Search mailboxes")} />
              <BtBtn onClick={reloadDomain}>{t("刷新", "Refresh")}</BtBtn>
            </BtToolbar>
            <BtTable rows={(cur.accounts || []).filter((a) => !q || a.email.includes(q) || (a.display_name || "").toLowerCase().includes(q))} columns={accountColumns} rowKey={idKey} loading={cur.accounts === null}
              empty={cur.errors.accounts ? failed(cur.errors.accounts) : t("还没有邮箱", "No mailboxes yet")}
              batch={[...(isAdmin ? [{ key: "backup", label: t("备份", "Back up"), run: backupAccounts }] : []), { key: "delete", label: t("删除", "Delete"), run: removeAccounts }]} />
            <ul className="bt-tips mt-3">
              <li>{t(`客户端设置：账号填完整邮箱地址；收信 IMAP 993（SSL），发信 SMTP 587（STARTTLS）。`, "Client setup: sign in with the full address; IMAP 993 (SSL), SMTP 587 (STARTTLS).")}</li>
            </ul>
          </>
        )}

        {tab === "aliases" && domain && (
          <>
            <BtToolbar>
              <BtBtn kind="primary" onClick={() => open(() => setAlias({ source: "", dest: "" }))}>{t("添加别名", "Add alias")}</BtBtn>
              {picker}
              <span className="flex-1" />
              <BtSearch value={search} onChange={setSearch} placeholder={t("请输入地址", "Search aliases")} />
              <BtBtn onClick={reloadDomain}>{t("刷新", "Refresh")}</BtBtn>
            </BtToolbar>
            <BtTable rows={(cur.aliases || []).filter((a) => !q || a.source_email.includes(q) || a.destination_email.includes(q))} columns={aliasColumns} rowKey={idKey} loading={cur.aliases === null}
              empty={cur.errors.aliases ? failed(cur.errors.aliases) : t("还没有别名", "No aliases yet")} batch={[{ key: "delete", label: t("删除", "Delete"), run: removeAliases }]} />
          </>
        )}

        {tab === "dns" && domain && (
          <>
            <BtToolbar>
              {isAdmin && <BtBtn kind="primary" disabled={!!busy} onClick={() => { void verifyDns(); }}>{busy === "dns" ? t("检测中…", "Checking…") : t("检测是否生效", "Verify DNS")}</BtBtn>}
              {picker}
              <span className="flex-1" />
              <BtBtn onClick={reloadDomain}>{t("刷新", "Refresh")}</BtBtn>
            </BtToolbar>
            {dnsCheck && (
              <div className="mb-3"><BtNotice kind={dnsCheck.all_pass ? "ok" : "info"}>
                {dnsCheck.all_pass ? t("所有记录都已生效。", "All records verified.") : t(`${dnsCheck.checks.length} 条记录里有 ${dnsCheck.checks.filter((c) => c.status === "pass").length} 条已生效。`, `${dnsCheck.checks.filter((c) => c.status === "pass").length} of ${dnsCheck.checks.length} records verified.`)}
                {!dnsCheck.all_pass && dnsCheck.prereq && dnsCheck.prereq.state !== "satisfied" && <div className="mt-1 whitespace-pre-line">{dnsCheck.prereq.title} {dnsCheck.prereq.detail}</div>}
              </BtNotice></div>
            )}
            <BtTable rows={cur.dns || []} columns={dnsColumns} rowKey={dnsKey} loading={cur.dns === null} empty={cur.errors.dns ? failed(cur.errors.dns) : t("没有 DNS 记录", "No DNS records")} />
            <ul className="bt-tips mt-3">
              <li>{t("把这些记录加到域名的 DNS 服务商那里，少了任何一条，邮件都可能收不到或进垃圾箱。改完后要等几分钟到几小时才生效。", "Add these at your DNS provider; a missing one can cost you delivery. Changes take minutes to hours.")}</li>
              {cur.dns?.some((r) => r.content.includes("your-server-ip")) && <li>{t("还不知道这台服务器的公网 IP，记录值里的 your-server-ip 要换成真实 IP。", "The server's public IP is unknown; replace your-server-ip with the real one.")}</li>}
              {!domain.dkim_public_key && <li>{t("这个域名没有 DKIM 密钥，所以列表里没有 DKIM 记录。", "This domain has no DKIM key, so no DKIM record is listed.")}</li>}
              <li>{t("另外建议请服务器商把 IP 的反向解析（PTR）设为邮件域名。", "Also ask your host to point the IP's reverse DNS (PTR) at the mail domain.")}</li>
            </ul>
          </>
        )}

        {tab === "queue" && isAdmin && (
          <>
            <BtToolbar>
              <BtBtn kind="primary" disabled={!!busy} onClick={() => { void act("flush", () => api.post("/mail/queue/flush", {}).then(() => {}), t("已让队列里的邮件立即重试", "Queue flushed"), () => loadList("queue")); }}>{t("立即重试全部", "Flush all")}</BtBtn>
              <span className="flex-1" />
              <BtSearch value={search} onChange={setSearch} placeholder={t("请输入发件人或收件人", "Search queue")} />
              <BtBtn onClick={() => { void loadList("queue"); }}>{t("刷新", "Refresh")}</BtBtn>
            </BtToolbar>
            {listErr.queue && <div className="mb-3"><BtNotice kind="error">{failed(listErr.queue)}</BtNotice></div>}
            <BtTable rows={(queue || []).filter((m) => !q || `${m.sender} ${m.recipients}`.toLowerCase().includes(q))} columns={queueColumns} rowKey={idKey} loading={queue === null && !listErr.queue}
              empty={listErr.queue ? t("没有取到队列", "Queue unavailable") : t("队列是空的", "The queue is empty")} batch={[{ key: "delete", label: t("删除", "Delete"), run: removeQueued }]} />
            <ul className="bt-tips mt-3"><li>{t("这里是整台服务器的队列，不分域名。节点连不上时后端也返回空队列，看到空的又不放心时，到「服务与设置」确认服务正常。", "This is the whole server's queue. The backend also answers with an empty queue when the node is unreachable, so check Services if in doubt.")}</li></ul>
          </>
        )}

        {tab === "logs" && isAdmin && (
          <>
            <BtToolbar><span className="text-dark-300">{t("统计和记录来自最近 5000 行邮件日志", "Based on the last 5000 mail log lines")}</span><span className="flex-1" /><BtBtn onClick={() => { void loadList("logs"); }}>{t("刷新", "Refresh")}</BtBtn></BtToolbar>
            {listErr.logs && <div className="mb-3"><BtNotice kind="error">{failed(listErr.logs)}</BtNotice></div>}
            {!logs && !listErr.logs && <div className="bt-empty">{t("加载中…", "Loading…")}</div>}
            {logs && (
              <>
                <dl className="bt-kv mb-4">
                  <div><dt>{t("已发出", "Sent")}</dt><dd>{logs.stats.sent}</dd></div>
                  <div><dt>{t("已收到", "Received")}</dt><dd>{logs.stats.received}</dd></div>
                  <div><dt>{t("被退回", "Bounced")}</dt><dd className={logs.stats.bounced ? "text-danger-500" : undefined}>{logs.stats.bounced}</dd></div>
                  <div><dt>{t("已拒收", "Rejected")}</dt><dd>{logs.stats.rejected}</dd></div>
                </dl>
                {logs.recent.length === 0 ? <div className="bt-empty">{t("最近没有收发记录", "No recent mail activity")}</div> : (
                  <pre className="bt-pre" style={{ maxHeight: 520 }}>{logs.recent.map((l, i) => <div key={i} style={l.level === "error" ? { color: "#ff9d9d" } : undefined}><span style={{ opacity: 0.65 }}>{localTime(l.time)}</span> {l.message}</div>)}</pre>
                )}
              </>
            )}
          </>
        )}

        {tab === "backups" && isAdmin && (
          <>
            <BtToolbar>
              <BtBtn kind="primary" onClick={() => go("accounts")}>{t("去备份邮箱", "Back up a mailbox")}</BtBtn>
              <span className="flex-1" />
              <BtSearch value={search} onChange={setSearch} placeholder={t("请输入邮箱", "Search backups")} />
              <BtBtn onClick={() => { void loadList("backups"); }}>{t("刷新", "Refresh")}</BtBtn>
            </BtToolbar>
            {listErr.backups && <div className="mb-3"><BtNotice kind="error">{failed(listErr.backups)}</BtNotice></div>}
            <BtTable rows={(backups || []).filter((b) => !q || b.email.includes(q))} columns={backupColumns} rowKey={fileKey} loading={backups === null && !listErr.backups}
              empty={listErr.backups ? t("没有取到备份列表", "Backups unavailable") : t("还没有邮箱备份", "No backups yet")} batch={[{ key: "delete", label: t("删除", "Delete"), run: removeBackups }]} />
            <ul className="bt-tips mt-3"><li>{t("备份只存在这台服务器上，服务器坏了会一起丢，重要的请另外下载保存。", "Backups live on this server only; copy important ones elsewhere.")}</li></ul>
          </>
        )}

        {tab === "service" && isAdmin && (
          <>
            <BtToolbar><span className="flex-1" /><BtBtn onClick={() => { void loadSvc(); }}>{t("刷新", "Refresh")}</BtBtn></BtToolbar>
            {mailProblem && <div className="mb-3"><BtNotice kind="info">{mailProblem}</BtNotice></div>}
            <div className="bt-table-wrap">
              <table className="bt-table">
                <thead><tr><th>{t("项目", "Item")}</th><th>{t("状态", "Status")}</th><th>{t("说明", "Details")}</th><th className="bt-sticky" style={{ textAlign: "right" }}>{t("操作", "Actions")}</th></tr></thead>
                <tbody>
                  {services.filter((s) => s.key === "status" || st?.installed).map((s) => {
                    const err = s.key === "rbl" ? "" : svcErr[s.key];
                    return (
                      <tr key={s.key}>
                        <td className="font-medium">{s.name}</td>
                        <td>{err ? <span className="text-danger-500">{t("读取失败", "Failed")}</span> : s.state ?? t("加载中…", "Loading…")}</td>
                        <td style={{ whiteSpace: "normal", minWidth: 220 }}>{err ? <span className="text-danger-500">{err}</span> : s.note}</td>
                        <td className="bt-sticky" style={{ textAlign: "right" }}>{s.ops}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
            <ul className="bt-tips mt-3"><li>{t("这些设置作用于当前节点的整台邮件服务器，不分域名。", "These apply to the whole mail server on the current node.")}</li></ul>
          </>
        )}
      </BtCard>

      {adding !== null && (
        <BtDialog title={t("添加邮件域名", "Add mail domain")} width={560} onClose={() => setAdding(null)} footer={foot(() => setAdding(null), () => { void saveDomain(); }, "domain", !adding.trim())}>
          {formError}
          <BtRow label={t("域名", "Domain")} required hint={t("邮箱 @ 后面的部分，例如 example.com。", "The part after @, e.g. example.com.")}><input className="bt-input" autoFocus value={adding} onChange={(e) => setAdding(e.target.value)} placeholder="example.com" /></BtRow>
          <ul className="bt-tips">
            <li>{t("会自动生成 DKIM 密钥；域名的 DNS 由面板管理时，MX、SPF、DKIM、DMARC 等记录也会自动添加；已经有的 A、MX、SPF、DMARC 记录不会被覆盖，需要改的话到「DNS 记录」里对照着改。", "A DKIM key is generated; MX, SPF, DKIM and DMARC records are created too if the panel manages the zone. Existing A, MX, SPF and DMARC records are never overwritten; compare them on the DNS tab.")}</li>
            <li>{t("如果当前节点上有同名网站，网站所属的账号会得到这个域名下所有邮箱的管理权。", "If a site with the same domain exists on this node, its owner gains control of every mailbox here.")}</li>
          </ul>
        </BtDialog>
      )}

      {acc && domain && (
        <BtDialog title={editing ? t(`编辑邮箱：${acc.email}`, `Edit ${acc.email}`) : t("添加邮箱", "Add mailbox")} width={600} onClose={() => setAcc(null)}
          footer={foot(() => setAcc(null), () => { void saveAccount(); }, "account", !acc.email.trim() || (editing ? !!acc.password && acc.password.length < 8 : acc.password.length < 8) || !(Number(acc.quota) >= 1))}>
          {formError}
          {!editing && <BtRow label={t("邮箱地址", "Address")} required><span className="flex items-center gap-2"><input className="bt-input" autoFocus value={acc.email} onChange={(e) => setAcc({ ...acc, email: e.target.value })} placeholder="user" />{!acc.email.includes("@") && <span className="shrink-0 text-dark-300">@{domain.domain}</span>}</span></BtRow>}
          <BtRow label={editing ? t("新密码", "New password") : t("密码", "Password")} required={!editing} hint={editing ? t("留空表示不改；至少 8 位。", "Leave blank to keep it; at least 8 characters.") : t("至少 8 位。面板只存加密后的结果，以后看不到原文。", "At least 8 characters. Only a hash is stored; it cannot be shown later.")}><Secret value={acc.password} onChange={(v) => setAcc({ ...acc, password: v })} /></BtRow>
          <BtRow label={t("名称", "Display name")}><input className="bt-input" value={acc.name} onChange={(e) => setAcc({ ...acc, name: e.target.value })} /></BtRow>
          <BtRow label={t("容量（MB）", "Quota (MB)")} hint={t(`${mb(parseInt(acc.quota, 10) || 0)}；最少 1 MB，最多 1048576 MB（1 TB），没有「不限」。`, `${mb(parseInt(acc.quota, 10) || 0)}; 1 to 1048576 MB. There is no unlimited setting.`)}><input className="bt-input" type="number" min={1} max={1048576} value={acc.quota} onChange={(e) => setAcc({ ...acc, quota: e.target.value })} /></BtRow>
          {editing && (
            <>
              <BtRow label={t("转发到", "Forward to")} hint={t("填一个邮箱地址，留空表示不转发。填了以后邮件直接转走，这个邮箱里不再留一份。", "One address; blank turns it off. Forwarded mail is redirected and no copy stays here.")}><input className="bt-input" type="email" value={acc.forward} onChange={(e) => setAcc({ ...acc, forward: e.target.value })} placeholder="other@example.com" /></BtRow>
              <BtRow label={t("自动回复", "Auto-reply")} hint={t("当前版本只会保存这项设置，邮件服务器还没有接上，不会真的发出自动回复。", "This version only stores the setting; the mail server does not send auto-replies yet.")}>
                <label className="inline-flex items-center gap-2 pt-1.5"><input type="checkbox" checked={acc.auto} onChange={(e) => setAcc({ ...acc, auto: e.target.checked })} style={{ accentColor: "#17863a" }} />{t("开启", "Enabled")}</label>
                {acc.auto && <><input className="bt-input" value={acc.subject} onChange={(e) => setAcc({ ...acc, subject: e.target.value })} placeholder={t("主题", "Subject")} /><textarea className="bt-input" rows={3} value={acc.body} onChange={(e) => setAcc({ ...acc, body: e.target.value })} placeholder={t("回复内容", "Message")} /></>}
              </BtRow>
            </>
          )}
        </BtDialog>
      )}

      {alias && domain && (
        <BtDialog title={t("添加别名", "Add alias")} width={560} onClose={() => setAlias(null)} footer={foot(() => setAlias(null), () => { void saveAlias(); }, "alias", !alias.source.trim() || !alias.dest.trim())}>
          {formError}
          <BtRow label={t("别名地址", "Alias")} required><span className="flex items-center gap-2"><input className="bt-input" autoFocus value={alias.source} onChange={(e) => setAlias({ ...alias, source: e.target.value })} placeholder="info" />{!alias.source.includes("@") && <span className="shrink-0 text-dark-300">@{domain.domain}</span>}</span></BtRow>
          <BtRow label={t("转到", "Deliver to")} required hint={t("目标邮箱，可以是别的域名；多个用英文逗号分开。", "The target mailbox, on any domain; separate several with commas.")}><input className="bt-input" value={alias.dest} onChange={(e) => setAlias({ ...alias, dest: e.target.value })} placeholder="user@example.com" /></BtRow>
        </BtDialog>
      )}

      {bulk !== null && domain && (
        <BtDialog title={t(`批量导入邮箱：${domain.domain}`, `Bulk import: ${domain.domain}`)} width={640} onClose={() => { if (busy !== "import") setBulk(null); }}
          footer={foot(() => { if (busy !== "import") setBulk(null); }, () => { void runImport(); }, "import", importLines(bulk).length === 0, t(`导入 ${importLines(bulk).length} 个`, `Import ${importLines(bulk).length}`))}>
          {formError}
          <textarea className="bt-input bt-code" rows={9} autoFocus value={bulk} disabled={busy === "import"} onChange={(e) => setBulk(e.target.value)} placeholder={"user1:password-1\nuser2@example.com:password-2:2048"} aria-label={t("邮箱列表", "Mailbox list")} />
          <ul className="bt-tips mt-3">
            <li>{t("一行一个：邮箱:密码 或 邮箱:密码:容量MB；邮箱可以只写 @ 前面的部分，不写容量按 1024 MB。", "One per line: email:password or email:password:quota_mb. The domain part and quota are optional.")}</li>
            <li>{t("密码里不能有英文冒号；# 开头的行会跳过。", "Passwords cannot contain a colon; lines starting with # are skipped.")}</li>
          </ul>
        </BtDialog>
      )}

      {relay && (
        <BtDialog title={t("SMTP 中继", "SMTP relay")} width={560} onClose={() => setRelay(null)} footer={foot(() => setRelay(null), () => { void saveRelay(); }, "relay", !relay.host.trim() || !relay.user || !relay.pass || !(Number(relay.port) > 0 && Number(relay.port) < 65536))}>
          {formError}
          <BtRow label={t("服务器", "Host")} required><input className="bt-input" autoFocus value={relay.host} onChange={(e) => setRelay({ ...relay, host: e.target.value })} placeholder="smtp.example.com" /></BtRow>
          <BtRow label={t("端口", "Port")} required><input className="bt-input" type="number" min={1} max={65535} value={relay.port} onChange={(e) => setRelay({ ...relay, port: e.target.value })} /></BtRow>
          <BtRow label={t("用户名", "Username")} required><input className="bt-input" autoComplete="off" value={relay.user} onChange={(e) => setRelay({ ...relay, user: e.target.value })} /></BtRow>
          <BtRow label={t("密码", "Password")} required hint={t("密码或 API 密钥。保存后不再显示，修改时要重新填写全部内容。", "Password or API key. Not shown after saving; changes need every field again.")}><Secret value={relay.pass} onChange={(v) => setRelay({ ...relay, pass: v })} /></BtRow>
          <ul className="bt-tips"><li>{t("保存后本机发出的所有邮件都走这个中继，连接强制加密。请在中继服务商那里验证发信域名。", "All outgoing mail then uses this relay over an encrypted connection. Verify your domain with the provider.")}</li></ul>
        </BtDialog>
      )}

      {webmail && (
        <BtDialog title={t("安装网页邮箱", "Install webmail")} width={560} onClose={() => { if (busy !== "webmail") setWebmail(null); }} footer={foot(() => { if (busy !== "webmail") setWebmail(null); }, () => { void installWebmail(); }, "webmail", false, t("安装", "Install"))}>
          {formError}
          <BtRow label={t("邮件服务器名", "Mail server name")} hint={t("要和邮件服务器证书上的名字一致，否则网页邮箱登录不了。不改就由服务器自动选。", "Must match the mail server's certificate or webmail cannot sign in. Leave it as is to let the server choose.")}><input className="bt-input" autoFocus value={webmail.host ?? svc.webmail?.mail_host ?? domain?.domain ?? ""} onChange={(e) => setWebmail({ host: e.target.value })} placeholder="mail.example.com" /></BtRow>
          <ul className="bt-tips"><li>{t("会用 Docker 部署 Roundcube，只在本机监听 8888 端口。第一次要下载镜像，可能要几分钟，期间不要关闭页面。", "Deploys Roundcube with Docker on local port 8888. The first download can take minutes; keep this page open.")}</li></ul>
        </BtDialog>
      )}

      {installId && (
        <BtDialog live title={t("正在安装邮件服务器", "Installing the mail server")} width={640} onClose={() => { setInstallId(""); void loadSvc(); }} footer={<BtBtn kind="primary" onClick={() => { setInstallId(""); void loadSvc(); }}>{t("关闭", "Close")}</BtBtn>}>
          <ProvisionLog sseUrl={`/api/services/install/${installId}/log`} onComplete={() => { void loadSvc(); }} />
          <ul className="bt-tips"><li>{t("关掉这个窗口不会中断安装，过几分钟刷新状态即可。", "Closing this window does not stop the install; refresh the status later.")}</li></ul>
        </BtDialog>
      )}

      {ask && (
        <BtConfirm title={ask.title} danger={!ask.safe} busy={busy === "ask"} okText={ask.ok} onCancel={() => { if (busy !== "ask") setAsk(null); }}
          onOk={async () => {
            const a = ask;
            await act("ask", async () => { await a.run(); }, a.done, a.reload);
            setAsk(null);
          }}>
          <p>{ask.text}</p>
        </BtConfirm>
      )}
    </BtPage>
  );
}
