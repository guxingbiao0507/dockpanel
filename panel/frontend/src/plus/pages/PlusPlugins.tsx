import { useState } from "react";
import { Link } from "react-router-dom";
import { Badge, Card, Page, inputCls } from "../ui";

/** Where each BaoTa plugin's job is done here. `app` entries open the
 *  one-click Docker Apps page, where the named template is installed. */
type Kind = "builtin" | "plus" | "app" | "todo";
interface Plugin { bt: string; what: string; kind: Kind; to?: string; note: string }

const PLUGINS: Plugin[] = [
  { bt: "Nginx 防火墙（btwaf）", what: "站点 WAF、CC 防护、IP 黑白名单", kind: "plus", to: "/plus/waf", note: "Nginx 防火墙：全局规则、各站点开关、拦截记录；单个站点的细则在「站点增强」" },
  { bt: "伪静态 / 反向代理", what: "规则预设、跨主机代理", kind: "plus", to: "/plus/sites", note: "站点增强" },
  { bt: "PHP 多版本（5.6 – 8.0）", what: "老项目需要的旧版 PHP", kind: "plus", to: "/plus/php", note: "旧版 PHP；8.1 及以上用原版自带的" },
  { bt: "计划任务", what: "Shell 脚本、访问 URL、执行日志", kind: "plus", to: "/plus/cron", note: "计划任务" },
  { bt: "负载均衡", what: "多后端分发与健康检查", kind: "plus", to: "/plus/edge", note: "负载均衡与 CDN" },
  { bt: "网站加速 / 堡塔 CDN", what: "节点缓存、清缓存", kind: "plus", to: "/plus/edge", note: "负载均衡与 CDN" },
  { bt: "网站监控报表", what: "访问量、来源、蜘蛛、状态码、慢请求", kind: "plus", to: "/plus/report", note: "网站监控报表；CDN 站点另有命中率统计" },
  { bt: "系统监控", what: "CPU / 内存 / 磁盘 / 告警", kind: "builtin", to: "/monitoring", note: "监控" },
  { bt: "宝塔 WebShell / SSH 终端", what: "网页终端", kind: "builtin", to: "/terminal", note: "终端" },
  { bt: "文件管理", what: "在线编辑、上传（单个文件不超过 1.5 MB，暂不支持解压）", kind: "builtin", to: "/sites", note: "站点 → 文件" },
  { bt: "SSL 证书 / Let's Encrypt", what: "自动签发与续期", kind: "builtin", to: "/sites", note: "站点 → SSL" },
  { bt: "系统防火墙", what: "端口放行、Fail2ban", kind: "builtin", to: "/security", note: "安全" },
  { bt: "Docker 管理器", what: "容器、镜像、Compose", kind: "builtin", to: "/apps", note: "Docker 应用" },
  { bt: "MySQL / PostgreSQL 管理", what: "建库、用户、备份", kind: "builtin", to: "/databases", note: "数据库" },
  { bt: "phpMyAdmin", what: "数据库网页管理", kind: "app", to: "/apps", note: "安装 Adminer 模板（同时支持 MySQL 与 PostgreSQL）" },
  { bt: "Redis", what: "缓存服务", kind: "app", to: "/apps", note: "安装 Redis / Valkey 模板" },
  { bt: "MongoDB", what: "文档数据库", kind: "app", to: "/apps", note: "安装 Mongo 模板" },
  { bt: "邮局管理器", what: "域名邮箱", kind: "builtin", to: "/mail", note: "邮件" },
  { bt: "DNS 管理 / 云解析", what: "解析记录", kind: "builtin", to: "/dns", note: "DNS（Cloudflare、PowerDNS）" },
  { bt: "异地备份 / 对象存储", what: "备份到 S3 兼容存储、SFTP", kind: "builtin", to: "/backup-orchestrator", note: "备份管理自带 S3 和 SFTP 目的地" },
  { bt: "阿里云 OSS / 腾讯云 COS / FTP 存储空间", what: "备份自动上传到 OSS、COS、FTP、NAS", kind: "plus", to: "/plus/offsite", note: "异地备份：FTP/FTPS、阿里云 OSS、WebDAV、NAS 挂载目录" },
  { bt: "WordPress 工具", what: "一键部署、更新、漏洞扫描", kind: "builtin", to: "/wordpress-toolkit", note: "WP 工具箱" },
  { bt: "Git 部署 / WebHook", what: "推送后自动部署", kind: "builtin", to: "/git-deploys", note: "Git 部署；静态站点用 Pages" },
  { bt: "Node / PM2 管理器", what: "Node 项目运行与守护", kind: "plus", to: "/plus/guard", note: "进程守护（直接在主机上跑）；或用 Git 部署以容器方式运行" },
  { bt: "Java 项目管理器", what: "Jar / Tomcat 运行与守护", kind: "plus", to: "/plus/guard", note: "进程守护：填 java -jar 命令即可常驻；需要自行安装 JDK" },
  { bt: "进程守护（Supervisor）", what: "任意进程常驻", kind: "plus", to: "/plus/guard", note: "进程守护" },
  { bt: "内网穿透（frp）", what: "把内网服务暴露出去", kind: "app", to: "/apps", note: "可用 Cloudflared / Tailscale / WireGuard 模板；没有 frp 模板" },
  { bt: "文件同步（rsync）", what: "服务器间目录同步", kind: "app", to: "/apps", note: "安装 Syncthing 模板；没有 rsync 向导" },
  { bt: "对象存储挂载（ossfs / cosfs）", what: "把桶挂载成目录", kind: "todo", note: "尚未提供" },
  { bt: "日志清理", what: "定期清理站点与系统日志", kind: "plus", to: "/plus/cron", note: "用计划任务跑清理脚本；没有专门向导" },
  { bt: "消息通道（钉钉 / 飞书 / 企业微信）", what: "告警推送", kind: "plus", to: "/notifications", note: "把群机器人地址填到通知的 Webhook URL 一栏即可" },
  { bt: "FTP 服务（Pure-FTPd）", what: "FTP 账号", kind: "builtin", to: "/sites", note: "以 SFTP 账号代替（更安全）；不提供明文 FTP" },
  { bt: "防篡改 / 防入侵", what: "文件防改、入侵检测", kind: "app", to: "/apps", note: "安装 CrowdSec / Wazuh 模板" },
  { bt: "一键迁移", what: "把站点、数据库搬到新机器", kind: "plus", to: "/plus/bt-import", note: "从宝塔导入：读取导出的迁移包，一键重建" },
  { bt: "Uptime 监控", what: "网站可用性探测", kind: "app", to: "/apps", note: "安装 Uptime Kuma 模板" },
];

const LABEL: Record<Kind, [string, "ok" | "warn" | "mute" | "bad"]> = {
  builtin: ["原版已有", "ok"], plus: ["Plus 提供", "ok"], app: ["一键应用", "warn"], todo: ["尚未提供", "bad"],
};

export default function PlusPlugins() {
  const [q, setQ] = useState("");
  const [kind, setKind] = useState<Kind | "">("");
  const rows = PLUGINS.filter((p) => (!kind || p.kind === kind) && (!q || (p.bt + p.what + p.note).toLowerCase().includes(q.toLowerCase())));
  return (
    <Page title="插件对照" subtitle="宝塔里常用的插件，在这里分别由哪个功能承担。标为「尚未提供」的是还没有补上的。">
      <Card>
        <div className="flex flex-wrap gap-3 items-center">
          <input className={inputCls + " max-w-xs"} placeholder="搜索插件" value={q} onChange={(e) => setQ(e.target.value)} />
          {(["", "plus", "builtin", "app", "todo"] as const).map((k) => (
            <button key={k} onClick={() => setKind(k)} className={`px-3 py-1.5 rounded-lg text-sm border ${kind === k ? "border-rust-500 text-rust-400" : "border-dark-600 text-dark-200 hover:text-dark-50"}`}>
              {k ? LABEL[k][0] : "全部"}（{PLUGINS.filter((p) => !k || p.kind === k).length}）
            </button>
          ))}
        </div>
        <table className="w-full min-w-[36rem] text-sm [&_th]:pr-4 [&_td]:pr-4 [&_th:last-child]:pr-0 [&_td:last-child]:pr-0">
          <thead><tr className="text-left text-dark-300 border-b border-dark-600"><th className="py-2">宝塔插件</th><th>用途</th><th>状态</th><th>在这里怎么用</th></tr></thead>
          <tbody>{rows.map((p) => (
            <tr key={p.bt} className="border-b border-dark-700">
              <td className="py-2.5 text-dark-50">{p.bt}</td><td className="text-dark-200">{p.what}</td>
              <td><Badge tone={LABEL[p.kind][1]}>{LABEL[p.kind][0]}</Badge></td>
              <td className="text-dark-200">{p.to ? <Link className="text-rust-400 hover:underline" to={p.to}>{p.note}</Link> : p.note}</td>
            </tr>))}</tbody>
        </table>
      </Card>
    </Page>
  );
}
