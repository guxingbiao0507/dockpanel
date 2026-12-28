import { useEffect, useState } from "react";
import { api } from "../../api";
import { longJob } from "../requests";
import ConfirmDialog from "../../components/ConfirmDialog";
import { useServer } from "../../context/ServerContext";
import { Badge, Btn, Card, Field, Notice, Page, Toggle, errText, inputCls, monoCls, useLoad } from "../ui";

interface Dest {
  id: string; name: string; kind: string; enabled: boolean; every_minutes: number; keep_days: number; path: string;
  host: string; port: number; user: string; password: string; tls: boolean; insecure: boolean; url: string;
  region: string; bucket: string; access_key: string; secret_key: string; internal: boolean; endpoint: string; require_mount: boolean;
  has_password?: boolean; has_secret_key?: boolean;
  state?: { last_run: number; last_ok: number; last_error: string; last_summary: string; files: number; bytes: number; running: string | null };
}
interface Sent { path: string; size: number; uploaded_at: number; expired: boolean; local: boolean }

const KIND: Record<string, string> = { ftp: "FTP / FTPS", oss: "阿里云 OSS", webdav: "NAS（WebDAV）", dir: "NAS（挂载目录）" };
const blank = (kind: string): Dest => ({
  id: "", name: "", kind, enabled: true, every_minutes: 60, keep_days: 30, path: "", host: "", port: 21, user: "", password: "", tls: false, insecure: false, url: "",
  region: "", bucket: "", access_key: "", secret_key: "", internal: false, endpoint: "", require_mount: true,
});
const size = (n: number) => (n > 1 << 30 ? (n / (1 << 30)).toFixed(2) + " GB" : n > 1 << 20 ? (n / (1 << 20)).toFixed(1) + " MB" : (n / 1024).toFixed(0) + " KB");
const when = (t: number) => (t ? new Date(t * 1000).toLocaleString() : "—");

export default function PlusOffsite() {
  const { activeServerId } = useServer();
  const list = useLoad(() => api.get<{ destinations: Dest[]; source: string; nas_root: string }>("/plus/offsite"), [activeServerId]);
  const [edit, setEdit] = useState<Dest | null>(null);
  const [error, setError] = useState("");
  const [msg, setMsg] = useState("");
  const [busy, setBusy] = useState("");
  const [removing, setRemoving] = useState<Dest | null>(null);
  const [files, setFiles] = useState<{ dest: Dest; rows: Sent[]; total: number } | null>(null);
  const nas = list.data?.nas_root ?? "/var/lib/dockpanel/nas";

  // While a sync is running, keep the status fresh.
  const running = list.data?.destinations.some((d) => d.state?.running);
  useEffect(() => {
    if (!running) return;
    const t = setInterval(() => { void list.reload(); }, 3000);
    return () => clearInterval(t);
  }, [running]); // eslint-disable-line react-hooks/exhaustive-deps

  const act = async (key: string, fn: () => Promise<unknown>, done: string) => {
    setBusy(key); setError(""); setMsg("");
    try { await fn(); setMsg(done); await list.reload(); return true; } catch (e) { setError(errText(e)); return false; } finally { setBusy(""); }
  };
  const save = async () => {
    if (!edit) return;
    let moved = false;
    if (await act("save", async () => { moved = (await api.put<{ moved?: boolean }>(`/plus/offsite/${edit.id || "new"}`, edit)).moved === true; }, "已保存。建议点一次「测试」确认能写入。")) {
      setEdit(null);
      if (moved) setMsg("已保存。存放位置变了：本机现有的备份会重新上传到新位置；旧位置里的文件留着，今后不再自动清理。建议点一次「测试」确认能写入。");
    }
  };
  const showFiles = async (d: Dest) => {
    setError("");
    try { const r = await api.get<{ files: Sent[]; total: number }>(`/plus/offsite/${d.id}/files`); setFiles({ dest: d, rows: r.files, total: r.total }); } catch (e) { setError(errText(e)); }
  };
  const set = (patch: Partial<Dest>) => edit && setEdit({ ...edit, ...patch });

  return (
    <Page title="异地备份" subtitle={`把本机备份目录（${list.data?.source ?? "/var/backups/dockpanel"}）里的网站、数据库备份自动再存一份到 FTP、阿里云 OSS 或 NAS。面板每次备份完成后，下一轮同步会自动带走新文件。`}
      actions={<div className="flex flex-wrap gap-2">{Object.keys(KIND).map((k) => <Btn key={k} kind="ghost" onClick={() => { setEdit(blank(k)); setMsg(""); }}>+ {KIND[k]}</Btn>)}</div>}>
      {(error || list.error) && <Notice kind="error">{error || list.error}</Notice>}
      {msg && <Notice kind="ok">{msg}</Notice>}

      {edit && (
        <Card dialog={() => setEdit(null)} title={`${edit.id ? "修改" : "添加"}：${KIND[edit.kind]}`} actions={<><Btn kind="ghost" onClick={() => setEdit(null)}>取消</Btn><Btn onClick={save} disabled={busy === "save"}>{busy === "save" ? "保存中…" : "保存"}</Btn></>}>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            <Field label="名称"><input className={inputCls} value={edit.name} onChange={(e) => set({ name: e.target.value })} placeholder="例如：公司 NAS" /></Field>
            {edit.kind === "ftp" && <>
              <Field label="主机"><input className={monoCls} value={edit.host} onChange={(e) => set({ host: e.target.value })} placeholder="ftp.example.com" /></Field>
              <Field label="端口"><input className={monoCls} type="number" value={edit.port} onChange={(e) => set({ port: Number(e.target.value) })} /></Field>
              <Field label="用户名"><input className={monoCls} value={edit.user} autoComplete="off" onChange={(e) => set({ user: e.target.value })} /></Field>
              <Field label="密码" hint={edit.has_password ? "已保存；留空表示不修改" : undefined}><input className={monoCls} type="password" autoComplete="new-password" value={edit.password} onChange={(e) => set({ password: e.target.value })} /></Field>
              <Field label="远端目录" hint="相对登录后的目录，可留空；不存在会自动创建"><input className={monoCls} value={edit.path} onChange={(e) => set({ path: e.target.value })} placeholder="backups/node1" /></Field>
            </>}
            {edit.kind === "webdav" && <>
              <Field label="WebDAV 地址" hint="群晖默认 5006（HTTPS）/ 5005（HTTP），地址里带上共享文件夹"><input className={monoCls} value={edit.url} onChange={(e) => set({ url: e.target.value })} placeholder="https://nas.example.com:5006/backup" /></Field>
              <Field label="用户名"><input className={monoCls} value={edit.user} autoComplete="off" onChange={(e) => set({ user: e.target.value })} /></Field>
              <Field label="密码" hint={edit.has_password ? "已保存；留空表示不修改" : undefined}><input className={monoCls} type="password" autoComplete="new-password" value={edit.password} onChange={(e) => set({ password: e.target.value })} /></Field>
              <Field label="子目录" hint="可留空；不存在会自动创建"><input className={monoCls} value={edit.path} onChange={(e) => set({ path: e.target.value })} placeholder="node1" /></Field>
            </>}
            {edit.kind === "oss" && <>
              <Field label="地域" hint="例如 cn-hangzhou、cn-shanghai"><input className={monoCls} value={edit.region} onChange={(e) => set({ region: e.target.value })} placeholder="cn-hangzhou" /></Field>
              <Field label="Bucket"><input className={monoCls} value={edit.bucket} onChange={(e) => set({ bucket: e.target.value })} /></Field>
              <Field label="AccessKey ID"><input className={monoCls} value={edit.access_key} autoComplete="off" onChange={(e) => set({ access_key: e.target.value })} /></Field>
              <Field label="AccessKey Secret" hint={edit.has_secret_key ? "已保存；留空表示不修改" : "建议用只对这个 Bucket 有读写权限的 RAM 子账号"}><input className={monoCls} type="password" autoComplete="new-password" value={edit.secret_key} onChange={(e) => set({ secret_key: e.target.value })} /></Field>
              <Field label="存放前缀" hint="可留空；多台节点共用一个 Bucket 时用它区分"><input className={monoCls} value={edit.path} onChange={(e) => set({ path: e.target.value })} placeholder="node1" /></Field>
              <Field label="自定义 Endpoint（非阿里云时填）" hint="其他按“桶名作子域名”访问的 S3 兼容存储，例如腾讯云 COS：cos.ap-shanghai.myqcloud.com，地域填 ap-shanghai"><input className={monoCls} value={edit.endpoint} onChange={(e) => set({ endpoint: e.target.value })} /></Field>
            </>}
            {edit.kind === "dir" && (
              <Field label="挂载目录名" hint={`NAS 需要先挂载到 ${nas}/<目录名>，这里只填目录名`}><input className={monoCls} value={edit.path} onChange={(e) => set({ path: e.target.value })} placeholder="synology" /></Field>
            )}
            <Field label="多久检查一次新备份（分钟）"><input className={monoCls} type="number" min={10} value={edit.every_minutes} onChange={(e) => set({ every_minutes: Number(e.target.value) })} /></Field>
            <Field label="远端保留天数" hint="上传满这么多天后从远端删除，每个网站、数据库最新的一份始终保留；0 表示全部保留"><input className={monoCls} type="number" min={0} value={edit.keep_days} onChange={(e) => set({ keep_days: Number(e.target.value) })} /></Field>
          </div>
          <div className="flex flex-wrap gap-x-6 gap-y-2">
            <Toggle checked={edit.enabled} onChange={(v) => set({ enabled: v })} label="启用自动同步" />
            {edit.kind === "ftp" && <Toggle checked={edit.tls} onChange={(v) => set({ tls: v })} label="使用 FTPS（显式 TLS）" />}
            {(edit.kind === "ftp" || edit.kind === "webdav") && <Toggle checked={edit.insecure} onChange={(v) => set({ insecure: v })} label="接受自签名证书" />}
            {edit.kind === "oss" && !edit.endpoint && <Toggle checked={edit.internal} onChange={(v) => set({ internal: v })} label="走阿里云内网（节点是同地域 ECS 时免流量费）" />}
            {edit.kind === "dir" && <Toggle checked={edit.require_mount} onChange={(v) => set({ require_mount: v })} label="NAS 没挂载时拒绝写入（防止写满本机磁盘）" />}
          </div>
          {edit.kind === "ftp" && !edit.tls && <Notice kind="info">普通 FTP 的密码和备份内容在网络上是明文传输的。服务器支持的话请打开 FTPS，或者改用面板自带的 SFTP 目的地。</Notice>}
          {edit.kind === "dir" && (
            <div className="space-y-2">
              <p className="text-xs text-dark-300">在节点上用 root 挂载一次（写进 /etc/fstab 可开机自动挂载）。NFS 示例：</p>
              <pre className="bg-dark-900 border border-dark-600 rounded-lg p-3 text-xs text-dark-100 font-mono overflow-auto" data-no-i18n>{`mkdir -p ${nas}/${edit.path || "synology"}
mount -t nfs 192.168.1.10:/volume1/backup ${nas}/${edit.path || "synology"}`}</pre>
              <p className="text-xs text-dark-300">SMB 共享把第二行换成 <span className="font-mono" data-no-i18n>mount -t cifs //192.168.1.10/backup … -o credentials=/root/.nas-cred</span>（需要先安装 cifs-utils）。</p>
            </div>
          )}
        </Card>
      )}

      <Card>
        <table className="w-full min-w-[36rem] text-sm [&_th]:pr-4 [&_td]:pr-4 [&_th:last-child]:pr-0 [&_td:last-child]:pr-0">
          <thead><tr className="text-left text-dark-300 border-b border-dark-600"><th className="py-2">目的地</th><th>位置</th><th>已上传</th><th>最近一次</th><th className="text-right">操作</th></tr></thead>
          <tbody>
            {list.data?.destinations.map((d) => (
              <tr key={d.id} className="border-b border-dark-700 align-top">
                <td className="py-3"><div className="text-dark-50">{d.name}</div><div className="text-xs text-dark-400">{KIND[d.kind]} · 每 {d.every_minutes} 分钟 · {d.keep_days ? `保留 ${d.keep_days} 天` : "永久保留"}</div>
                  {!d.enabled && <Badge tone="mute">未启用</Badge>}</td>
                <td className="py-3 font-mono text-xs text-dark-200" data-no-i18n>{d.kind === "ftp" ? `${d.host}:${d.port}/${d.path}` : d.kind === "webdav" ? `${d.url}/${d.path}` : d.kind === "oss" ? `${d.bucket}（${d.endpoint || d.region}）/${d.path}` : `${nas}/${d.path}`}</td>
                <td className="py-3 text-dark-200" data-no-i18n>{d.state?.files ?? 0} 个 · {size(d.state?.bytes ?? 0)}</td>
                <td className="py-3 text-xs">
                  {d.state?.running ? <Badge tone="warn">{d.state.running}</Badge> : <>
                    <div className="text-dark-200" data-no-i18n>{when(d.state?.last_run ?? 0)}</div>
                    {d.state?.last_summary && <div className="text-dark-400">{d.state.last_summary}</div>}
                    {d.state?.last_error && <div className="text-danger-400">出错：{d.state.last_error}</div>}
                  </>}
                </td>
                <td className="py-3 text-right space-x-2 whitespace-nowrap">
                  <Btn kind="ghost" disabled={!!busy} onClick={() => act("test:" + d.id, () => longJob(api.post(`/plus/offsite/${d.id}/test`)), `「${d.name}」写入、读取、删除都正常`)}>{busy === "test:" + d.id ? "测试中…" : "测试"}</Btn>
                  <Btn kind="ghost" disabled={!!busy || !!d.state?.running} onClick={() => act("run:" + d.id, () => api.post(`/plus/offsite/${d.id}/run`), "已开始同步")}>立即同步</Btn>
                  <Btn kind="ghost" onClick={() => showFiles(d)}>文件</Btn>
                  <Btn kind="ghost" onClick={() => { setEdit({ ...blank(d.kind), ...d, password: "", secret_key: "" }); setMsg(""); }}>修改</Btn>
                  <Btn kind="danger" onClick={() => setRemoving(d)}>删除</Btn>
                </td>
              </tr>
            ))}
            {list.data?.destinations.length === 0 && <tr><td colSpan={5} className="py-8 text-center text-dark-300">还没有异地备份目的地。用上面的按钮添加一个。</td></tr>}
          </tbody>
        </table>
      </Card>

      {files && (
        <Card dialog={() => setFiles(null)} title={`「${files.dest.name}」上已有的备份`} hint={`共 ${files.total} 条记录，显示最近 ${files.rows.length} 条。本机文件丢失时，可以从远端取回到原位置。`} actions={<Btn kind="ghost" onClick={() => setFiles(null)}>关闭</Btn>}>
          <table className="w-full text-xs"><tbody>
            {files.rows.map((f) => (
              <tr key={f.path} className="border-b border-dark-700">
                <td className="py-1.5 font-mono text-dark-100" data-no-i18n>{f.path}</td><td className="text-dark-300" data-no-i18n>{size(f.size)}</td><td className="text-dark-300" data-no-i18n>{when(f.uploaded_at)}</td>
                <td>{f.expired ? <Badge tone="mute">已过期清理</Badge> : f.local ? <Badge tone="ok">本机也有</Badge> : <Badge tone="warn">仅远端</Badge>}</td>
                <td className="text-right">{!f.expired && !f.local && <Btn kind="ghost" disabled={!!busy} onClick={async () => { if (await act("fetch:" + f.path, () => longJob(api.post(`/plus/offsite/${files.dest.id}/fetch`, { path: f.path })), `已取回 ${f.path}`)) void showFiles(files.dest); }}>{busy === "fetch:" + f.path ? "取回中…" : "取回"}</Btn>}</td>
              </tr>
            ))}
            {files.rows.length === 0 && <tr><td className="py-6 text-center text-dark-300">还没有上传过文件</td></tr>}
          </tbody></table>
        </Card>
      )}

      {removing && <ConfirmDialog label={`删除目的地「${removing.name}」？之后不再向它同步；已经上传到远端的备份不会被删除。`} confirmLabel="删除" onCancel={() => setRemoving(null)}
        onConfirm={() => { const d = removing; setRemoving(null); void act("del", () => api.delete(`/plus/offsite/${d.id}`), "已删除目的地。"); }} />}
    </Page>
  );
}
