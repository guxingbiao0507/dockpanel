// 宝塔风格下的菜单：平铺的主菜单、本分支的特色功能，其余页面收进「更多」。
// 这里只决定顺序和叫法；某一项能不能给当前账号看，仍由原版的导航表和角色规则决定。

export interface BtEntry {
  to: string;
  zh: string;
  en: string;
}

export const btMain: BtEntry[] = [
  { to: "/", zh: "首页", en: "Home" },
  { to: "/sites", zh: "网站", en: "Websites" },
  { to: "/databases", zh: "数据库", en: "Databases" },
  { to: "/apps", zh: "Docker 应用", en: "Docker Apps" },
  { to: "/monitoring", zh: "监控", en: "Monitoring" },
  { to: "/security", zh: "安全", en: "Security" },
  { to: "/plus/files", zh: "文件", en: "Files" },
  { to: "/logs", zh: "日志", en: "Logs" },
  { to: "/terminal", zh: "终端", en: "Terminal" },
  { to: "/servers", zh: "节点管理", en: "Nodes" },
  { to: "/plus/cron", zh: "计划任务", en: "Cron" },
  { to: "/backup-orchestrator", zh: "备份", en: "Backups" },
  { to: "/settings", zh: "面板设置", en: "Settings" },
  { to: "/telemetry", zh: "面板更新", en: "Updates" },
];

export const btFeatured: BtEntry[] = [
  { to: "/plus/sites", zh: "站点增强", en: "Site Tools" },
  { to: "/plus/waf", zh: "Nginx 防火墙", en: "Nginx Firewall" },
  { to: "/plus/report", zh: "网站监控报表", en: "Traffic Reports" },
  { to: "/plus/risk", zh: "安全扫描", en: "Security Scan" },
  { to: "/plus/term-audit", zh: "终端审计", en: "Terminal Audit" },
  { to: "/plus/php", zh: "旧版 PHP", en: "Legacy PHP" },
  { to: "/plus/guard", zh: "进程守护", en: "Process Guard" },
  { to: "/plus/workers", zh: "Workers 脚本", en: "Workers" },
  { to: "/plus/pages", zh: "Pages 静态发布", en: "Pages" },
  { to: "/plus/edge", zh: "负载均衡与 CDN", en: "Load Balancing & CDN" },
  { to: "/plus/offsite", zh: "异地备份", en: "Off-site Backup" },
  { to: "/plus/sso", zh: "单点登录", en: "Single Sign-On" },
  { to: "/plus/push", zh: "推送服务", en: "Push Service" },
  { to: "/plus/batch", zh: "批量执行", en: "Batch Run" },
  { to: "/plus/release", zh: "应用发布", en: "Releases" },
  { to: "/plus/bt-import", zh: "从宝塔导入", en: "Import from BaoTa" },
  { to: "/plus/plugins", zh: "插件对照", en: "Plugin Map" },
  { to: "/plus/manual", zh: "使用手册", en: "User Manual" },
];
