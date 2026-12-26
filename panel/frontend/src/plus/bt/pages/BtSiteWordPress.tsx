// 宝塔式的站点「WordPress」页：安装、版本和更新、插件和主题管理。
// 数据和操作走原版的 /api/sites/{id}/wordpress。这些接口都是执行完才返回，没有实时进度。
import { useCallback, useEffect, useState } from "react";
import { useParams } from "react-router-dom";
import { api } from "../../../api";
import {
  BtActions, BtBtn, BtCard, BtConfirm, BtDialog, BtNotice, BtPage, BtRow, BtSearch, BtState, BtTable, BtToolbar,
  errText, useT, type BtAction, type BtColumn,
} from "../kit";
import { SiteTabs, eachRow, useSiteDomain } from "./BtSiteCrons";

interface Info { installed: boolean; version?: string; update_available?: string | null; auto_update?: boolean }
interface Item { name: string; status: string; version: string; update: string; title?: string }
interface Safe { rolled_back?: boolean; core_before?: string; core_after?: string; log?: string[] }
interface Ask { title: string; text: string; ok: string; run: () => Promise<unknown> }
type What = "plugin" | "theme";
type Verb = "activate" | "deactivate" | "update" | "delete";

const rowKey = (i: Item) => i.name;
const hasUpdate = (i: Item) => i.update === "available";
/** 必用插件和掉入式插件由文件位置决定，WordPress 不允许启停和删除 */
const fixed = (i: Item) => i.status === "must-use" || i.status === "dropin";
const isOn = (i: Item) => i.status === "active" || i.status === "active-network";
const blankInstall = { url: "", title: "My WordPress Site", admin_user: "admin", admin_pass: "", admin_email: "", db_name: "", db_user: "", db_pass: "", db_host: "localhost" };

function SiteWordPress({ id }: { id: string }) {
  const t = useT();
  const domain = useSiteDomain(id);
  const [tab, setTab] = useState<What>("plugin");
  const [info, setInfo] = useState<Info | null>(null);
  const [infoErr, setInfoErr] = useState("");
  const [items, setItems] = useState<Record<What, Item[] | null>>({ plugin: null, theme: null });
  const [itemErr, setItemErr] = useState<Record<What, string>>({ plugin: "", theme: "" });
  const [search, setSearch] = useState("");
  const [error, setError] = useState("");
  const [ok, setOk] = useState("");
  const [busy, setBusy] = useState("");
  const [install, setInstall] = useState<typeof blankInstall | null>(null);
  const [safe, setSafe] = useState<Safe | null>(null);
  const [ask, setAsk] = useState<Ask | null>(null);

  const base = `/sites/${id}/wordpress`;
  const loadItems = useCallback(async (what: What) => {
    try {
      const d = await api.get<Item[]>(`/sites/${id}/wordpress/${what}s`);
      setItems((old) => ({ ...old, [what]: Array.isArray(d) ? d : [] }));
      setItemErr((old) => ({ ...old, [what]: "" }));
    } catch (err) {
      setItemErr((old) => ({ ...old, [what]: errText(err) }));
    }
  }, [id]);
  // 请求失败和「没有安装」是两回事：失败时只报错，绝不能给出安装入口，否则会装到一个只是暂时连不上的站点上
  const load = useCallback(async () => {
    try {
      const d = await api.get<Info>(`/sites/${id}/wordpress`);
      setInfo(d);
      setInfoErr("");
      if (d.installed) await Promise.all([loadItems("plugin"), loadItems("theme")]);
    } catch (err) {
      setInfoErr(errText(err));
    }
  }, [id, loadItems]);
  useEffect(() => { void load(); }, [load]);

  const act = async (key: string, fn: () => Promise<string | void>, reload: () => Promise<unknown>) => {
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
      await reload();
      setBusy("");
    }
  };

  // 网站地址按有没有证书预填；读不到就留空自己填
  const openInstall = async () => {
    setError("");
    const s = await api.get<{ domain: string; ssl_enabled: boolean }>(`/sites/${id}`).catch(() => null);
    setInstall({ ...blankInstall, url: s ? `${s.ssl_enabled ? "https" : "http"}://${s.domain}` : "" });
  };
  const doInstall = async () => {
    if (!install) return;
    // 安装中途出错时站点可能已经有了一部分文件，所以失败也重新检测
    if (await act("install", async () => { await api.post(`${base}/install`, install); return t("WordPress 已安装", "WordPress installed"); }, load)) setInstall(null);
  };
  const kind = (what: What) => (what === "plugin" ? t("插件", "plugin") : t("主题", "theme"));
  const verbText: Record<Verb, string> = { activate: t("启用", "Activate"), deactivate: t("停用", "Deactivate"), update: t("更新", "Update"), delete: t("删除", "Delete") };
  const runItems = (key: string, what: What, verb: Verb, rows: Item[]) => act(key, async () => {
    await eachRow(rows, (i) => i.name, (i) => api.post(`${base}/${what}/${verb}`, { name: i.name }), t);
    return t(`${rows.length === 1 ? rows[0].name : `${rows.length} 个${kind(what)}`} 已${verbText[verb]}`, `${verbText[verb]}: ${rows.length === 1 ? rows[0].name : `${rows.length} ${kind(what)}s`}`);
  }, () => loadItems(what));
  /** 启用直接执行；停用、更新、删除先确认 */
  const go = (what: What, verb: Verb, rows: Item[]) => {
    if (busy) return;
    if (!rows.length) return setError(t(`选中的${kind(what)}都不能${verbText[verb]}`, `None of the selected ${kind(what)}s can be changed that way`));
    if (verb === "activate" && what === "plugin") return void runItems("item", what, verb, rows);
    const who = rows.length === 1 ? `「${rows[0].name}」` : t(`选中的 ${rows.length} 个${kind(what)}`, `${rows.length} ${kind(what)}s`);
    const text = verb === "delete"
      ? t(`确定删除${kind(what)}${who}吗？它的文件会从网站里删掉，只能重新安装或从备份恢复。${what === "plugin" ? "不会运行插件自带的卸载程序，插件存在数据库里的数据会留下。" : ""}`, `Delete ${who}? Its files are removed; reinstall it or restore a backup to get it back.${what === "plugin" ? " The plugin's own uninstall routine does not run, so its database data stays." : ""}`)
      : verb === "update"
        ? t(`确定更新${who}吗？更新会覆盖${kind(what)}文件，直接改过的代码会丢失。更新前不会自动备份，不能一键退回旧版本。`, `Update ${who}? Its files are overwritten, including local edits. No backup is made first.`)
        : verb === "deactivate"
          ? t(`确定停用${who}吗？相关功能会立即从网站上消失，插件的文件和设置都保留，可以再启用。`, `Deactivate ${who}? Its features stop at once; files and settings are kept.`)
          : t(`确定启用主题${who}吗？网站外观会立即换成这个主题，原来的主题保留，可以再换回来。`, `Activate ${who}? The site's look changes at once; the old theme is kept.`);
    setAsk({ title: `${verbText[verb]}${t("", " ")}${kind(what)}`, text, ok: verbText[verb], run: () => runItems("ask", what, verb, rows) });
  };
  const askUpdate = (target: "core" | "plugins" | "themes") => {
    const name = target === "core" ? t("WordPress 核心", "WordPress core") : target === "plugins" ? t("全部插件", "all plugins") : t("全部主题", "all themes");
    setAsk({
      title: t(`更新${name}`, `Update ${name}`), ok: t("更新", "Update"),
      text: t(`确定更新${name}吗？文件会被覆盖，直接改过的代码会丢失。这里不会先做备份，也不会自动退回；想要失败能退回，请用「安全更新」。`, `Update ${name}? Files are overwritten, including local edits. No backup is made and nothing rolls back; use Safe update for that.`),
      run: () => act("ask", async () => { await api.post(`${base}/update/${target}`, {}); return t(`${name}已更新`, `${name} updated`); }, load),
    });
  };
  const askSafe = () => setAsk({
    title: t("安全更新", "Safe update"), ok: t("开始更新", "Update"),
    text: t("会先给网站文件和数据库做快照，再更新核心、全部插件和全部主题，然后检查 WordPress 能不能运行，不能运行就自动退回快照。退回时，更新期间写入数据库的内容会丢失。整个过程可能要几分钟，请不要关闭页面。", "Takes a snapshot of files and database, updates core, all plugins and themes, then checks that WordPress still runs and rolls back if not. Data written during the update is lost on rollback. This can take a few minutes."),
    run: () => act("ask", async () => { setSafe(await api.post<Safe>(`${base}/update-safe`)); }, load),
  });
  const setAuto = (enabled: boolean, key: string) => act(key, async () => {
    await api.post(`${base}/auto-update`, { enabled });
    return enabled ? t("自动更新已开启", "Auto-update on") : t("自动更新已关闭", "Auto-update off");
  }, load);
  const toggleAuto = () => {
    if (busy) return;
    if (!info?.auto_update) return void setAuto(true, "auto");
    setAsk({
      title: t("关闭自动更新", "Turn off auto-update"), ok: t("关闭", "Turn off"), run: () => setAuto(false, "ask"),
      text: t("确定关闭吗？核心、插件和主题不再每天自动更新，安全补丁要自己手动更新。随时可以重新开启。", "Turn it off? Core, plugins and themes are no longer updated daily, so security fixes are up to you."),
    });
  };

  const statusName = (i: Item) => ({ active: t("已启用", "Active"), "active-network": t("全网启用", "Network active"), inactive: t("未启用", "Inactive"), "must-use": t("必用插件", "Must-use"), dropin: t("掉入式插件", "Drop-in"), parent: t("父主题", "Parent") } as Record<string, string>)[i.status] || i.status;
  const canToggle = (i: Item) => !fixed(i);
  const canDelete = (i: Item) => !fixed(i) && (tab === "plugin" || (i.status !== "active" && i.status !== "parent"));
  const columns: BtColumn<Item>[] = [
    { key: "name", title: tab === "plugin" ? t("插件", "Plugin") : t("主题", "Theme"), sort: (i) => i.name, render: (i) => <span className="font-medium">{i.title ? <>{i.title} <span className="font-mono text-dark-300 font-normal">{i.name}</span></> : i.name}</span> },
    {
      key: "status", title: t("状态", "Status"), sort: (i) => i.status,
      render: (i) => (tab === "plugin" && canToggle(i)
        ? <BtState on={isOn(i)} onText={statusName(i)} offText={statusName(i)} title={isOn(i) ? t("点击停用", "Click to deactivate") : t("点击启用", "Click to activate")} onClick={() => go("plugin", isOn(i) ? "deactivate" : "activate", [i])} />
        : <span className={isOn(i) ? "bt-state on" : "text-dark-300"}>{statusName(i)}</span>),
    },
    { key: "version", title: t("版本", "Version"), render: (i) => <span className="font-mono">{i.version || "-"}</span> },
    { key: "update", title: t("更新", "Update"), sort: (i) => (hasUpdate(i) ? 0 : 1), render: (i) => (hasUpdate(i) ? <span className="bt-tag">{t("有新版本", "Available")}</span> : <span className="text-dark-300">{i.update === "none" || !i.update ? t("已是最新", "Up to date") : t("无可用更新", "None offered")}</span>) },
    {
      key: "ops", title: t("操作", "Actions"), align: "right",
      render: (i) => {
        const list: BtAction[] = [];
        if (tab === "plugin" && canToggle(i)) list.push({ label: isOn(i) ? verbText.deactivate : verbText.activate, disabled: !!busy, onClick: () => go("plugin", isOn(i) ? "deactivate" : "activate", [i]) });
        if (tab === "theme" && i.status !== "active") list.push({ label: verbText.activate, disabled: !!busy, onClick: () => go("theme", "activate", [i]) });
        if (hasUpdate(i)) list.push({ label: verbText.update, disabled: !!busy, onClick: () => go(tab, "update", [i]) });
        if (canDelete(i)) list.push({ label: verbText.delete, danger: true, disabled: !!busy, onClick: () => go(tab, "delete", [i]) });
        return list.length ? <BtActions actions={list} /> : "-";
      },
    },
  ];

  const q = search.trim().toLowerCase();
  const list = items[tab];
  const rows = (list || []).filter((i) => !q || i.name.toLowerCase().includes(q) || (i.title || "").toLowerCase().includes(q));
  const pluginUp = (items.plugin || []).filter(hasUpdate).length;
  const themeUp = (items.theme || []).filter(hasUpdate).length;
  const count = (what: What) => (items[what] ? items[what]!.length : itemErr[what] ? t("读取失败", "Failed") : "…");
  const installed = !!info?.installed;
  // 更新各部分的结果只写在日志里：某一部分更新失败、或者回滚本身失败，接口照样算成功
  const safeLog = safe?.log || [];
  const rollbackFailed = safeLog.find((l) => l.startsWith("Rollback failed"));
  const partFailed = safeLog.some((l) => l.startsWith("Updates:") && l.includes("failed"));
  const field = (key: keyof typeof blankInstall, label: string, opts: { type?: string; hint?: string; placeholder?: string; optional?: boolean } = {}) => install && (
    <BtRow label={label} required={!opts.optional} hint={opts.hint}>
      <input className="bt-input" type={opts.type || "text"} autoComplete={opts.type === "password" ? "new-password" : "off"} value={install[key]} placeholder={opts.placeholder} onChange={(e) => setInstall({ ...install, [key]: e.target.value })} />
    </BtRow>
  );
  const refresh = <BtBtn disabled={!!busy} onClick={() => { setBusy("refresh"); void load().finally(() => setBusy("")); }}>{busy === "refresh" ? t("读取中…", "Loading…") : t("刷新", "Refresh")}</BtBtn>;

  return (
    <BtPage>
      <SiteTabs id={id} page="wordpress" domain={domain} active={installed && !infoErr ? tab : "wp"} onChange={(k) => { if (k === "plugin" || k === "theme") { setSearch(""); setTab(k); } }}
        tabs={installed && !infoErr ? [{ key: "plugin", label: t("插件", "Plugins"), count: items.plugin?.length }, { key: "theme", label: t("主题", "Themes"), count: items.theme?.length }] : [{ key: "wp", label: "WordPress" }]} />
      <BtCard>
        {!install && error && <div className="mb-3"><BtNotice kind="error" onClose={() => setError("")}>{error}</BtNotice></div>}
        {ok && <div className="mb-3"><BtNotice kind="ok" onClose={() => setOk("")}>{ok}</BtNotice></div>}

        {infoErr ? (
          <>
            <div className="mb-3"><BtNotice kind="error">{t(`WordPress 状态读取失败：${infoErr}`, `Could not load the WordPress status: ${infoErr}`)}</BtNotice></div>
            {refresh}
          </>
        ) : !info ? <div className="bt-empty">{t("加载中…", "Loading…")}</div> : !installed ? (
          <div className="bt-empty">
            <p className="mb-4">{t("这个网站的根目录里没有 WordPress（没有找到 wp-config.php）。", "No WordPress in this site's document root (wp-config.php not found).")}</p>
            <span className="inline-flex gap-2"><BtBtn kind="primary" disabled={!!busy} onClick={() => { void openInstall(); }}>{t("安装 WordPress", "Install WordPress")}</BtBtn>{refresh}</span>
          </div>
        ) : (
          <>
            <dl className="bt-kv mb-4">
              <div><dt>{t("WordPress 版本", "Version")}</dt><dd>{info.version || "-"}</dd></div>
              <div><dt>{t("核心更新", "Core update")}</dt><dd className={info.update_available ? "text-danger-500" : undefined}>{info.update_available ? t(`可更新到 ${info.update_available}`, `${info.update_available} available`) : t("没有发现新版本", "None found")}</dd></div>
              <div><dt>{t("插件", "Plugins")}</dt><dd>{count("plugin")}{pluginUp > 0 && <span className="ml-2 text-danger-500">{t(`${pluginUp} 个可更新`, `${pluginUp} to update`)}</span>}</dd></div>
              <div><dt>{t("主题", "Themes")}</dt><dd>{count("theme")}{themeUp > 0 && <span className="ml-2 text-danger-500">{t(`${themeUp} 个可更新`, `${themeUp} to update`)}</span>}</dd></div>
              <div><dt>{t("自动更新", "Auto-update")}</dt><dd><BtState on={!!info.auto_update} onText={t("已开启", "On")} offText={t("已关闭", "Off")} title={info.auto_update ? t("点击关闭", "Click to turn off") : t("点击开启", "Click to turn on")} onClick={toggleAuto} /></dd></div>
            </dl>
            <BtToolbar>
              <BtBtn kind="primary" disabled={!!busy} onClick={askSafe} title={t("先做快照再更新，出问题自动退回", "Snapshot first, roll back on failure")}>{t("安全更新", "Safe update")}</BtBtn>
              {info.update_available && <BtBtn disabled={!!busy} onClick={() => askUpdate("core")}>{t("更新核心", "Update core")}</BtBtn>}
              {pluginUp > 0 && <BtBtn disabled={!!busy} onClick={() => askUpdate("plugins")}>{t("更新全部插件", "Update all plugins")}</BtBtn>}
              {themeUp > 0 && <BtBtn disabled={!!busy} onClick={() => askUpdate("themes")}>{t("更新全部主题", "Update all themes")}</BtBtn>}
              {busy && busy !== "refresh" && <span className="text-dark-300">{t("正在执行，请稍候…", "Working…")}</span>}
              <span className="flex-1" />
              <BtSearch value={search} onChange={setSearch} placeholder={tab === "plugin" ? t("请输入插件名称", "Search plugins") : t("请输入主题名称", "Search themes")} />
              {refresh}
            </BtToolbar>
            {itemErr[tab] && <div className="mb-3"><BtNotice kind="error">{t(`${kind(tab)}列表读取失败：${itemErr[tab]}`, `Could not load the ${kind(tab)}s: ${itemErr[tab]}`)}</BtNotice></div>}
            <BtTable key={tab} rows={rows} columns={columns} rowKey={rowKey} loading={list === null && !itemErr[tab]}
              empty={list === null ? t("读取失败", "Failed to load") : q ? t("没有匹配的结果", "No match") : tab === "plugin" ? t("没有安装插件", "No plugins installed") : t("没有安装主题", "No themes installed")}
              batch={[
                ...(tab === "plugin" ? [
                  { key: "on", label: verbText.activate, run: (r: Item[]) => go("plugin", "activate", r.filter((i) => canToggle(i) && !isOn(i))) },
                  { key: "off", label: verbText.deactivate, run: (r: Item[]) => go("plugin", "deactivate", r.filter((i) => canToggle(i) && isOn(i))) },
                ] : []),
                { key: "update", label: verbText.update, run: (r: Item[]) => go(tab, "update", r.filter(hasUpdate)) },
                { key: "delete", label: verbText.delete, run: (r: Item[]) => go(tab, "delete", r.filter(canDelete)) },
              ]} />
            <ul className="bt-tips mt-3">
              <li>{t("「安全更新」会先做快照，服务器上保留最近 5 份；其他更新按钮不做备份。", "Safe update takes a snapshot first (the last 5 are kept); the other update buttons do not.")}</li>
              <li>{t("自动更新在每天 3 点（服务器时区）更新核心、插件和主题，不做快照。", "Auto-update runs daily at 03:00 server time for core, plugins and themes, without a snapshot.")}</li>
              <li>{t("更新时间较长时页面可能先报超时，但服务器上还在继续执行。先等几分钟再刷新看版本，不要重复点。", "A long update may report a timeout while it is still running on the server. Wait a few minutes and refresh instead of clicking again.")}</li>
              <li>{t("安装新插件和主题请到 WordPress 后台操作。", "Install new plugins and themes from the WordPress admin.")}</li>
            </ul>
          </>
        )}
      </BtCard>

      {install && (
        <BtDialog title={t("安装 WordPress", "Install WordPress")} width={640} onClose={() => { if (busy !== "install") setInstall(null); }}
          footer={<><BtBtn disabled={busy === "install"} onClick={() => setInstall(null)}>{t("取消", "Cancel")}</BtBtn><BtBtn kind="primary" onClick={() => { void doInstall(); }}
            disabled={!!busy || !install.url || !install.admin_user || !install.admin_pass || !install.admin_email || !install.db_name || !install.db_user}>{busy === "install" ? t("安装中…", "Installing…") : t("安装", "Install")}</BtBtn></>}>
          {error && <div className="mb-4"><BtNotice kind="error">{error}</BtNotice></div>}
          <div className="mb-4"><BtNotice kind="info">{t("会把最新版 WordPress 下载到网站根目录，同名文件会被覆盖。要先有一个空的 MySQL 或 MariaDB 数据库，可以在「数据库」页创建。", "The latest WordPress is downloaded into the document root, overwriting files with the same name. You need an empty MySQL or MariaDB database; create one on the Databases page.")}</BtNotice></div>
          {field("url", t("网站地址", "Site URL"), { placeholder: "https://example.com", hint: t("网站有证书用 https://，没有证书用 http://。", "https:// if the site has a certificate, otherwise http://.") })}
          {field("title", t("网站标题", "Title"), { optional: true })}
          {field("admin_user", t("管理员账号", "Admin user"))}
          {field("admin_pass", t("管理员密码", "Admin password"), { type: "password", hint: t("面板不保存这个密码，请自己记好。", "The panel does not keep this password.") })}
          {field("admin_email", t("管理员邮箱", "Admin email"), { type: "email", placeholder: "admin@example.com" })}
          {field("db_name", t("数据库名", "Database"))}
          {field("db_user", t("数据库用户", "Database user"))}
          {field("db_pass", t("数据库密码", "Database password"), { type: "password", optional: true })}
          {field("db_host", t("数据库地址", "Database host"), { hint: t("面板创建的数据库要填「127.0.0.1:端口」，端口在「数据库」页查看。", "For a database made by the panel use 127.0.0.1:port; see the Databases page.") })}
        </BtDialog>
      )}

      {safe && (
        <BtDialog title={t("安全更新结果", "Safe update result")} width={640} onClose={() => setSafe(null)} footer={<BtBtn onClick={() => setSafe(null)}>{t("关闭", "Close")}</BtBtn>}>
          <div className="mb-3">
            {rollbackFailed ? <BtNotice kind="error">{t("更新后 WordPress 不能运行，而且自动退回也失败了，网站现在可能打不开。请用「备份」页的备份恢复。", "WordPress does not run after the update and the rollback failed too; the site may be down. Restore a backup.")}</BtNotice>
              : safe.rolled_back ? <BtNotice kind="error">{t("更新后 WordPress 不能运行，已经退回到更新前的快照。", "WordPress did not run after the update; rolled back to the snapshot.")}</BtNotice>
                : partFailed ? <BtNotice kind="error">{t("网站运行正常，但有一部分没有更新成功，见下面的日志。", "The site runs, but part of the update failed; see the log.")}</BtNotice>
                  : <BtNotice kind="ok">{t(`更新完成，核心版本 ${safe.core_before || "?"} → ${safe.core_after || "?"}。`, `Done. Core ${safe.core_before || "?"} → ${safe.core_after || "?"}.`)}</BtNotice>}
          </div>
          <pre className="bt-pre">{safeLog.join("\n") || t("（没有日志）", "(no log)")}</pre>
        </BtDialog>
      )}

      {ask && (
        <BtConfirm title={ask.title} danger busy={busy === "ask"} okText={ask.ok} onCancel={() => { if (busy !== "ask") setAsk(null); }} onOk={async () => { await ask.run(); setAsk(null); }}>
          <p>{ask.text}</p>
        </BtConfirm>
      )}
    </BtPage>
  );
}

export default function BtSiteWordPress() {
  const { id } = useParams<{ id: string }>();
  return id ? <SiteWordPress key={id} id={id} /> : null;
}
