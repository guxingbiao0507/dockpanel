import { useEffect, useState } from "react";
import { api } from "../../api";
import ConfirmDialog from "../../components/ConfirmDialog";
import { useServer } from "../../context/ServerContext";
import { Badge, Btn, Card, Notice, Page, errText, monoCls, useLoad } from "../ui";

interface Ver { version: string; image: string; image_present: boolean; container: string; state: string; progress: string | null; sites: string[] }

export default function PlusPhp() {
  const { activeServerId } = useServer();
  const list = useLoad(() => api.get<{ versions: Ver[] }>("/plus/php"), [activeServerId]);
  const [error, setError] = useState("");
  const [msg, setMsg] = useState("");
  const [removing, setRemoving] = useState<string | null>(null);
  const [ini, setIni] = useState<{ ver: string; text: string } | null>(null);
  const [mods, setMods] = useState<{ ver: string; version: string; modules: string[] } | null>(null);

  const pulling = (list.data?.versions ?? []).some((v) => v.progress === "pulling");
  useEffect(() => {
    if (!pulling) return;
    const t = setInterval(() => void list.reload(), 4000);
    return () => clearInterval(t);
  }, [pulling, list]);

  const act = async (fn: () => Promise<unknown>, done: string) => {
    setError(""); setMsg("");
    try { await fn(); setMsg(done); await list.reload(); } catch (e) { setError(errText(e)); }
  };

  return (
    <Page title="旧版 PHP" subtitle="PHP 5.6 – 8.0 以容器方式运行，供老项目使用。在「站点增强 → PHP」里为某个站点选择版本后会自动安装。">
      {(error || list.error) && <Notice kind="error">{error || list.error}</Notice>}
      {msg && <Notice kind="ok">{msg}</Notice>}
      <Card>
        <table className="w-full min-w-[36rem] text-sm [&_th]:pr-4 [&_td]:pr-4 [&_th:last-child]:pr-0 [&_td:last-child]:pr-0">
          <thead><tr className="text-left text-dark-300 border-b border-dark-600"><th className="py-2">版本</th><th>状态</th><th>使用中的站点</th><th>镜像</th><th className="text-right">操作</th></tr></thead>
          <tbody>
            {(list.data?.versions ?? []).map((v) => (
              <tr key={v.version} className="border-b border-dark-700 align-top">
                <td className="py-3 text-dark-50 font-semibold">PHP {v.version}</td>
                <td>
                  {v.progress === "pulling" ? <Badge tone="warn">正在下载镜像…</Badge>
                    : v.state === "running" ? <Badge tone="ok">运行中</Badge>
                    : v.state === "absent" ? <Badge tone="mute">未安装</Badge>
                    : <Badge tone="bad">已停止</Badge>}
                  {v.progress?.startsWith("error") && <div className="text-danger-400 text-xs mt-1 max-w-xs break-words">{v.progress}</div>}
                </td>
                <td className="text-dark-100 font-mono text-xs" data-no-i18n>{v.sites.length ? v.sites.join("\n") : <span className="text-dark-400">—</span>}</td>
                <td className="text-dark-300 font-mono text-xs" data-no-i18n>{v.image}</td>
                <td className="text-right space-x-3 whitespace-nowrap">
                  {v.state === "absent" && v.progress !== "pulling" && <button className="text-rust-400 hover:underline" onClick={() => act(() => api.post(`/plus/php/${v.version}/install`), "已开始安装，镜像下载可能需要几分钟。")}>安装</button>}
                  {v.state !== "absent" && <>
                    <button className="text-rust-400 hover:underline" onClick={() => api.get<{ version: string; modules: string[] }>(`/plus/php/${v.version}/info`).then((r) => setMods({ ver: v.version, ...r })).catch((e) => setError(errText(e)))}>扩展</button>
                    <button className="text-rust-400 hover:underline" onClick={() => api.get<{ ini: string }>(`/plus/php/${v.version}/ini`).then((r) => setIni({ ver: v.version, text: r.ini })).catch((e) => setError(errText(e)))}>php.ini</button>
                    <button className="text-rust-400 hover:underline" onClick={() => act(() => api.post(`/plus/php/${v.version}/restart`), `PHP ${v.version} 已重启。`)}>重启</button>
                    <button className="text-danger-400 hover:underline" onClick={() => setRemoving(v.version)}>卸载</button>
                  </>}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        {list.loading && !list.data && <p className="text-dark-300 text-sm">加载中…</p>}
      </Card>

      {mods && (
        <Card dialog={() => setMods(null)} title={`PHP ${mods.ver} 已加载的扩展（${mods.version}）`} actions={<Btn kind="ghost" onClick={() => setMods(null)}>关闭</Btn>}>
          <div className="flex flex-wrap gap-1" data-no-i18n>{mods.modules.map((m, i) => <span key={i} className="px-2 py-0.5 rounded bg-dark-700 text-dark-100 text-xs font-mono">{m}</span>)}</div>
        </Card>
      )}
      {ini && (
        <Card dialog={() => setIni(null)} title={`PHP ${ini.ver} 的公共 php.ini 设置`} hint="对该版本的所有站点生效。站点自己的内存、上传上限等在「站点增强 → PHP」里设置，优先级更高。写错会被拒绝并恢复原内容。"
          actions={<><Btn kind="ghost" onClick={() => setIni(null)}>取消</Btn><Btn onClick={() => act(() => api.put<{ checked?: boolean }>(`/plus/php/${ini.ver}/ini`, { ini: ini.text }).then((r) => { if (r.checked === false) throw new Error("已保存，但这个版本的镜像不在这台服务器上，没法检查写得对不对。"); }), "已保存。").then(() => setIni(null))}>保存</Btn></>}>
          <textarea className={monoCls} rows={14} spellCheck={false} value={ini.text} onChange={(e) => setIni({ ...ini, text: e.target.value })} />
        </Card>
      )}
      {removing && <ConfirmDialog label={`卸载 PHP ${removing}？容器会被移除，镜像保留。`} confirmLabel="卸载" onCancel={() => setRemoving(null)}
        onConfirm={() => { const v = removing; setRemoving(null); void act(() => api.delete(`/plus/php/${v}`), `PHP ${v} 已卸载。`); }} />}
    </Page>
  );
}
