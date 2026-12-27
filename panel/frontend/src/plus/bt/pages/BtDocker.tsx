// 宝塔式的「Docker」页：容器列表、应用商店、本地镜像三个页签。
// 数据和操作走原版的 /api/apps 接口；Compose 编排、镜像仓库、漏洞扫描等留在原版页面。
import { useCallback, useEffect, useMemo, useState } from "react";
import { Link, Navigate } from "react-router-dom";
import { api } from "../../../api";
import ProvisionLog from "../../../components/ProvisionLog";
import { useAuth } from "../../../context/AuthContext";
import {
  BtActions, BtBtn, BtCard, BtConfirm, BtDialog, BtNotice, BtPage, BtRow, BtSearch, BtState, BtTable, BtTabs, BtToolbar,
  errText, useT, type BtColumn,
} from "../kit";
import { t as tr } from "../../i18n";

interface EnvVar { name: string; label: string; default: string; required: boolean; secret: boolean; domain_derived?: boolean }
interface Template { id: string; name: string; description: string; category: string; image: string; default_port: number; container_port: string; env_vars: EnvVar[] }
interface App { container_id: string; name: string; template: string; status: string; port: number | null; domain: string | null; ssl?: boolean; health: string | null; image: string | null; stack_id: string | null }
interface Image { repository: string; tag: string; id: string; size: string; created: string }

const isUp = (a: App) => a.status === "running";

/* ── 安装应用 ─────────────────────────────────────────── */

function Install({ tmpl, onClose, onDone }: { tmpl: Template; onClose: () => void; onDone: () => void }) {
  const t = useT();
  const [name, setName] = useState(tmpl.id);
  const [port, setPort] = useState(String(tmpl.default_port));
  const [domain, setDomain] = useState("");
  const [email, setEmail] = useState("");
  const [env, setEnv] = useState<Record<string, string>>(() => Object.fromEntries(tmpl.env_vars.map((v) => [v.name, v.default])));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [deployId, setDeployId] = useState("");
  const [finished, setFinished] = useState(false);

  const missing = tmpl.env_vars.some((v) => v.required && !env[v.name]);
  const submit = async () => {
    setBusy(true);
    setError("");
    try {
      const r = await api.post<{ deploy_id?: string }>("/apps/deploy", {
        template_id: tmpl.id,
        name: name.trim(),
        port: parseInt(port, 10),
        env,
        ...(domain.trim() ? { domain: domain.trim() } : {}),
        ...(domain.trim() && email.trim() ? { ssl_email: email.trim() } : {}),
      });
      if (r.deploy_id) setDeployId(r.deploy_id);
      else setFinished(true);
      onDone();
    } catch (err) {
      setError(errText(err));
    } finally {
      setBusy(false);
    }
  };

  if (deployId || finished) {
    return (
      <BtDialog live title={t(`正在安装 ${tmpl.name}`, `Installing ${tmpl.name}`)} onClose={onClose} footer={<BtBtn kind="primary" onClick={onClose}>{t("完成", "Done")}</BtBtn>}>
        {deployId ? <ProvisionLog sseUrl={`/api/apps/deploy/${deployId}/log`} onComplete={onDone} /> : <BtNotice kind="ok">{t(`${tmpl.name} 已安装。`, `${tmpl.name} installed.`)}</BtNotice>}
      </BtDialog>
    );
  }
  return (
    <BtDialog
      title={t(`安装 ${tmpl.name}`, `Install ${tmpl.name}`)}
      onClose={onClose}
      footer={
        <>
          <BtBtn onClick={onClose}>{t("取消", "Cancel")}</BtBtn>
          <BtBtn kind="primary" disabled={busy || !name.trim() || !port || missing} onClick={submit}>{busy ? t("提交中…", "Submitting…") : t("安装", "Install")}</BtBtn>
        </>
      }
    >
      {error && <div className="mb-4"><BtNotice kind="error">{error}</BtNotice></div>}
      <BtRow label={t("应用名称", "Name")} required hint={t("也是容器名，只用小写字母、数字和连字符。", "Also the container name; lowercase letters, digits and hyphens.")}>
        <input className="bt-input" style={{ width: 260 }} value={name} onChange={(e) => setName(e.target.value)} />
      </BtRow>
      <BtRow label={t("镜像", "Image")}><input className="bt-input font-mono" value={tmpl.image} readOnly /></BtRow>
      <BtRow label={t("访问端口", "Port")} required hint={t(`映射到容器的 ${tmpl.container_port} 端口；要从公网访问还需在「安全」页放行。`, `Mapped to container port ${tmpl.container_port}.`)}>
        <input className="bt-input" style={{ width: 160 }} value={port} onChange={(e) => setPort(e.target.value.replace(/\D/g, ""))} />
      </BtRow>
      <BtRow label={t("绑定域名", "Domain")} hint={t("可以不填；填了以后用域名通过 Nginx 反向代理访问。", "Optional; served through the Nginx reverse proxy.")}>
        <input className="bt-input" value={domain} onChange={(e) => setDomain(e.target.value)} placeholder="app.example.com" />
      </BtRow>
      {domain.trim() && (
        <BtRow label={t("证书邮箱", "SSL email")} hint={t("填了就同时申请 Let's Encrypt 证书；域名要先解析到本机。", "Fill in to request a Let's Encrypt certificate.")}>
          <input className="bt-input" value={email} onChange={(e) => setEmail(e.target.value)} placeholder="you@example.com" />
        </BtRow>
      )}
      {tmpl.env_vars.map((v) => (
        <BtRow key={v.name} label={v.label || v.name} required={v.required} hint={<span className="font-mono">{v.name}</span>}>
          <input className="bt-input" type={v.secret ? "password" : "text"} autoComplete={v.secret ? "new-password" : "off"} value={env[v.name] ?? ""} onChange={(e) => setEnv({ ...env, [v.name]: e.target.value })} />
        </BtRow>
      ))}
    </BtDialog>
  );
}

/* ── 页面 ─────────────────────────────────────────── */

export default function BtDocker() {
  const t = useT();
  const { user } = useAuth();
  const [tab, setTab] = useState("containers");
  const [apps, setApps] = useState<App[]>([]);
  const [templates, setTemplates] = useState<Template[]>([]);
  const [images, setImages] = useState<Image[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [ok, setOk] = useState("");
  const [busy, setBusy] = useState(false);
  const [search, setSearch] = useState("");
  const [category, setCategory] = useState("");
  const [installing, setInstalling] = useState<Template | null>(null);
  const [removing, setRemoving] = useState<App[] | null>(null);
  const [pausing, setPausing] = useState<{ rows: App[]; verb: "stop" | "restart" } | null>(null);
  const [updating, setUpdating] = useState<{ app: App; log?: string } | null>(null);
  const [removingImage, setRemovingImage] = useState<Image | null>(null);
  const [pruning, setPruning] = useState(false);
  const [logs, setLogs] = useState<{ app: App; text: string | null } | null>(null);

  const load = useCallback(async () => {
    try {
      setApps(await api.get<App[]>("/apps"));
      setError("");
    } catch (err) {
      setError(errText(err));
    } finally {
      setLoading(false);
    }
  }, []);
  const loadImages = useCallback(() => api.get<{ images: Image[] }>("/apps/images").then((d) => setImages(d.images || [])).catch(() => setImages([])), []);
  useEffect(() => {
    void load();
    api.get<Template[]>("/apps/templates").then(setTemplates).catch(() => {});
  }, [load]);
  useEffect(() => {
    if (tab === "images" && images === null) void loadImages();
  }, [tab, images, loadImages]);

  const act = async (fn: () => Promise<unknown>, done: string) => {
    setBusy(true);
    setError("");
    setOk("");
    let bad = "";
    try {
      await fn();
    } catch (err) {
      bad = errText(err);
    }
    // 失败也要刷新：一批里可能已经做成了几个
    await load();
    if (bad) setError(bad);
    else setOk(done);
    setBusy(false);
  };
  const each = async (rows: App[], fn: (a: App) => Promise<unknown>) => {
    const failed: string[] = [];
    for (const a of rows) {
      try {
        await fn(a);
      } catch (err) {
        failed.push(`${a.name}：${errText(err)}`);
      }
    }
    if (failed.length) throw new Error(t(`${rows.length - failed.length} 个成功，${failed.length} 个失败 — ${failed.join("；")}`, `${rows.length - failed.length} ok, ${failed.length} failed — ${failed.join("; ")}`));
  };
  const openLogs = (app: App) => {
    setLogs({ app, text: null });
    api.get<{ logs: string }>(`/apps/${app.container_id}/logs`).then((d) => setLogs({ app, text: d.logs || "" })).catch((e) => setLogs({ app, text: errText(e) }));
  };

  const categories = useMemo(() => [...new Set(templates.map((x) => x.category))].sort(), [templates]);
  if (!user || user.role !== "admin") return <Navigate to="/" replace />;

  const q = search.trim().toLowerCase();
  const rows = apps.filter((a) => !q || a.name.toLowerCase().includes(q) || (a.image || "").toLowerCase().includes(q) || (a.domain || "").toLowerCase().includes(q));
  const shownTemplates = templates.filter((x) => (!category || x.category === category) && (!q || x.name.toLowerCase().includes(q) || x.description.toLowerCase().includes(q) || tr(x.description).toLowerCase().includes(q)));
  const shownImages = (images || []).filter((i) => !q || `${i.repository}:${i.tag}`.toLowerCase().includes(q));
  const installed = new Set(apps.map((a) => a.template));
  const host = window.location.hostname;

  const columns: BtColumn<App>[] = [
    { key: "name", title: t("容器名", "Container"), sort: (a) => a.name, render: (a) => <span className="font-medium text-dark-50">{a.name}</span> },
    {
      key: "status", title: t("状态", "Status"), sort: (a) => (isUp(a) ? 0 : 1),
      render: (a) => <BtState on={isUp(a)} onText={t("运行中", "Running")} offText={a.status === "exited" ? t("已停止", "Stopped") : a.status} title={isUp(a) ? t("点击停止", "Click to stop") : t("点击启动", "Click to start")}
        onClick={() => (isUp(a) ? setPausing({ rows: [a], verb: "stop" }) : act(() => api.post(`/apps/${a.container_id}/start`), t(`${a.name} 已启动`, `${a.name} started`)))} />,
    },
    { key: "image", title: t("镜像", "Image"), sort: (a) => a.image || "", render: (a) => <span className="font-mono">{a.image || "-"}</span> },
    { key: "port", title: t("端口", "Port"), render: (a) => (a.port ? <a className="bt-link" href={`http://${host}:${a.port}`} target="_blank" rel="noreferrer">{a.port}</a> : "-") },
    { key: "domain", title: t("域名", "Domain"), render: (a) => (a.domain ? <a className="bt-link" href={`${a.ssl ? "https" : "http"}://${a.domain}`} target="_blank" rel="noreferrer">{a.domain}</a> : "-") },
    { key: "from", title: t("来源", "Source"), render: (a) => (a.stack_id ? t("编排", "Compose") : a.template || "-") },
    {
      key: "ops", title: t("操作", "Actions"), align: "right",
      render: (a) => <BtActions actions={[
        { label: t("日志", "Logs"), onClick: () => openLogs(a) },
        { label: t("重启", "Restart"), disabled: busy, onClick: () => setPausing({ rows: [a], verb: "restart" }) },
        { label: t("更新", "Update"), disabled: busy, title: t("拉取最新镜像并重建容器", "Pull the latest image and recreate"), onClick: () => setUpdating({ app: a }) },
        { label: t("删除", "Delete"), danger: true, onClick: () => setRemoving([a]) },
      ]} />,
    },
  ];
  const imageColumns: BtColumn<Image>[] = [
    { key: "repo", title: t("镜像名", "Repository"), sort: (i) => i.repository, render: (i) => <span className="font-mono">{i.repository}</span> },
    { key: "tag", title: t("版本", "Tag"), render: (i) => <span className="font-mono">{i.tag}</span> },
    { key: "id", title: "ID", render: (i) => <span className="font-mono text-dark-300">{i.id.replace(/^sha256:/, "").slice(0, 12)}</span> },
    { key: "size", title: t("大小", "Size"), render: (i) => i.size },
    { key: "created", title: t("创建时间", "Created"), render: (i) => i.created },
    { key: "ops", title: t("操作", "Actions"), align: "right", render: (i) => <BtActions actions={[{ label: t("删除", "Delete"), danger: true, onClick: () => setRemovingImage(i) }]} /> },
  ];

  return (
    <BtPage>
      <BtTabs
        tabs={[
          { key: "containers", label: t("容器", "Containers"), count: apps.length },
          { key: "store", label: t("应用商店", "App store"), count: templates.length || undefined },
          { key: "images", label: t("本地镜像", "Images") },
        ]}
        active={tab}
        onChange={(k) => { setTab(k); setSearch(""); }}
        right={<Link className="bt-link" to="/apps?view=orig" title={t("Compose 编排、镜像仓库登录、漏洞扫描、资源限制", "Compose stacks, registries, scans, limits")}>{t("编排与高级功能", "Compose & advanced")}</Link>}
      />
      <BtCard>
        {error && <div className="mb-3"><BtNotice kind="error" onClose={() => setError("")}>{error}</BtNotice></div>}
        {ok && <div className="mb-3"><BtNotice kind="ok" onClose={() => setOk("")}>{ok}</BtNotice></div>}

        {tab === "containers" && (
          <>
            <BtToolbar>
              <BtBtn kind="primary" onClick={() => setTab("store")}>{t("添加容器", "Add container")}</BtBtn>
              <Link className="bt-btn bt-btn-default" to="/apps?view=orig">{t("Compose 编排", "Compose")}</Link>
              <span className="flex-1" />
              <BtSearch value={search} onChange={setSearch} placeholder={t("请输入容器名或镜像", "Search containers")} />
              <BtBtn onClick={() => { setLoading(true); void load(); }}>{t("刷新", "Refresh")}</BtBtn>
            </BtToolbar>
            <BtTable
              rows={rows}
              columns={columns}
              rowKey={(a) => a.container_id}
              loading={loading}
              empty={q ? t("没有匹配的容器", "No matching containers") : t("还没有容器，到「应用商店」安装第一个", "No containers yet")}
              batch={[
                { key: "start", label: t("启动容器", "Start"), run: (list) => act(() => each(list.filter((a) => !isUp(a)), (a) => api.post(`/apps/${a.container_id}/start`)), t("已启动所选容器", "Started")) },
                { key: "stop", label: t("停止容器", "Stop"), run: (list) => { const on = list.filter(isUp); if (on.length) setPausing({ rows: on, verb: "stop" }); } },
                { key: "restart", label: t("重启容器", "Restart"), run: (list) => setPausing({ rows: list, verb: "restart" }) },
                { key: "delete", label: t("删除容器", "Delete"), run: (list) => setRemoving(list) },
              ]}
            />
          </>
        )}

        {tab === "store" && (
          <>
            <BtToolbar>
              <select className="bt-select" value={category} onChange={(e) => setCategory(e.target.value)} aria-label={t("应用分类", "Category")}>
                <option value="">{t("全部分类", "All categories")}</option>
                {categories.map((c) => <option key={c} value={c}>{tr(c)}</option>)}
              </select>
              <span className="flex-1" />
              <BtSearch value={search} onChange={setSearch} placeholder={t("搜索应用", "Search apps")} />
            </BtToolbar>
            <div className="bt-apps">
              {shownTemplates.map((x) => (
                <div key={x.id} className="bt-app">
                  <span className="bt-app-icon" aria-hidden="true">{x.name.charAt(0).toUpperCase()}</span>
                  <div className="flex-1 min-w-0">
                    <div className="font-medium text-dark-50 truncate">{x.name}{installed.has(x.id) && <span className="ml-2 text-xs text-rust-400">{t("已安装", "Installed")}</span>}</div>
                    <div className="text-xs text-dark-300 truncate" title={tr(x.description)}>{tr(x.description)}</div>
                  </div>
                  <BtBtn kind={installed.has(x.id) ? "default" : "primary"} onClick={() => setInstalling(x)}>{installed.has(x.id) ? t("再装一个", "Install again") : t("安装", "Install")}</BtBtn>
                </div>
              ))}
            </div>
            {shownTemplates.length === 0 && <div className="bt-empty">{templates.length === 0 ? t("加载中…", "Loading…") : t("没有匹配的应用", "No matching apps")}</div>}
          </>
        )}

        {tab === "images" && (
          <>
            <BtToolbar>
              <BtBtn kind="primary" onClick={() => setPruning(true)}>{t("清理未使用的镜像", "Prune unused")}</BtBtn>
              <span className="flex-1" />
              <BtSearch value={search} onChange={setSearch} placeholder={t("请输入镜像名", "Search images")} />
              <BtBtn onClick={() => { setImages(null); void loadImages(); }}>{t("刷新", "Refresh")}</BtBtn>
            </BtToolbar>
            <BtTable rows={shownImages} columns={imageColumns} rowKey={(i) => `${i.id}:${i.repository}:${i.tag}`} loading={images === null} empty={t("没有镜像", "No images")} />
          </>
        )}
      </BtCard>

      {installing && <Install tmpl={installing} onClose={() => { setInstalling(null); setTab("containers"); void load(); }} onDone={load} />}
      {logs && (
        <BtDialog title={t(`容器日志 [${logs.app.name}]`, `Logs [${logs.app.name}]`)} onClose={() => setLogs(null)} width={900}
          footer={<><BtBtn onClick={() => openLogs(logs.app)}>{t("刷新", "Refresh")}</BtBtn><BtBtn kind="primary" onClick={() => setLogs(null)}>{t("关闭", "Close")}</BtBtn></>}>
          <pre className="bt-pre" style={{ height: 440 }}>{logs.text === null ? t("加载中…", "Loading…") : logs.text || t("（暂无输出）", "(empty)")}</pre>
        </BtDialog>
      )}
      {pausing && (
        <BtConfirm title={pausing.verb === "stop" ? t("停止容器", "Stop container") : t("重启容器", "Restart container")} danger busy={busy} okText={pausing.verb === "stop" ? t("停止", "Stop") : t("重启", "Restart")} onCancel={() => setPausing(null)}
          onOk={async () => {
            const { rows: list, verb } = pausing;
            await act(() => each(list, (a) => api.post(`/apps/${a.container_id}/${verb}`)), verb === "stop" ? t(`已停止 ${list.length} 个容器`, `Stopped ${list.length} container(s)`) : t(`已重启 ${list.length} 个容器`, `Restarted ${list.length} container(s)`));
            setPausing(null);
          }}>
          <p>{pausing.verb === "stop" ? t("停止后，下面容器提供的服务立即不能访问，数据不受影响，随时可以再启动。", "These containers go offline at once. Data is kept and you can start them again.") : t("重启期间，下面容器提供的服务会短暂中断。", "These containers are briefly unavailable while restarting.")}</p>
          <ul className="mt-2 font-mono text-dark-200">{pausing.rows.map((a) => <li key={a.container_id}>{a.name}</li>)}</ul>
        </BtConfirm>
      )}
      {updating && !updating.log && (
        <BtConfirm title={t("更新容器", "Update container")} busy={busy} okText={t("更新", "Update")} onCancel={() => setUpdating(null)}
          onOk={async () => {
            const { app } = updating;
            setBusy(true);
            setError("");
            setOk("");
            try {
              const r = await api.post<{ deploy_id?: string }>(`/apps/${app.container_id}/update`);
              if (r.deploy_id) setUpdating({ app, log: r.deploy_id });
              else { setUpdating(null); setOk(t(`${app.name} 已更新`, `${app.name} updated`)); void load(); }
            } catch (err) {
              setUpdating(null);
              setError(errText(err));
            } finally {
              setBusy(false);
            }
          }}>
          <p>{t(`会拉取 ${updating.app.image || "镜像"} 的最新版本，再用原来的设置重建容器「${updating.app.name}」，期间服务会中断一会儿。`, `Pulls the latest ${updating.app.image || "image"} and recreates ${updating.app.name} with the same settings; it is unavailable meanwhile.`)}</p>
        </BtConfirm>
      )}
      {updating?.log && (
        <BtDialog live title={t(`正在更新 ${updating.app.name}`, `Updating ${updating.app.name}`)} onClose={() => { setUpdating(null); void load(); }} footer={<BtBtn kind="primary" onClick={() => { setUpdating(null); void load(); }}>{t("关闭", "Close")}</BtBtn>}>
          <ProvisionLog sseUrl={`/api/apps/deploy/${updating.log}/log`} onComplete={load} />
        </BtDialog>
      )}
      {removing && (
        <BtConfirm title={t("删除容器", "Delete container")} danger busy={busy} okText={t("删除", "Delete")} onCancel={() => setRemoving(null)}
          onOk={async () => {
            const list = removing;
            await act(() => each(list, (a) => api.delete(`/apps/${a.container_id}`)), t(`已删除 ${list.length} 个容器`, `Deleted ${list.length} container(s)`));
            setRemoving(null);
          }}>
          <p>{t(`确定删除下面 ${removing.length} 个容器吗？容器会被停止并移除，绑定的域名反代也会一起去掉。`, `Delete ${removing.length} container(s)? They are stopped and removed along with their domain proxy.`)}</p>
          <ul className="mt-2 font-mono text-dark-200">{removing.map((a) => <li key={a.container_id}>{a.name}</li>)}</ul>
        </BtConfirm>
      )}
      {removingImage && (
        <BtConfirm title={t("删除镜像", "Delete image")} danger busy={busy} okText={t("删除", "Delete")} onCancel={() => setRemovingImage(null)}
          onOk={async () => {
            const i = removingImage;
            await act(async () => { await api.delete(`/apps/images/${encodeURIComponent(i.id)}`); await loadImages(); }, t("镜像已删除", "Image removed"));
            setRemovingImage(null);
          }}>
          <p>{t("确定删除这个镜像吗？正在被容器使用的镜像删不掉。", "Delete this image? Images in use cannot be removed.")}</p>
          <p className="mt-2 font-mono text-dark-200">{removingImage.repository}:{removingImage.tag}</p>
        </BtConfirm>
      )}
      {pruning && (
        <BtConfirm title={t("清理未使用的镜像", "Prune unused images")} danger busy={busy} okText={t("清理", "Prune")} onCancel={() => setPruning(false)}
          onOk={async () => {
            await act(async () => { await api.post("/apps/images/prune"); await loadImages(); }, t("未使用的镜像已清理", "Unused images pruned"));
            setPruning(false);
          }}>
          <p>{t("所有没有被任何容器使用的镜像都会被删除，以后再用到需要重新下载。", "Every image not used by a container is removed and must be pulled again when needed.")}</p>
        </BtConfirm>
      )}
    </BtPage>
  );
}
