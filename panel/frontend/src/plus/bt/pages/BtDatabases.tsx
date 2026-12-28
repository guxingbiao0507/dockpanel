// 宝塔式的「数据库」页：按引擎分页签、工具栏、带勾选的表格、密码一列可显示和复制、行内文字操作。
// 数据和操作走原版的 /api/databases；表结构、SQL 查询、导入导出仍在原版页面里（「管理」）。
import { useCallback, useEffect, useMemo, useState, type FormEvent } from "react";
import { Link } from "react-router-dom";
import { api } from "../../../api";
import { listAll } from "../../requests";
import {
  BtActions, BtBtn, BtCard, BtConfirm, BtDialog, BtNotice, BtPage, BtRow, BtSearch, BtTable, BtTabs, BtToolbar,
  errText, localTime, useT, type BtColumn,
} from "../kit";

interface Database {
  id: string;
  site_id: string | null;
  stack_id: string | null;
  name: string;
  engine: string;
  db_user: string;
  port: number | null;
  created_at: string;
  external_server_name?: string | null;
  external_host?: string | null;
}
interface Credentials {
  host: string;
  port: number;
  database: string;
  username: string;
  password: string;
  connection_string: string;
  internal_host: string;
}
interface Site {
  id: string;
  domain: string;
}

const ENGINE: Record<string, string> = { mysql: "MySQL", mariadb: "MariaDB", postgres: "PgSQL" };
const day = (iso: string) => localTime(iso).slice(0, 10);

function AddDatabase({ sites, onClose, onDone }: { sites: Site[]; onClose: () => void; onDone: (name: string) => void }) {
  const t = useT();
  const [name, setName] = useState("");
  const [engine, setEngine] = useState("mysql");
  const [siteId, setSiteId] = useState(sites[0]?.id || "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError("");
    try {
      await api.post("/databases", { site_id: siteId || undefined, name: name.trim(), engine });
      onDone(name.trim());
    } catch (err) {
      setError(errText(err));
      setBusy(false);
    }
  };
  return (
    <BtDialog
      title={t("添加数据库", "Add database")}
      onClose={onClose}
      width={600}
      footer={
        <>
          <BtBtn onClick={onClose}>{t("取消", "Cancel")}</BtBtn>
          <BtBtn kind="primary" disabled={busy || !name.trim() || !siteId} onClick={() => (document.getElementById("bt-add-db") as HTMLFormElement | null)?.requestSubmit()}>
            {busy ? t("创建中…", "Creating…") : t("确定", "OK")}
          </BtBtn>
        </>
      }
    >
      <form id="bt-add-db" onSubmit={submit}>
        {error && <div className="mb-4"><BtNotice kind="error">{error}</BtNotice></div>}
        <BtRow label={t("数据库名", "Name")} required hint={t("用户名和密码由面板自动生成，建好后在列表里查看。第一次创建某种数据库要拉取镜像，可能需要一两分钟。", "The user and password are generated; the first database of an engine may take a minute or two.")}>
          <input className="bt-input" value={name} onChange={(e) => setName(e.target.value.replace(/[^A-Za-z0-9_]/g, ""))} placeholder="my_database" autoFocus />
        </BtRow>
        <BtRow label={t("类型", "Engine")}>
          <select className="bt-select" style={{ width: 220 }} value={engine} onChange={(e) => setEngine(e.target.value)}>
            <option value="mysql">MySQL</option>
            <option value="postgres">PostgreSQL</option>
          </select>
        </BtRow>
        <BtRow label={t("所属站点", "Site")} required hint={sites.length === 0 ? <>{t("数据库要挂在一个站点下，", "A database belongs to a site. ")}<Link className="bt-link" to="/sites" onClick={onClose}>{t("先去添加站点", "Add a site first")}</Link></> : t("删除站点时，它名下的数据库会一起删除。", "Deleting the site also deletes its databases.")}>
          <select className="bt-select" style={{ width: 320, maxWidth: "100%" }} value={siteId} onChange={(e) => setSiteId(e.target.value)}>
            {sites.map((s) => <option key={s.id} value={s.id}>{s.domain}</option>)}
          </select>
        </BtRow>
      </form>
    </BtDialog>
  );
}

function CredentialsDialog({ db, onClose }: { db: Database; onClose: () => void }) {
  const t = useT();
  const [cred, setCred] = useState<Credentials | null>(null);
  const [error, setError] = useState("");
  const [copied, setCopied] = useState("");
  useEffect(() => {
    api.get<Credentials>(`/databases/${db.id}/credentials`).then(setCred).catch((e) => setError(errText(e)));
  }, [db.id]);
  const copy = (key: string, text: string) => {
    navigator.clipboard.writeText(text).then(() => {
      setError("");
      setCopied(key);
      window.setTimeout(() => setCopied(""), 1500);
    }).catch((e) => setError(errText(e)));
  };
  const line = (key: string, label: string, value: string) => (
    <BtRow label={label}>
      <span className="flex items-center gap-2">
        <input className="bt-input font-mono" value={value} readOnly />
        <BtBtn onClick={() => copy(key, value)}>{copied === key ? t("已复制", "Copied") : t("复制", "Copy")}</BtBtn>
      </span>
    </BtRow>
  );
  return (
    <BtDialog title={t(`数据库连接信息[${db.name}]`, `Connection details [${db.name}]`)} onClose={onClose} width={640} footer={<BtBtn kind="primary" onClick={onClose}>{t("关闭", "Close")}</BtBtn>}>
      {error && <BtNotice kind="error">{error}</BtNotice>}
      {!cred && !error && <div className="bt-empty">{t("加载中…", "Loading…")}</div>}
      {cred && (
        <>
          {line("db", t("数据库名", "Database"), cred.database)}
          {line("user", t("用户名", "User"), cred.username)}
          {line("pass", t("密码", "Password"), cred.password)}
          {line("host", t("本机地址", "Host"), `${cred.host}:${cred.port}`)}
          {line("inner", t("站点内使用", "From the site"), cred.internal_host)}
          {line("url", t("连接串", "URL"), cred.connection_string)}
        </>
      )}
    </BtDialog>
  );
}

export default function BtDatabases() {
  const t = useT();
  const [dbs, setDbs] = useState<Database[]>([]);
  const [sites, setSites] = useState<Site[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [ok, setOk] = useState("");
  const [tab, setTab] = useState("all");
  const [search, setSearch] = useState("");
  const [adding, setAdding] = useState(false);
  const [showing, setShowing] = useState<Database | null>(null);
  const [resetting, setResetting] = useState<Database | null>(null);
  const [removing, setRemoving] = useState<Database[] | null>(null);
  const [busy, setBusy] = useState(false);
  // 「密码」一列：点了「显示」才去取，取到的只留在这个页面的内存里
  const [shown, setShown] = useState<Record<string, string>>({});

  const load = useCallback(async () => {
    try {
      const [d, s] = await Promise.all([listAll<Database>("/databases"), listAll<Site>("/sites").catch(() => [] as Site[])]);
      setDbs(d);
      setSites(s);
      setError("");
    } catch (err) {
      setError(errText(err));
    } finally {
      setLoading(false);
    }
  }, []);
  useEffect(() => {
    load();
  }, [load]);

  const siteOf = useMemo(() => Object.fromEntries(sites.map((s) => [s.id, s.domain])), [sites]);
  const engines = useMemo(() => [...new Set(dbs.map((d) => d.engine))], [dbs]);
  const tabs = [
    { key: "all", label: t("全部", "All"), count: dbs.length },
    ...engines.map((e) => ({ key: e, label: ENGINE[e] || e, count: dbs.filter((d) => d.engine === e).length })),
  ];
  const q = search.trim().toLowerCase();
  const rows = dbs.filter((d) => (tab === "all" || d.engine === tab) && (!q || d.name.toLowerCase().includes(q) || d.db_user.toLowerCase().includes(q)));

  const reveal = async (d: Database) => {
    if (shown[d.id] !== undefined) {
      const next = { ...shown };
      delete next[d.id];
      setShown(next);
      return;
    }
    try {
      const c = await api.get<Credentials>(`/databases/${d.id}/credentials`);
      setShown((old) => ({ ...old, [d.id]: c.password }));
    } catch (err) {
      setError(errText(err));
    }
  };
  const copyPassword = async (d: Database) => {
    try {
      const c = await api.get<Credentials>(`/databases/${d.id}/credentials`);
      await navigator.clipboard.writeText(c.password);
      setOk(t(`${d.name} 的密码已复制`, `Password of ${d.name} copied`));
    } catch (err) {
      setError(errText(err));
    }
  };

  const columns: BtColumn<Database>[] = [
    { key: "name", title: t("数据库名", "Database"), sort: (d) => d.name, render: (d) => <button type="button" className="bt-link font-medium" onClick={() => setShowing(d)}>{d.name}</button> },
    { key: "user", title: t("用户名", "User"), sort: (d) => d.db_user, render: (d) => <span className="font-mono">{d.db_user}</span> },
    {
      key: "pass", title: t("密码", "Password"),
      render: (d) => (
        <span className="inline-flex items-center gap-2">
          <span className="font-mono">{shown[d.id] !== undefined ? shown[d.id] : "**********"}</span>
          <button type="button" className="bt-link" onClick={() => reveal(d)}>{shown[d.id] !== undefined ? t("隐藏", "Hide") : t("显示", "Show")}</button>
          <button type="button" className="bt-link" onClick={() => copyPassword(d)}>{t("复制", "Copy")}</button>
        </span>
      ),
    },
    { key: "engine", title: t("类型", "Engine"), sort: (d) => d.engine, render: (d) => ENGINE[d.engine] || d.engine },
    { key: "where", title: t("位置", "Location"), render: (d) => (d.external_server_name ? `${d.external_server_name}${d.external_host ? `（${d.external_host}）` : ""}` : d.port ? `127.0.0.1:${d.port}` : t("本机", "Local")) },
    { key: "site", title: t("所属站点", "Site"), render: (d) => (d.site_id && siteOf[d.site_id] ? <Link className="bt-link" to="/sites">{siteOf[d.site_id]}</Link> : d.stack_id ? t("应用栈", "Stack") : "-") },
    { key: "created", title: t("添加时间", "Added"), sort: (d) => d.created_at, render: (d) => day(d.created_at) },
    {
      key: "ops", title: t("操作", "Actions"), align: "right",
      render: (d) => <BtActions actions={[
        { label: t("管理", "Manage"), to: "/databases?view=orig", title: t("表结构、SQL 查询、导入导出、按时间点恢复", "Schema, SQL, import/export, PITR") },
        { label: t("连接信息", "Details"), onClick: () => setShowing(d) },
        { label: t("改密", "Reset"), onClick: () => setResetting(d) },
        { label: t("删除", "Delete"), danger: true, onClick: () => setRemoving([d]) },
      ]} />,
    },
  ];

  const removeAll = async (list: Database[]) => {
    setBusy(true);
    setError("");
    const failed: string[] = [];
    for (const d of list) {
      try {
        await api.delete(`/databases/${d.id}`);
      } catch (err) {
        failed.push(`${d.name}：${errText(err)}`);
      }
    }
    // 先刷新列表再写结果：刷新成功会清掉错误提示
    await load();
    setBusy(false);
    setRemoving(null);
    if (failed.length) setError(t(`${list.length - failed.length} 个已删除，${failed.length} 个失败 — ${failed.join("；")}`, `${list.length - failed.length} deleted, ${failed.length} failed — ${failed.join("; ")}`));
    else setOk(t(`已删除 ${list.length} 个数据库`, `Deleted ${list.length} database(s)`));
  };

  return (
    <BtPage>
      <BtTabs tabs={tabs} active={tab} onChange={setTab} />
      <BtCard>
        {error && <div className="mb-3"><BtNotice kind="error" onClose={() => setError("")}>{error}</BtNotice></div>}
        {ok && <div className="mb-3"><BtNotice kind="ok" onClose={() => setOk("")}>{ok}</BtNotice></div>}
        <BtToolbar>
          <BtBtn kind="primary" onClick={() => setAdding(true)}>{t("添加数据库", "Add database")}</BtBtn>
          <Link className="bt-btn bt-btn-default" to="/databases?view=orig" title={t("原版的数据库页：远程数据库服务器、SQL 查询、导入导出", "The original page: external servers, SQL, import/export")}>{t("高级设置", "Advanced")}</Link>
          <Link className="bt-btn bt-btn-default" to="/plus/offsite">{t("异地备份", "Off-site backup")}</Link>
          <span className="flex-1" />
          <BtSearch value={search} onChange={setSearch} placeholder={t("请输入数据库名称", "Search databases")} />
          <BtBtn onClick={() => { setLoading(true); load(); }}>{t("刷新", "Refresh")}</BtBtn>
        </BtToolbar>
        <BtTable
          rows={rows}
          columns={columns}
          rowKey={(d) => d.id}
          loading={loading}
          empty={q ? t("没有匹配的数据库", "No matching databases") : t("暂无数据", "No data")}
          batch={[{ key: "delete", label: t("删除数据库", "Delete"), run: (list) => setRemoving(list) }]}
        />
      </BtCard>

      {adding && <AddDatabase sites={sites} onClose={() => setAdding(false)} onDone={(name) => { setAdding(false); setOk(t(`数据库 ${name} 已创建`, `Database ${name} created`)); load(); }} />}
      {showing && <CredentialsDialog db={showing} onClose={() => setShowing(null)} />}
      {resetting && (
        <BtConfirm
          title={t("重置数据库密码", "Reset password")}
          busy={busy}
          okText={t("重置", "Reset")}
          onCancel={() => setResetting(null)}
          onOk={async () => {
            const d = resetting;
            setBusy(true);
            try {
              await api.post(`/databases/${d.id}/reset-password`);
              setShown((old) => { const next = { ...old }; delete next[d.id]; return next; });
              setOk(t(`${d.name} 的密码已重置，点「显示」查看新密码。`, `Password of ${d.name} was reset.`));
            } catch (err) {
              setError(errText(err));
            } finally {
              setBusy(false);
              setResetting(null);
            }
          }}
        >
          {t(`给 ${resetting.name} 换一个新的随机密码。站点配置文件里写着的旧密码不会自动更新，需要你自己改。`, `Generate a new random password for ${resetting.name}. Config files that contain the old password are not updated for you.`)}
        </BtConfirm>
      )}
      {removing && (
        <BtConfirm title={t("删除数据库", "Delete database")} danger busy={busy} okText={t("删除", "Delete")} onCancel={() => setRemoving(null)} onOk={() => removeAll(removing)}>
          <p>{t(`确定删除下面 ${removing.length} 个数据库吗？里面的数据会一起删除，不能恢复。`, `Delete ${removing.length} database(s)? Their data is removed and cannot be restored.`)}</p>
          <ul className="mt-2 font-mono text-dark-200">{removing.map((d) => <li key={d.id}>{d.name}</li>)}</ul>
        </BtConfirm>
      )}
    </BtPage>
  );
}
