// 宝塔式的「文件」页：地址栏、工具栏、文件表格、多标签编辑器。
// 地址是 /plus/files（菜单入口，自动进入上次的站点）或 /sites/{id}/files?path=…。
// 数据走原版的 /api/sites/{id}/files：范围是各站点的目录，不是整台服务器；
// 复制、压缩解压、改权限没有对应的接口，这里也就没有这些按钮。
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { Link, useLocation, useNavigate, useSearchParams } from "react-router-dom";
import { api } from "../../../api";
import { listAll } from "../../requests";
import { UPLOAD_MAX_FILE_BYTES } from "../../../constants";
import {
  BtActions, BtBtn, BtCard, BtConfirm, BtDialog, BtNotice, BtPage, BtRow, BtSearch, BtTable, BtToolbar,
  errText, localTime, useT, type BtColumn,
} from "../kit";

interface Entry { name: string; is_dir: boolean; size: number; modified: string }
interface Site { id: string; domain: string }
interface OpenFile { path: string; text: string; saved: string }

const LAST_SITE = "dpplus-bt-files-site";
const MAX_TEXT = 2 * 1024 * 1024;
const ROOT = ".";
const join = (dir: string, name: string) => (dir === ROOT ? name : `${dir}/${name}`);
const base = (path: string) => path.split("/").pop() || path;
const size = (n: number) => (n >= 1 << 30 ? `${(n / (1 << 30)).toFixed(2)} GB` : n >= 1 << 20 ? `${(n / (1 << 20)).toFixed(2)} MB` : n >= 1024 ? `${(n / 1024).toFixed(2)} KB` : `${n} B`);
// 明显不是文本的，点文件名时不去尝试打开
const BINARY = /\.(png|jpe?g|gif|webp|ico|bmp|avif|zip|gz|tgz|bz2|xz|7z|rar|tar|pdf|docx?|xlsx?|pptx?|mp[34]|mov|avi|mkv|wav|ogg|woff2?|ttf|otf|eot|exe|so|bin|phar|sqlite3?|db)$/i;

function FileIcon({ dir }: { dir: boolean }) {
  return dir ? (
    <svg className="w-5 h-5 shrink-0" viewBox="0 0 24 24" aria-hidden="true"><path fill="#f5b73d" d="M3 6a2 2 0 0 1 2-2h4.2a2 2 0 0 1 1.5.7L12 6h7a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" /><path fill="#ffd166" d="M3 10h18v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" /></svg>
  ) : (
    <svg className="w-5 h-5 shrink-0" viewBox="0 0 24 24" fill="none" stroke="#7b8494" strokeWidth={1.5} aria-hidden="true"><path strokeLinejoin="round" d="M6 3h8l4 4v14H6z" /><path strokeLinejoin="round" d="M14 3v4h4M9 12h6M9 15.5h6" /></svg>
  );
}

/** 带行号的文本框。行号跟着正文滚动。 */
function CodeArea({ value, onChange, onSave }: { value: string; onChange: (v: string) => void; onSave: () => void }) {
  const t = useT();
  const gutter = useRef<HTMLPreElement>(null);
  const numbers = useMemo(() => Array.from({ length: value.split("\n").length }, (_, i) => i + 1).join("\n"), [value]);
  const onKey = (e: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
      e.preventDefault();
      onSave();
    }
  };
  return (
    <div className="bt-editor">
      <pre ref={gutter} className="bt-editor-lines" aria-hidden="true">{numbers}</pre>
      <textarea value={value} spellCheck={false} wrap="off" aria-label={t("文件内容", "File content")}
        onChange={(e) => onChange(e.target.value)} onKeyDown={onKey}
        onScroll={(e) => { if (gutter.current) gutter.current.scrollTop = e.currentTarget.scrollTop; }} />
    </div>
  );
}

export default function BtFiles() {
  const t = useT();
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const [params] = useSearchParams();
  const siteId = pathname.match(/^\/sites\/([^/]+)\/files/)?.[1] || "";
  const dir = params.get("path") || ROOT;

  const [sites, setSites] = useState<Site[] | null>(null);
  const [entries, setEntries] = useState<Entry[] | null>(null);
  const [address, setAddress] = useState("");
  const [search, setSearch] = useState("");
  const [error, setError] = useState("");
  const [ok, setOk] = useState("");
  const [busy, setBusy] = useState("");
  const [creating, setCreating] = useState<"file" | "dir" | null>(null);
  const [name, setName] = useState("");
  const [renaming, setRenaming] = useState<Entry | null>(null);
  const [removing, setRemoving] = useState<Entry[] | null>(null);
  const [overwrite, setOverwrite] = useState<{ files: File[]; clash: string[] } | null>(null);
  const [cut, setCut] = useState<{ site: string; dir: string; names: string[] } | null>(null);
  const [dragging, setDragging] = useState(false);
  const [open, setOpen] = useState<OpenFile[]>([]);
  const [current, setCurrent] = useState("");
  const [showEditor, setShowEditor] = useState(false);
  const [discard, setDiscard] = useState<string[] | null>(null);
  const picker = useRef<HTMLInputElement>(null);

  const site = sites?.find((s) => s.id === siteId);
  const root = `/var/www/${site?.domain || ""}`;
  const go = useCallback((id: string, path: string) => navigate(`/sites/${id}/files${path === ROOT ? "" : `?path=${encodeURIComponent(path)}`}`), [navigate]);

  useEffect(() => {
    listAll<Site>("/sites").then(setSites).catch((e) => { setSites([]); setError(errText(e)); });
  }, []);
  // 从菜单进来时没有站点：回到上次看的那个，没有就用第一个
  useEffect(() => {
    if (siteId) {
      try { localStorage.setItem(LAST_SITE, siteId); } catch { /* 存不了就算了 */ }
      return;
    }
    if (!sites?.length) return;
    let last: string | null = null;
    try { last = localStorage.getItem(LAST_SITE); } catch { /* 同上 */ }
    navigate(`/sites/${(sites.find((s) => s.id === last) || sites[0]).id}/files`, { replace: true });
  }, [siteId, sites, navigate]);

  // 只认最后一次请求，免得慢的那次把新目录的内容盖掉
  const seq = useRef(0);
  const load = useCallback(async () => {
    if (!siteId) return;
    const mine = ++seq.current;
    try {
      const list = await api.get<Entry[]>(`/sites/${siteId}/files?path=${encodeURIComponent(dir)}`);
      if (mine === seq.current) setEntries(list);
    } catch (err) {
      if (mine !== seq.current) return;
      setEntries([]);
      setError(errText(err));
    }
  }, [siteId, dir]);
  useEffect(() => {
    setEntries(null);
    setSearch("");
    setError("");
    void load();
  }, [load]);
  useEffect(() => setAddress(dir === ROOT ? "/" : `/${dir}`), [dir, siteId]);

  // 换站点时编辑器里的文件不能跟着换到另一个站点去保存
  useEffect(() => {
    setOpen([]);
    setShowEditor(false);
  }, [siteId]);
  const dirty = open.filter((f) => f.text !== f.saved);
  const hasDirty = dirty.length > 0;
  useEffect(() => {
    if (!hasDirty) return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [hasDirty]);

  /** 逐个处理，最后一起报告；失败的说出原因 */
  const each = async <T,>(key: string, list: T[], label: (x: T) => string, fn: (x: T) => Promise<unknown>, done: (n: number) => string) => {
    setBusy(key);
    setError("");
    setOk("");
    const failed: string[] = [];
    for (const x of list) {
      try {
        await fn(x);
      } catch (err) {
        failed.push(`${label(x)}：${errText(err)}`);
      }
    }
    const good = list.length - failed.length;
    if (good) setOk(done(good));
    if (failed.length) setError(t(`${failed.length} 个失败 — ${failed.join("；")}`, `${failed.length} failed — ${failed.join("; ")}`));
    await load();
    setBusy("");
    return failed.length === 0;
  };

  // 改名、移动、删除以后，编辑器里开着的文件要跟上，否则一保存就在旧位置又生成一份
  const follow = (from: string, to: string | null) => {
    const hit = (p: string) => p === from || p.startsWith(`${from}/`);
    const move = (p: string) => (to !== null && hit(p) ? to + p.slice(from.length) : p);
    setOpen((old) => (to === null ? old.filter((f) => !hit(f.path)) : old.map((f) => ({ ...f, path: move(f.path) }))));
    setCurrent(move);
  };
  const move = async (from: string, to: string) => {
    await api.post(`/sites/${siteId}/files/rename`, { from, to });
    follow(from, to);
  };

  const badName = (n: string) => !n.trim() || n.includes("/") || n === "." || n === "..";
  const create = async () => {
    const kind = creating;
    if (!kind || badName(name)) return;
    const n = name.trim();
    if (await each("create", [n], (x) => x, (x) => api.post(`/sites/${siteId}/files/create?path=${encodeURIComponent(join(dir, x))}&type=${kind}`), () => t(`${n} 已创建`, `${n} created`))) setCreating(null);
  };
  const rename = async () => {
    if (!renaming || badName(name)) return;
    const from = renaming.name;
    const to = name.trim();
    if (await each("rename", [from], (x) => x, () => move(join(dir, from), join(dir, to)), () => t(`${from} 已改名为 ${to}`, `${from} renamed to ${to}`))) setRenaming(null);
  };
  const paste = async () => {
    if (!cut) return;
    const c = cut;
    if (await each("paste", c.names, (x) => x, (x) => move(join(c.dir, x), join(dir, x)), (n) => t(`已移动 ${n} 项到当前目录`, `Moved ${n} item(s) here`))) setCut(null);
  };
  // 不能移进自己里面；同一目录里粘贴没有意义
  const pasteBlocked = !cut || cut.site !== siteId || cut.dir === dir || cut.names.some((n) => dir === join(cut.dir, n) || dir.startsWith(`${join(cut.dir, n)}/`));

  const upload = async (files: File[]) => {
    setOverwrite(null);
    await each("upload", files, (f) => f.name, async (f) => {
      if (f.size > UPLOAD_MAX_FILE_BYTES) throw new Error(t(`有 ${size(f.size)}，超过网页上传的上限 ${(UPLOAD_MAX_FILE_BYTES / 1e6).toFixed(1)} MB，请用 SFTP、rsync 或 scp 传`, `${size(f.size)} exceeds the ${(UPLOAD_MAX_FILE_BYTES / 1e6).toFixed(1)} MB upload limit; use SFTP, rsync or scp`));
      const content = await new Promise<string>((resolve, reject) => {
        const r = new FileReader();
        r.onload = () => resolve((r.result as string).split(",")[1] || "");
        r.onerror = () => reject(new Error(t("读取不了这个文件", "Could not read the file")));
        r.readAsDataURL(f);
      });
      await api.post(`/sites/${siteId}/files/upload`, { path: dir, filename: f.name, content });
    }, (n) => t(`已上传 ${n} 个文件`, `Uploaded ${n} file(s)`));
  };
  const pickUpload = (files: File[]) => {
    if (!files.length || !entries) return;
    const clash = files.filter((f) => entries.some((e) => e.name === f.name)).map((f) => f.name);
    if (clash.length) setOverwrite({ files, clash });
    else void upload(files);
  };

  const openFile = async (e: Entry) => {
    const path = join(dir, e.name);
    setOk("");
    if (!open.some((f) => f.path === path)) {
      setBusy("open");
      setError("");
      try {
        const { content } = await api.get<{ content: string }>(`/sites/${siteId}/files/read?path=${encodeURIComponent(path)}`);
        setOpen((old) => (old.some((f) => f.path === path) ? old : [...old, { path, text: content, saved: content }]));
      } catch (err) {
        setError(`${e.name}：${errText(err)}`);
        return;
      } finally {
        setBusy("");
      }
    }
    setCurrent(path);
    setShowEditor(true);
  };
  const saveFile = async (path: string) => {
    const f = open.find((x) => x.path === path);
    if (!f || busy === "save") return;
    const text = f.text;
    setBusy("save");
    setError("");
    setOk("");
    try {
      await api.put(`/sites/${siteId}/files/write`, { path, content: text });
      setOpen((old) => old.map((x) => (x.path === path ? { ...x, saved: text } : x)));
      setOk(t(`${base(path)} 已保存`, `${base(path)} saved`));
      void load();
    } catch (err) {
      setError(errText(err));
    } finally {
      setBusy("");
    }
  };
  const drop = (paths: string[]) => {
    const rest = open.filter((f) => !paths.includes(f.path));
    setOpen(rest);
    setDiscard(null);
    if (rest.length === 0) setShowEditor(false);
    else if (paths.includes(current)) setCurrent(rest[rest.length - 1].path);
  };
  const closeFiles = (paths: string[]) => {
    if (dirty.some((f) => paths.includes(f.path))) setDiscard(paths);
    else drop(paths);
  };

  const shown = useMemo(() => {
    const q = search.trim().toLowerCase();
    return (entries || []).filter((e) => !q || e.name.toLowerCase().includes(q));
  }, [entries, search]);
  const rowKey = useCallback((e: Entry) => e.name, []);
  const download = (e: Entry) => `/api/sites/${siteId}/files/download?path=${encodeURIComponent(join(dir, e.name))}`;
  const editable = (e: Entry) => !e.is_dir && e.size <= MAX_TEXT && !BINARY.test(e.name);

  const columns: BtColumn<Entry>[] = [
    {
      key: "name", title: t("文件名称", "Name"), sort: (e) => `${e.is_dir ? 0 : 1}${e.name.toLowerCase()}`,
      render: (e) => {
        const body = <><FileIcon dir={e.is_dir} /><span className="truncate" style={{ maxWidth: 340 }} title={e.name}>{e.name}</span></>;
        const waiting = cut?.site === siteId && cut.dir === dir && cut.names.includes(e.name);
        const cls = `inline-flex items-center gap-2 ${waiting ? "opacity-50" : ""}`;
        return e.is_dir || editable(e)
          ? <button type="button" className={`${cls} hover:text-rust-400`} onClick={() => (e.is_dir ? go(siteId, join(dir, e.name)) : void openFile(e))}>{body}</button>
          : <span className={cls}>{body}</span>;
      },
    },
    { key: "size", title: t("大小", "Size"), sort: (e) => (e.is_dir ? -1 : e.size), render: (e) => (e.is_dir ? "-" : size(e.size)) },
    { key: "time", title: t("修改时间", "Modified"), sort: (e) => e.modified, render: (e) => localTime(e.modified, true) },
    {
      key: "ops", title: t("操作", "Actions"), align: "right",
      render: (e) => (
        <span className="bt-actions">
          {!e.is_dir && <><a className="bt-link" href={download(e)} download>{t("下载", "Download")}</a><span className="bt-actions-sep" aria-hidden="true">|</span></>}
          <BtActions actions={[
            e.is_dir
              ? { label: t("打开", "Open"), onClick: () => go(siteId, join(dir, e.name)) }
              : { label: t("编辑", "Edit"), disabled: !editable(e), title: editable(e) ? undefined : t("不是文本文件，或超过 2 MB", "Not a text file, or larger than 2 MB"), onClick: () => { void openFile(e); } },
            { label: t("重命名", "Rename"), onClick: () => { setError(""); setName(e.name); setRenaming(e); } },
            { label: t("删除", "Delete"), danger: true, onClick: () => setRemoving([e]) },
          ]} />
        </span>
      ),
    },
  ];

  const crumbs = dir === ROOT ? [] : dir.split("/");
  const file = open.find((f) => f.path === current) || open[0];
  const notices = (
    <>
      {error && <div className="mb-3"><BtNotice kind="error" onClose={() => setError("")}>{error}</BtNotice></div>}
      {ok && <div className="mb-3"><BtNotice kind="ok" onClose={() => setOk("")}>{ok}</BtNotice></div>}
    </>
  );
  const inDialog = showEditor || !!creating || !!renaming;

  if (sites && sites.length === 0) {
    return (
      <BtPage><BtCard>
        {notices}
        <div className="bt-empty">{t("还没有网站。文件管理的范围是各网站的目录，先建一个网站。", "No sites yet. The file manager works on site directories; create a site first.")} <Link className="bt-link" to="/sites">{t("去添加站点", "Add a site")}</Link></div>
      </BtCard></BtPage>
    );
  }

  return (
    <BtPage>
      <div className="bt-card bt-path">
        <BtBtn disabled={dir === ROOT} title={t("上级目录", "Up one level")} onClick={() => go(siteId, crumbs.slice(0, -1).join("/") || ROOT)}>↑</BtBtn>
        <select className="bt-select" value={siteId} onChange={(e) => go(e.target.value, ROOT)} aria-label={t("网站", "Site")} disabled={hasDirty} title={hasDirty ? t("先保存或关闭没保存的文件", "Save or close unsaved files first") : undefined}>
          {(sites || []).map((s) => <option key={s.id} value={s.id}>{s.domain}</option>)}
        </select>
        <form className="flex-1 min-w-0" onSubmit={(e) => { e.preventDefault(); go(siteId, address.split("/").filter((x) => x && x !== ".").join("/") || ROOT); }}>
          <input className="bt-input font-mono" value={address} onChange={(e) => setAddress(e.target.value)} aria-label={t("目录地址，回车进入", "Directory; press Enter to open")} title={t(`相对于 ${root}，回车进入`, `Relative to ${root}; press Enter`)} />
        </form>
        <BtBtn onClick={() => { setEntries(null); void load(); }}>{t("刷新", "Refresh")}</BtBtn>
        <BtSearch value={search} onChange={setSearch} placeholder={t("搜索当前目录", "Search this folder")} />
      </div>

      <div className={`bt-drop${dragging ? " on" : ""}`}
        onDragOver={(e) => { if (e.dataTransfer.types.includes("Files")) { e.preventDefault(); setDragging(true); } }}
        onDragLeave={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node)) setDragging(false); }}
        onDrop={(e) => { e.preventDefault(); setDragging(false); pickUpload(Array.from(e.dataTransfer.files)); }}>
        <BtCard>
          {!inDialog && notices}
          <BtToolbar>
            <BtBtn kind="primary" disabled={!!busy || !entries} onClick={() => picker.current?.click()}>{busy === "upload" ? t("上传中…", "Uploading…") : t("上传", "Upload")}</BtBtn>
            <input ref={picker} type="file" multiple className="hidden" aria-label={t("选择要上传的文件", "Files to upload")} onChange={(e) => { pickUpload(Array.from(e.target.files || [])); e.target.value = ""; }} />
            <BtBtn onClick={() => { setError(""); setName(""); setCreating("file"); }}>{t("新建文件", "New file")}</BtBtn>
            <BtBtn onClick={() => { setError(""); setName(""); setCreating("dir"); }}>{t("新建目录", "New folder")}</BtBtn>
            <Link className="bt-btn bt-btn-default" to={`/terminal?site=${siteId}`}>{t("终端", "Terminal")}</Link>
            {open.length > 0 && <BtBtn onClick={() => setShowEditor(true)}>{t(`编辑器（${open.length}）`, `Editor (${open.length})`)}</BtBtn>}
            {cut && (
              <>
                <BtBtn kind="primary" disabled={pasteBlocked || !!busy} title={pasteBlocked ? t("到同一网站的另一个目录里粘贴；不能移进自己里面", "Paste in another folder of the same site") : undefined} onClick={() => { void paste(); }}>{t(`粘贴（${cut.names.length}）`, `Paste (${cut.names.length})`)}</BtBtn>
                <button type="button" className="bt-link" onClick={() => setCut(null)}>{t("取消剪切", "Cancel cut")}</button>
              </>
            )}
            <span className="flex-1" />
            <nav className="bt-crumbs font-mono" aria-label={t("当前位置", "Location")}>
              <button type="button" className="bt-link" onClick={() => go(siteId, ROOT)}>{site?.domain || "/"}</button>
              {crumbs.map((c, i) => <span key={i}> / {i === crumbs.length - 1 ? c : <button type="button" className="bt-link" onClick={() => go(siteId, crumbs.slice(0, i + 1).join("/"))}>{c}</button>}</span>)}
            </nav>
          </BtToolbar>
          <BtTable key={`${siteId}:${dir}`} rows={shown} columns={columns} rowKey={rowKey} loading={entries === null} empty={search ? t("没有匹配的文件", "No matches") : t("空目录", "Empty folder")} pageSizes={[100, 200, 500]}
            batch={[
              { key: "cut", label: t("剪切", "Cut"), run: (list) => setCut({ site: siteId, dir, names: list.map((e) => e.name) }) },
              { key: "delete", label: t("删除", "Delete"), run: setRemoving },
            ]} />
          <ul className="bt-tips mt-3">
            <li>{t(`这里管理的是网站目录 ${root}，不是整台服务器；服务器上的其他文件用终端处理。`, `This manages ${root}, not the whole server; use the terminal for other files.`)}</li>
            <li>{t(`文件可以直接拖进来上传，单个不超过 ${(UPLOAD_MAX_FILE_BYTES / 1e6).toFixed(1)} MB。没有回收站，删除后不能恢复。`, `Drop files here to upload, up to ${(UPLOAD_MAX_FILE_BYTES / 1e6).toFixed(1)} MB each. There is no recycle bin.`)}</li>
          </ul>
        </BtCard>
      </div>

      {(creating || renaming) && (
        <BtDialog title={renaming ? t("重命名", "Rename") : creating === "dir" ? t("新建目录", "New folder") : t("新建文件", "New file")} width={480} onClose={() => { setCreating(null); setRenaming(null); }}
          footer={
            <>
              <BtBtn onClick={() => { setCreating(null); setRenaming(null); }}>{t("取消", "Cancel")}</BtBtn>
              <BtBtn kind="primary" disabled={!!busy || badName(name) || (!!renaming && name.trim() === renaming.name)} onClick={() => { void (renaming ? rename() : create()); }}>{t("确定", "OK")}</BtBtn>
            </>
          }>
          {error && <div className="mb-4"><BtNotice kind="error">{error}</BtNotice></div>}
          <BtRow label={t("名称", "Name")} required hint={name.includes("/") ? t("名称里不能有 /", "The name cannot contain /") : undefined}>
            <input className="bt-input font-mono" autoFocus value={name} onChange={(e) => setName(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter" && !busy) void (renaming ? rename() : create()); }} />
          </BtRow>
        </BtDialog>
      )}

      {showEditor && (
        <BtDialog title={t(`在线文本编辑器${file ? `：${root}/${file.path}` : ""}`, `Editor${file ? `: ${root}/${file.path}` : ""}`)} width={1180} onClose={() => { if (!discard) closeFiles(open.map((f) => f.path)); }}
          footer={
            <>
              <span className="mr-auto text-dark-300">{file && (file.text === file.saved ? t("已保存", "Saved") : t("有未保存的修改", "Unsaved changes"))}　Ctrl+S {t("保存", "saves")}</span>
              <BtBtn onClick={() => setShowEditor(false)} title={t("文件留在编辑器里，点工具栏的「编辑器」回来", "Keeps the files open; use Editor in the toolbar to come back")}>{t("最小化", "Minimize")}</BtBtn>
              <BtBtn kind="primary" disabled={!file || file.text === file.saved || busy === "save"} onClick={() => { if (file) void saveFile(file.path); }}>{busy === "save" ? t("保存中…", "Saving…") : t("保存", "Save")}</BtBtn>
            </>
          }>
          {notices}
          <div className="bt-editor-tabs" role="tablist">
            {open.map((f) => (
              <span key={f.path} className={`bt-editor-tab${f === file ? " active" : ""}`}>
                <button type="button" role="tab" aria-selected={f === file} title={f.path} onClick={() => setCurrent(f.path)}>{base(f.path)}{f.text !== f.saved && <span title={t("未保存", "Unsaved")}> ●</span>}</button>
                <button type="button" aria-label={t(`关闭 ${base(f.path)}`, `Close ${base(f.path)}`)} onClick={() => closeFiles([f.path])}>×</button>
              </span>
            ))}
          </div>
          {file && <CodeArea key={file.path} value={file.text} onChange={(v) => setOpen((old) => old.map((x) => (x.path === file.path ? { ...x, text: v } : x)))} onSave={() => { void saveFile(file.path); }} />}
        </BtDialog>
      )}

      {discard && (
        <BtConfirm title={t("放弃修改", "Discard changes")} danger okText={t("不保存，关闭", "Discard")} onCancel={() => setDiscard(null)} onOk={() => drop(discard)}>
          <p>{t("下面的文件改过还没保存，关闭后修改会丢失：", "These files have unsaved changes that will be lost:")}</p>
          <ul className="mt-2 font-mono">{dirty.filter((f) => discard.includes(f.path)).map((f) => <li key={f.path}>{f.path}</li>)}</ul>
        </BtConfirm>
      )}
      {overwrite && (
        <BtConfirm title={t("覆盖同名文件", "Overwrite files")} danger okText={t("覆盖并上传", "Overwrite")} onCancel={() => setOverwrite(null)} onOk={() => { void upload(overwrite.files); }}>
          <p>{t("当前目录里已经有这些文件，继续上传会覆盖它们，原内容不能恢复：", "These files already exist here and will be overwritten for good:")}</p>
          <ul className="mt-2 font-mono" style={{ maxHeight: 180, overflow: "auto" }}>{overwrite.clash.map((n) => <li key={n}>{n}</li>)}</ul>
        </BtConfirm>
      )}
      {removing && (
        <BtConfirm title={t("删除文件", "Delete")} danger busy={busy === "delete"} okText={t("删除", "Delete")} onCancel={() => setRemoving(null)}
          onOk={async () => {
            await each("delete", removing, (e) => e.name, async (e) => { await api.delete(`/sites/${siteId}/files?path=${encodeURIComponent(join(dir, e.name))}`); follow(join(dir, e.name), null); }, (n) => t(`已删除 ${n} 项`, `Deleted ${n} item(s)`));
            setRemoving(null);
          }}>
          <p>{t(`确定删除下面 ${removing.length} 项吗？目录会连同里面的所有内容一起删除。没有回收站，不能恢复。`, `Delete ${removing.length} item(s)? Folders go with everything in them. This cannot be undone.`)}</p>
          <ul className="mt-2 font-mono text-dark-200" style={{ maxHeight: 180, overflow: "auto" }}>{removing.map((e) => <li key={e.name}>{root}/{join(dir, e.name)}{e.is_dir ? "/" : ""}</li>)}</ul>
        </BtConfirm>
      )}
    </BtPage>
  );
}
