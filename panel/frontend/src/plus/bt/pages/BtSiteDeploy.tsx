// 宝塔式的站点「Git 部署」页：部署记录、部署设置、版本回滚（零停机部署）、部署密钥和 Webhook。
// 数据和操作走原版的 /api/sites/{id}/deploy；部署在后台执行，进度用原版的 ProvisionLog。
import { useCallback, useEffect, useState } from "react";
import { useParams } from "react-router-dom";
import { api } from "../../../api";
import { useAuth } from "../../../context/AuthContext";
import {
  BtActions, BtBtn, BtCard, BtConfirm, BtDialog, BtNotice, BtPage, BtRow, BtTable, BtToolbar,
  errText, localTime, useT, type BtColumn,
} from "../kit";
import { JobLog } from "./BtSiteBackups";
import { SiteTabs, useSiteDomain } from "./BtSiteCrons";

interface Config { site_id: string; repo_url: string; branch: string; deploy_script: string; script_as_root: boolean; auto_deploy: boolean; webhook_secret: string; deploy_key_public: string | null; last_deploy: string | null; last_status: string | null; atomic_deploy: boolean; keep_releases: number }
interface Log { id: string; commit_hash: string | null; status: string; output: string | null; triggered_by: string; duration_ms: number | null; created_at: string }
interface Release { id: string; active: boolean; commit_hash: string | null; created_at: string }
interface Form { repo: string; branch: string; script: string; root: boolean; auto: boolean; atomic: boolean; keep: string }
interface Ask { title: string; text: string; ok: string; run: () => Promise<unknown> }

const LIMIT = 100;
const logKey = (l: Log) => l.id;
const releaseKey = (r: Release) => r.id;
const formOf = (c: Config | null): Form => (c
  ? { repo: c.repo_url, branch: c.branch, script: c.deploy_script, root: c.script_as_root, auto: c.auto_deploy, atomic: c.atomic_deploy, keep: String(c.keep_releases) }
  : { repo: "", branch: "main", script: "", root: false, auto: false, atomic: false, keep: "5" });
/** 仓库地址里可能写了账号和令牌，展示时遮住 */
const hideAuth = (url: string) => url.replace(/^(https?:\/\/)[^/@]+@/, "$1***@");

function SiteDeploy({ id }: { id: string }) {
  const t = useT();
  const { user } = useAuth();
  const isAdmin = user?.role === "admin";
  const domain = useSiteDomain(id);
  const [tab, setTab] = useState("");
  // undefined：还没读到；null：没有设置过
  const [config, setConfig] = useState<Config | null | undefined>(undefined);
  const [configErr, setConfigErr] = useState("");
  const [logs, setLogs] = useState<Log[] | null>(null);
  const [logsErr, setLogsErr] = useState("");
  const [releases, setReleases] = useState<Release[] | null>(null);
  const [relErr, setRelErr] = useState("");
  const [form, setForm] = useState<Form>(formOf(null));
  const [error, setError] = useState("");
  const [ok, setOk] = useState("");
  const [busy, setBusy] = useState("");
  const [job, setJob] = useState<{ key: string; done: boolean } | null>(null);
  const [showSecret, setShowSecret] = useState(false);
  const [view, setView] = useState<Log | null>(null);
  const [ask, setAsk] = useState<Ask | null>(null);

  // 设置和记录分开读、分开报错：记录读不到时，不能让人以为没有设置过。
  // reset 为假时不动表单，部署结束后的刷新才不会冲掉正在改的内容。
  const load = useCallback(async (reset: boolean) => {
    const readLogs = api.get<Log[]>(`/sites/${id}/deploy/logs?limit=${LIMIT}`)
      .then((l) => { setLogs(l); setLogsErr(""); }).catch((err) => setLogsErr(errText(err)));
    try {
      const c = await api.get<Config | null>(`/sites/${id}/deploy`);
      setConfig(c);
      setConfigErr("");
      if (reset) setForm(formOf(c));
      if (c?.atomic_deploy) {
        await api.get<Release[]>(`/sites/${id}/deploy/releases`).then((r) => { setReleases(r); setRelErr(""); }).catch((err) => setRelErr(errText(err)));
      } else setReleases(null);
    } catch (err) {
      setConfigErr(errText(err));
    }
    await readLogs;
  }, [id]);
  useEffect(() => { void load(true); }, [load]);

  const act = async (key: string, fn: () => Promise<string | void>) => {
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
  };

  const save = () => act("save", async () => {
    const c = await api.put<Config>(`/sites/${id}/deploy`, {
      repo_url: form.repo.trim(),
      branch: form.branch.trim() || "main",
      deploy_script: (isAdmin && form.script.trim()) || undefined,
      script_as_root: isAdmin && !!form.script.trim() && form.root,
      auto_deploy: form.auto,
      atomic_deploy: form.atomic,
      keep_releases: Math.max(2, Math.min(20, parseInt(form.keep, 10) || 5)),
    });
    setTab("settings");
    setConfig(c);
    setForm(formOf(c));
    await load(false);
    return t("部署设置已保存", "Deploy settings saved");
  });
  const askDeploy = (c: Config) => setAsk({
    title: t("立即部署", "Deploy now"), ok: t("部署", "Deploy"),
    text: t(
      `从 ${hideAuth(c.repo_url)} 的 ${c.branch} 分支部署到「${domain || "这个网站"}」？${c.atomic_deploy ? "会先建好新版本再切换，现在的版本保留，可以回滚。" : "仓库里的文件会覆盖网站目录中的同名文件，在服务器上直接改过的内容会丢失。"}部署失败时，面板会用「备份」页里最新的一份备份覆盖网站文件（数据库不动），如果那份备份比较旧，请先去做一次备份。`,
      `Deploy branch ${c.branch} of ${hideAuth(c.repo_url)} to ${domain || "this site"}? ${c.atomic_deploy ? "A new release is built, then switched to; the current one is kept for rollback." : "Files from the repository overwrite those in the site folder, including edits made on the server."} If the deploy fails, the panel unpacks the newest backup listed on the Backups page over the site's files (not its database), so make a fresh backup first if that one is old.`),
    run: () => act("ask", async () => {
      const r = await api.post<{ deploy_id?: string }>(`/sites/${id}/deploy/trigger`);
      if (r.deploy_id) {
        setJob({ key: r.deploy_id, done: false });
        return;
      }
      await load(false);
      return t("部署已完成", "Deployment completed");
    }),
  });
  const askRollback = (r: Release) => setAsk({
    title: t("回滚版本", "Roll back"), ok: t("回滚", "Roll back"),
    text: t(`确定切换到版本 ${r.id}${r.commit_hash ? `（提交 ${r.commit_hash}）` : ""} 吗？网站会立即使用那个版本的文件。数据库和共享目录（wp-content/uploads、.env）不会跟着变。现在的版本仍然保留，可以再切回来。`, `Switch to release ${r.id}? The site serves its files at once. The database and shared paths (wp-content/uploads, .env) do not change. The current release is kept, so you can switch back.`),
    run: () => act("ask", async () => {
      await api.post(`/sites/${id}/deploy/rollback/${r.id}`);
      await load(false);
      return t(`已切换到版本 ${r.id}`, `Switched to release ${r.id}`);
    }),
  });
  const keygen = async () => {
    await api.post<{ public_key: string }>(`/sites/${id}/deploy/keygen`);
    await load(false);
    return t("部署密钥已生成，请把公钥加到仓库的部署密钥里", "Deploy key generated; add it to your repository's deploy keys");
  };
  const askKeygen = () => setAsk({
    title: t("重新生成部署密钥", "Regenerate deploy key"), ok: t("重新生成", "Regenerate"), run: () => act("ask", keygen),
    text: t("确定重新生成吗？旧密钥立即删除，不能找回。把新公钥加到仓库之前，用 SSH 拉取的私有仓库会部署失败。", "Regenerate? The old key is deleted at once. SSH deploys of private repositories fail until you add the new key."),
  });
  const askRemove = () => setAsk({
    title: t("删除部署设置", "Remove deploy settings"), ok: t("删除", "Remove"),
    text: t("确定删除这个网站的部署设置吗？网站文件和部署记录都会保留。Webhook 地址立即失效，重新设置后会换成新地址；部署密钥也要重新生成。", "Remove the deploy settings? Site files and history are kept. The webhook URL stops working and will be different if you set this up again; the deploy key must be regenerated too."),
    run: () => act("ask", async () => {
      await api.delete(`/sites/${id}/deploy`);
      setConfig(null);
      setForm(formOf(null));
      setReleases(null);
      setShowSecret(false);
      setTab("settings");
      return t("部署设置已删除", "Deploy settings removed");
    }),
  });
  const copy = (text: string) => { void act("copy", async () => {
    // 不是 HTTPS 访问面板时浏览器不给剪贴板
    if (!navigator.clipboard) throw new Error(t("浏览器不允许复制，请手动选中复制。", "The browser does not allow copying; select the text instead."));
    await navigator.clipboard.writeText(text);
    return t("已复制", "Copied");
  }); };

  const statusText = (s: string | null) => (s === "success" ? <span className="text-rust-400">{t("成功", "OK")}</span> : <span className="text-danger-500">{s === "failed" || !s ? t("失败", "Failed") : s}</span>);
  const by = (s: string) => (s === "manual" ? t("手动", "Manual") : s === "webhook" ? "Webhook" : s === "rollback" ? t("回滚", "Rollback") : s);
  const logColumns: BtColumn<Log>[] = [
    { key: "time", title: t("部署时间", "Time"), sort: (l) => l.created_at, render: (l) => localTime(l.created_at) },
    { key: "status", title: t("结果", "Result"), sort: (l) => l.status, render: (l) => statusText(l.status) },
    // 回滚记录里这一栏存的是版本号，不能截短
    { key: "commit", title: t("提交 / 版本", "Commit / release"), render: (l) => <span className="font-mono">{l.commit_hash ? (l.triggered_by === "rollback" ? l.commit_hash : l.commit_hash.slice(0, 8)) : "-"}</span> },
    { key: "by", title: t("触发方式", "Trigger"), sort: (l) => l.triggered_by, render: (l) => by(l.triggered_by) },
    { key: "took", title: t("用时", "Took"), sort: (l) => l.duration_ms ?? -1, render: (l) => (l.duration_ms != null ? t(`${(l.duration_ms / 1000).toFixed(1)} 秒`, `${(l.duration_ms / 1000).toFixed(1)}s`) : "-") },
    { key: "ops", title: t("操作", "Actions"), align: "right", render: (l) => <BtActions actions={[{ label: t("日志", "Log"), onClick: () => setView(l) }]} /> },
  ];
  const relColumns: BtColumn<Release>[] = [
    { key: "id", title: t("版本", "Release"), sort: (r) => r.id, render: (r) => <span className="font-mono">{r.id}{r.active && <span className="bt-tag ml-2">{t("使用中", "Active")}</span>}</span> },
    { key: "commit", title: t("提交", "Commit"), render: (r) => <span className="font-mono">{r.commit_hash || "-"}</span> },
    { key: "time", title: t("创建时间", "Created"), sort: (r) => r.created_at, render: (r) => localTime(r.created_at) },
    { key: "ops", title: t("操作", "Actions"), align: "right", render: (r) => <BtActions actions={[{ label: t("回滚到此版本", "Roll back"), disabled: r.active || !!busy, onClick: () => askRollback(r) }]} /> },
  ];

  const active = tab || (config === null ? "settings" : "history");
  const running = !!job && !job.done;
  const jobKey = job?.key;
  const loadFail = configErr && <div className="mb-3"><BtNotice kind="error">{t(`部署设置读取失败：${configErr}`, `Could not load the deploy settings: ${configErr}`)}</BtNotice></div>;
  const hook = config ? `${window.location.origin}/api/webhooks/deploy/${config.site_id}/` : "";
  const refresh = <BtBtn disabled={!!busy} onClick={() => { setBusy("refresh"); void load(false).finally(() => setBusy("")); }}>{t("刷新", "Refresh")}</BtBtn>;
  const setF = (patch: Partial<Form>) => setForm({ ...form, ...patch });
  const check = (on: boolean, set: (v: boolean) => void, label: string) => <label className="inline-flex items-center gap-2 pt-1.5 cursor-pointer"><input type="checkbox" checked={on} style={{ accentColor: "#17863a" }} onChange={(e) => set(e.target.checked)} />{label}</label>;

  return (
    <>
      {job && (
        <JobLog key={job.key} sseUrl={`/api/services/install/${job.key}/log`} title={job.done ? t("部署结束", "Deploy finished") : t("正在部署", "Deploying")}
          onDone={() => { setJob((j) => (j && j.key === jobKey ? { ...j, done: true } : j)); void load(false); }}
          onClose={() => { setJob(null); void load(false); }} />
      )}
      <BtPage>
        <SiteTabs id={id} page="deploy" domain={domain} active={active} onChange={setTab} tabs={[
          { key: "history", label: t("部署记录", "History") },
          { key: "settings", label: t("部署设置", "Settings") },
          ...(config?.atomic_deploy ? [{ key: "releases", label: t("版本管理", "Releases"), count: releases?.length }] : []),
          ...(config ? [{ key: "key", label: t("密钥与 Webhook", "Key & webhook") }] : []),
        ]} />
        <BtCard>
          {error && <div className="mb-3"><BtNotice kind="error" onClose={() => setError("")}>{error}</BtNotice></div>}
          {ok && <div className="mb-3"><BtNotice kind="ok" onClose={() => setOk("")}>{ok}</BtNotice></div>}
          {loadFail}

          {active === "history" && (
            <>
              {logsErr && <div className="mb-3"><BtNotice kind="error">{t(`部署记录读取失败：${logsErr}`, `Could not load the history: ${logsErr}`)}</BtNotice></div>}
              {config && (
                <dl className="bt-kv mb-4">
                  <div><dt>{t("仓库", "Repository")}</dt><dd className="truncate" title={hideAuth(config.repo_url)}>{hideAuth(config.repo_url)}</dd></div>
                  <div><dt>{t("分支", "Branch")}</dt><dd>{config.branch}</dd></div>
                  <div><dt>{t("部署方式", "Mode")}</dt><dd>{config.atomic_deploy ? t("零停机部署", "Zero-downtime") : t("直接覆盖", "In place")}</dd></div>
                  <div><dt>{t("推送后自动部署", "Deploy on push")}</dt><dd>{config.auto_deploy ? t("开启", "On") : t("关闭", "Off")}</dd></div>
                  <div><dt>{t("上次部署", "Last deploy")}</dt><dd>{config.last_deploy ? <>{localTime(config.last_deploy)} {statusText(config.last_status)}</> : t("尚未部署", "Never")}</dd></div>
                </dl>
              )}
              <BtToolbar>
                <BtBtn kind="primary" disabled={!config || !!busy || running} title={config === null ? t("先在「部署设置」里填写仓库", "Fill in the repository first") : undefined} onClick={() => { if (config) askDeploy(config); }}>{running ? t("部署中…", "Deploying…") : t("立即部署", "Deploy now")}</BtBtn>
                <span className="flex-1" />
                {refresh}
              </BtToolbar>
              <BtTable rows={logs || []} columns={logColumns} rowKey={logKey} loading={logs === null && !logsErr} empty={logs === null ? t("读取失败", "Failed to load") : t("还没有部署记录", "No deploys yet")} />
              <ul className="bt-tips mt-3">
                <li>{t("网站自己的监控有未解决的严重故障时，部署会被拒绝，先处理故障。", "Deploys are refused while the site's own monitor has an open critical or major incident.")}</li>
                {logs !== null && logs.length >= LIMIT && <li>{t(`只列出最近的 ${LIMIT} 条。`, `Only the latest ${LIMIT} are listed.`)}</li>}
              </ul>
            </>
          )}

          {active === "settings" && (config === undefined ? !configErr && <div className="bt-empty">{t("加载中…", "Loading…")}</div> : (
            <div className="max-w-3xl">
              <BtRow label={t("仓库地址", "Repository")} required hint={t("支持 https://、http://、ssh:// 和 git@ 开头的地址。私有仓库建议用 SSH 地址加部署密钥。", "https://, http://, ssh:// or git@ addresses. For private repositories use SSH with a deploy key.")}>
                <input className="bt-input font-mono" value={form.repo} onChange={(e) => setF({ repo: e.target.value })} placeholder="https://github.com/user/repo.git" autoComplete="off" />
              </BtRow>
              <BtRow label={t("分支", "Branch")}><input className="bt-input" style={{ width: 220 }} value={form.branch} onChange={(e) => setF({ branch: e.target.value })} placeholder="main" /></BtRow>
              <BtRow label={t("自动部署", "Auto deploy")} hint={t("保存后在「密钥与 Webhook」里拿到地址，填到代码仓库的 Webhook（推送事件）。", "After saving, take the URL from Key & webhook and add it to your Git provider (push events).")}>{check(form.auto, (auto) => setF({ auto }), t("收到推送时自动部署", "Deploy on webhook push"))}</BtRow>
              {isAdmin ? (
                <BtRow label={t("部署脚本", "Deploy script")} hint={t("可以不填。填仓库里脚本的路径，拉完代码后执行。只有管理员自己的网站可以设置。默认用网站自己的用户执行，只有确实需要时才用 root：能改动脚本所用文件的人就等于控制了服务器。", "Optional: path of a script in the repository, run after the code is pulled. Only sites owned by an administrator may have one. Runs as the site's own user unless root is ticked; anyone who can change a file it runs then controls the server.")}>
                  <input className="bt-input font-mono" value={form.script} onChange={(e) => setF({ script: e.target.value })} placeholder=".dockpanel/deploy.sh" />
                  {form.script.trim() && check(form.root, (root) => setF({ root }), t("用 root 执行", "Run as root"))}
                </BtRow>
              ) : config?.deploy_script && <BtRow label={t("部署脚本", "Deploy script")}><span className="pt-1.5">{t("这个网站设有部署脚本，你保存设置后它会被清除（只有管理员能设置脚本）。", "This site has a deploy script; saving clears it, as only an administrator can set one.")}</span></BtRow>}
              <BtRow label={t("零停机部署", "Zero-downtime")} hint={t("每次部署生成一个独立版本，建好后再切换，可以随时回滚。wp-content/uploads 和 .env 在各版本之间共用。", "Each deploy builds a separate release and then switches to it; roll back any time. wp-content/uploads and .env are shared.")}>{check(form.atomic, (atomic) => setF({ atomic }), t("开启", "Enable"))}</BtRow>
              {form.atomic && <BtRow label={t("保留版本数", "Keep releases")} hint={t("2–20，超出的旧版本在部署成功后自动删除。", "2–20; older releases are removed after a successful deploy.")}><input className="bt-input" style={{ width: 120 }} type="number" min={2} max={20} value={form.keep} onChange={(e) => setF({ keep: e.target.value })} /></BtRow>}
              <BtRow label="">
                <span className="flex gap-2">
                  {/* 没读到现有设置时不让保存，免得把它覆盖掉 */}
                  <BtBtn kind="primary" disabled={!form.repo.trim() || !!busy || !!configErr} onClick={() => { void save(); }}>{busy === "save" ? t("保存中…", "Saving…") : t("保存", "Save")}</BtBtn>
                  {config && <BtBtn disabled={!!busy || running} onClick={askRemove}>{t("删除部署设置", "Remove")}</BtBtn>}
                </span>
              </BtRow>
            </div>
          ))}

          {active === "releases" && (
            <>
              {relErr && <div className="mb-3"><BtNotice kind="error">{t(`版本读取失败：${relErr}`, `Could not load the releases: ${relErr}`)}</BtNotice></div>}
              <BtToolbar><span className="flex-1" />{refresh}</BtToolbar>
              <BtTable rows={releases || []} columns={relColumns} rowKey={releaseKey} loading={releases === null && !relErr} empty={releases === null ? t("读取失败", "Failed to load") : t("还没有版本，部署一次就会生成", "No releases yet; deploy once")} />
              <ul className="bt-tips mt-3"><li>{t("版本号是 UTC 时间（年月日时分秒）。旧版本留下的提交号可能读不到，不影响回滚。", "Release ids are UTC timestamps. The commit may be missing for old releases; rolling back still works.")}</li></ul>
            </>
          )}

          {active === "key" && config && (
            <div className="max-w-3xl">
              <BtRow label={t("部署公钥", "Deploy key")} hint={t("用 SSH 地址拉取私有仓库时需要。把公钥加到仓库的「部署密钥」里，只读权限就够；私钥只留在服务器上。", "Needed for private repositories over SSH. Add it as a read-only deploy key; the private key stays on the server.")}>
                {config.deploy_key_public
                  ? <><pre className="bt-pre">{config.deploy_key_public}</pre><span className="flex gap-2"><BtBtn onClick={() => copy(config.deploy_key_public!)}>{t("复制公钥", "Copy")}</BtBtn><BtBtn disabled={!!busy} onClick={askKeygen}>{t("重新生成", "Regenerate")}</BtBtn></span></>
                  : <BtBtn kind="primary" disabled={!!busy} onClick={() => { void act("keygen", keygen); }}>{busy === "keygen" ? t("生成中…", "Generating…") : t("生成部署密钥", "Generate key")}</BtBtn>}
              </BtRow>
              <BtRow label={t("Webhook 地址", "Webhook URL")} hint={config.auto_deploy ? t("填到代码仓库的 Webhook 设置，类型选 application/json，事件选推送。地址里带密钥，知道它的人就能触发部署，不要公开。", "Add it to your Git provider: application/json, push events. It carries a secret; anyone who has it can trigger a deploy.") : t("自动部署没有开启，先在「部署设置」里打开并保存。", "Auto deploy is off; turn it on in Settings first.")}>
                {config.auto_deploy
                  ? <><pre className="bt-pre">{hook}{showSecret ? config.webhook_secret : "●".repeat(8)}</pre><span className="flex gap-2"><BtBtn onClick={() => copy(hook + config.webhook_secret)}>{t("复制地址", "Copy")}</BtBtn><BtBtn onClick={() => setShowSecret(!showSecret)}>{showSecret ? t("隐藏", "Hide") : t("显示", "Show")}</BtBtn></span></>
                  : <span className="pt-1.5 text-dark-300">{t("未开启", "Off")}</span>}
              </BtRow>
            </div>
          )}
        </BtCard>

        {view && (
          <BtDialog title={t(`部署日志：${localTime(view.created_at)}`, `Deploy log: ${localTime(view.created_at)}`)} width={820} onClose={() => setView(null)} footer={<BtBtn onClick={() => setView(null)}>{t("关闭", "Close")}</BtBtn>}>
            <pre className="bt-pre" style={{ maxHeight: 480 }}>{view.output || t("（没有输出）", "(no output)")}</pre>
          </BtDialog>
        )}
        {ask && (
          <BtConfirm title={ask.title} danger busy={busy === "ask"} okText={ask.ok} onCancel={() => setAsk(null)} onOk={async () => { await ask.run(); setAsk(null); }}>
            <p>{ask.text}</p>
          </BtConfirm>
        )}
      </BtPage>
    </>
  );
}

export default function BtSiteDeploy() {
  const { id } = useParams<{ id: string }>();
  return id ? <SiteDeploy key={id} id={id} /> : null;
}
