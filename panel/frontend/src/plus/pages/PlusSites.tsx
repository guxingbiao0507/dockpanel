import { Link } from "react-router-dom";
import { api } from "../../api";
import { listAll } from "../requests";
import { useServer } from "../../context/ServerContext";
import { Badge, Card, Notice, Page, useLoad } from "../ui";

interface Site { id: string; domain: string; runtime: string; enabled: boolean }
interface Summary { domain: string; php_version: string; pathinfo: boolean; rewrite: boolean; rewrite_preset: string; proxies: number; waf: boolean }

export default function PlusSites() {
  const { activeServerId } = useServer();
  const sites = useLoad(() => listAll<Site>("/sites"), [activeServerId]);
  const plus = useLoad(() => api.get<{ sites: Summary[] }>("/plus/vhosts"), [activeServerId]);
  const by = new Map((plus.data?.sites ?? []).map((s) => [s.domain, s]));
  return (
    <Page title="站点增强" subtitle="伪静态、PATH_INFO、跨主机反向代理、旧版 PHP、站点防火墙。设置保存前会先经过 nginx 检查，不通过则自动恢复。">
      {sites.error && <Notice kind="error">{sites.error}</Notice>}
      {plus.error && <Notice kind="error">{plus.error}</Notice>}
      <Card>
        {sites.loading ? <p className="text-dark-300 text-sm">加载中…</p> : (
          <table className="w-full min-w-[36rem] text-sm [&_th]:pr-4 [&_td]:pr-4 [&_th:last-child]:pr-0 [&_td:last-child]:pr-0">
            <thead><tr className="text-left text-dark-300 border-b border-dark-600">
              <th className="py-2">域名</th><th>类型</th><th>已启用的增强</th><th className="text-right">操作</th>
            </tr></thead>
            <tbody>
              {(sites.data ?? []).map((s) => {
                const p = by.get(s.domain);
                return (
                  <tr key={s.id} className="border-b border-dark-700">
                    <td className="py-2 text-dark-50 font-mono" data-no-i18n>{s.domain}</td>
                    <td className="text-dark-200" data-no-i18n>{s.runtime}</td>
                    <td className="space-x-1">
                      {!p && <span className="text-dark-400">无</span>}
                      {p?.rewrite && <Badge tone="ok">伪静态{p.rewrite_preset ? ` · ${p.rewrite_preset}` : ""}</Badge>}
                      {p?.pathinfo && <Badge tone="ok">PATH_INFO</Badge>}
                      {p?.php_version && <Badge tone="warn">PHP {p.php_version}</Badge>}
                      {!!p?.proxies && <Badge tone="ok">反向代理 × {p.proxies}</Badge>}
                      {p?.waf && <Badge tone="ok">防火墙</Badge>}
                    </td>
                    <td className="text-right"><Link className="text-rust-400 hover:underline" to={`/plus/sites/${s.id}`}>设置</Link></td>
                  </tr>
                );
              })}
              {sites.data?.length === 0 && <tr><td colSpan={4} className="py-6 text-center text-dark-300">这台服务器上还没有站点</td></tr>}
            </tbody>
          </table>
        )}
      </Card>
    </Page>
  );
}
