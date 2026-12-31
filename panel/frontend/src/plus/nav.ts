import type { NavGroup } from "../data/navItems";

/** The fork's own sidebar group. Labels are Chinese on purpose: the group only
 *  exists in this fork, whose operators read Chinese. */
export const plusNavGroup: NavGroup = {
  key: "plus",
  label: "Plus 增强",
  items: [
    { to: "/plus/sites", label: "站点增强", iconName: "sites", adminOnly: true },
    { to: "/plus/waf", label: "Nginx 防火墙", iconName: "security", adminOnly: true },
    { to: "/plus/report", label: "网站监控报表", iconName: "monitoring", adminOnly: true },
    { to: "/plus/risk", label: "安全扫描", iconName: "security", adminOnly: true },
    { to: "/plus/term-audit", label: "终端审计", iconName: "terminal", adminOnly: true },
    { to: "/plus/php", label: "旧版 PHP", iconName: "apps", adminOnly: true },
    { to: "/plus/cron", label: "计划任务", iconName: "crons", adminOnly: true },
    { to: "/plus/guard", label: "进程守护", iconName: "monitoring", adminOnly: true },
    { to: "/plus/workers", label: "Workers 脚本", iconName: "terminal", adminOnly: true },
    { to: "/plus/pages", label: "Pages 静态发布", iconName: "gitDeploys", adminOnly: true },
    { to: "/plus/edge", label: "负载均衡与 CDN", iconName: "servers", adminOnly: true },
    { to: "/plus/offsite", label: "异地备份", iconName: "backups", adminOnly: true },
    { to: "/plus/sso", label: "单点登录", iconName: "users", adminOnly: true },
    { to: "/plus/push", label: "推送服务", iconName: "extensions", adminOnly: true },
    { to: "/plus/batch", label: "批量执行", iconName: "terminal", adminOnly: true },
    { to: "/plus/release", label: "应用发布", iconName: "deploy", adminOnly: true },
    { to: "/plus/bt-import", label: "从宝塔导入", iconName: "migration", adminOnly: true },
    { to: "/plus/plugins", label: "插件对照", iconName: "extensions", adminOnly: true },
    { to: "/plus/manual", label: "使用手册", iconName: "extensions" },
  ],
};
