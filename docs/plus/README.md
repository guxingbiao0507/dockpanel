# DockPanel Plus

在原版 [DockPanel](https://github.com/ovexro/dockpanel) 之上，补齐从宝塔迁移时最缺的功能，并加入多节点负载均衡、CDN 与 Pages 静态发布。
所有增强都在侧边栏的 **「Plus 增强」** 分组里，仅管理员可见；界面右下角可切换 中 / EN。

## 已有功能

| 功能 | 入口 | 说明 |
| --- | --- | --- |
| 伪静态 | 站点增强 → 伪静态 | 可直接粘贴宝塔的伪静态规则；内置 ThinkPHP、WordPress、Discuz、织梦等 18 个预设 |
| PATH_INFO | 同上 | ThinkPHP、CodeIgniter 等框架需要 |
| 跨主机反向代理 | 站点增强 → 反向代理 | 代理到任意主机或外网地址，支持改写 Host、缓存、内容替换、WebSocket |
| 旧版 PHP 5.6 – 8.0 | 站点增强 → PHP、旧版 PHP | 每个版本一个容器，按站点属主身份运行，自带防跨站与危险函数禁用 |
| 站点防火墙 | 站点增强 → 防火墙 | 访问频率限制、IP 黑白名单、UA / URL 规则、上传目录禁止执行 PHP、防盗链，带拦截日志 |
| 服务器级计划任务 | 计划任务 | 以 root 或指定用户运行脚本、定时访问 URL；每次执行有日志、超时保护与结果记录；失败会发告警，恢复后自动解除 |
| 负载均衡 | 负载均衡与 CDN | 一份配置下发到多个节点；轮询 / 最少连接 / IP 固定 / URL 哈希；主动健康检查自动摘除与恢复；节点离线时错过的改动，恢复后自动补上 |
| CDN | 同上 | 各节点缓存源站内容；按后缀或路径设置缓存时间；按 URL / 前缀 / 全量清缓存；命中率统计 |
| Pages 静态发布 | Pages 静态发布 | 上传 zip 或从 Git 构建；保留历史版本、一键回滚；支持 `_redirects`、`_headers`、单页应用 |
| Workers 脚本 | Workers 脚本 | 在自己的服务器上运行 Cloudflare Workers 格式的脚本（KV、D1、R2、Durable Objects、定时触发）；坏代码不会上线，可回滚 |
| 发布到 Cloudflare | Workers / Pages 页面里的「发布到 Cloudflare」 | 同一份代码或静态站点发布到你自己的 Cloudflare 账户；API 令牌只用于当次发布，不保存 |
| 进程守护 | 进程守护 | 让 Java Jar、Node 应用等命令常驻，崩溃自动拉起、开机自启，可限内存与重启次数；环境变量单独存放，只有 root 能读 |
| 飞书 / 钉钉 / 企业微信告警 | 通知 → Webhook URL | 直接粘贴群机器人的地址即可；钉钉机器人的安全设置请选「自定义关键词」 |
| 插件对照 | 插件对照 | 宝塔常用插件在这里分别由哪个功能承担，哪些还没有 |
| 中文界面 | 右下角 中 / EN | 运行时翻译，不改原版页面，原版更新后用提取工具补词条 |
| 宝塔导出与导入 | `scripts/plus/bt-export.py`、从宝塔导入 | 通过宝塔 API 直接拉取，或在宝塔主机上只读导出迁移包；再在「从宝塔导入」里预览、勾选、一键重建站点、数据库和计划任务，自动改写常见程序的数据库配置，导入可以整体撤销，见 [bt-migration.md](bt-migration.md) |
| 异地备份 | 异地备份 | 把本机备份目录自动再存一份到 FTP / FTPS、阿里云 OSS（及腾讯云 COS 等）、NAS（WebDAV 或挂载目录），带保留天数和取回，见 [offsite-backup.md](offsite-backup.md) |

所有会改动 nginx 的操作都遵循同一条规则：**先写入、再用 `nginx -t` 检查，不通过就恢复原状并把报错原样显示**。

## 文档

- [与原版保持同步](UPSTREAM-SYNC.md)：分支约定、钩子清单、同步脚本
- [从宝塔迁移](bt-migration.md)：导出脚本用法与注意事项

## 多节点怎么用

1. 在「服务器」里添加节点，节点上的代理程序需要是 Plus 版本（用本仓库编译出的 `dockpanel-agent` 替换）。
2. 在「负载均衡与 CDN」里新建站点，勾选要部署到的节点，保存即下发。
3. 把域名解析到这些节点的 IP（多条 A 记录，或交给智能 DNS）。

### 缓存什么、不缓存什么

- 带 `Authorization` 的请求不走缓存，也不会被存下来。
- 带登录或会话 Cookie 的请求（`PHPSESSID`、`wordpress_logged_in_…`、`connect.sid` 这类名字）访问页面时同样不走缓存；统计用的 Cookie 不影响。按后缀缓存的图片、样式等对所有人一样，不看 Cookie。
- 识别靠的是 Cookie 的名字。程序用了很特别的名字时，请给登录后的路径单独设「0 分钟」。
- 站点增强里反向代理的缓存用同样的规则。
- 关掉缓存或删除站点后，磁盘上的缓存目录会自动清掉。

### 源站看到的访客地址

源站也在这个面板里时，面板会把 CDN / 负载均衡节点的地址告诉它，源站的日志、防火墙和限速看到的就是真实访客，而不是节点；一两分钟内生效。只认这些节点，别人伪造的 `X-Real-IP` 不起作用。

- 源站不归这个面板管（例如宝塔）时，要自己在源站的 nginx 里加：每个节点一行 `set_real_ip_from 节点地址;`，再加一行 `real_ip_header X-Real-IP;`。
- 源站的 nginx 里已经自己设过真实 IP 时，面板不会改动它。

### 健康检查

按站点域名去访问每个后端，HTTPS 源站的握手里也带域名。后端没写端口时，HTTP 用 80，HTTPS 用 443。

## Pages 的缓存

- 浏览器每次都会问一下文件有没有变，没变只回 304，所以发布新版本马上能看到。
- 文件名里带内容哈希的（如 `app.3f2a91bc.css`）缓存一年。
- `_headers` 里自己写了 `Cache-Control` 的，以你写的为准。
- `_headers`、`_redirects` 里有不支持的写法时照常发布，页面上会说明哪几行没有生效。

## Workers 怎么用

1. 打开「Workers 脚本」，第一次需要点「安装运行时」（构建一个约 700MB 的镜像，几分钟）。
2. 新建 Worker：填名称、绑定域名，写 `export default { fetch, scheduled }` 形式的脚本，保存即部署。
3. 需要存储时，在表单里填绑定名（如 KV 填 `CACHE`），脚本里用 `env.CACHE` 访问，数据保存在本机。
4. 想放到 Cloudflare 上跑：点「发布到 Cloudflare」，填 API 令牌和账户 ID。用到 KV / D1 / R2 时，需要在高级选项里填它们在 Cloudflare 上的资源 ID。

限制：单文件脚本，暂不支持 npm 依赖；没有按 Worker 的 CPU / 内存限额；`request.cf` 里没有地理信息。运行时的完整约定见
`panel/agent/src/plus/assets/workers-runtime/README.md`。

## 界面

默认是 [宝塔风格界面](bt-ui.md)（深色侧栏、中文菜单、绿色主色），顶栏的「原版界面」可以一键切回原版。

## 在自己的电脑上跑起来

macOS、Windows、Linux 上只要有 Docker，一条命令就能起一套带 Plus 的面板，改代码、跑测试都在里面，见 [本地环境](dev-environment.md)：

```bash
bash scripts/plus/dev/dev.sh up          # Windows PowerShell 用 scripts\plus\dev\dev.ps1 up
```

## 测试与 CI

节点测试在 `scripts/plus/tests/`（说明见其中的 README）：对着一台真实节点测站点增强、旧版 PHP、计划任务、负载均衡与 CDN、Pages、进程守护、Workers、异地备份。它们会改动节点，只在标记为测试节点的机器上运行。

`.github/workflows/plus-ci.yml` 在每次推送到 `plus` 时运行：Plus 模块的单元测试和原版钩子检查、前端类型检查与构建、在全新 runner 上跑节点测试、再起一套面板后端跑经面板接口的整链路测试（宝塔导入、撤销导入等）。

## 还没做的

frp / ossfs 向导、超过 5 GB 的单个备份上传到对象存储（需要分片上传）、在面板里代为挂载 NAS、Workers 的多文件与 npm 依赖、在面板里保存 Cloudflare 凭据、
节点安装包的国内分发与远程节点网页终端、CDN 的 DNS 自动调度与证书自动签发。
