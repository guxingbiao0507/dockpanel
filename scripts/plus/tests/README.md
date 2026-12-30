# Plus 的节点测试和面板级测试

主要是两层测试，都对着一台真实运行的节点：

- **节点测试**（`node/`）：通过代理程序的接口做操作，再用 nginx、容器、systemd 的实际表现来判断对不对。不依赖面板后端和数据库。
- **面板级测试**（`panel/`）：走浏览器走的同一条路（面板接口 → 后端编排 → 代理程序），覆盖权限检查、宝塔导入、撤销导入这些只有面板后端才有的逻辑。

另有一个不需要节点的前端小测试 `web/list-text.mjs`：逐个按键往「每行一个」这类输入框里打字，回车和空格不能丢。装好前端依赖后运行 `node scripts/plus/tests/web/list-text.mjs`。`web/worker-cron.mjs` 核对 Workers 的定时规则和 Cloudflare 含义一致，有 Node 就能运行。`web/tabs-purge.mjs` 核对每个标签页各记各的节点，以及清 CDN 缓存有节点失败时的提示。

`check_update.sh` 核对 `scripts/update.sh` 不会把 Plus 换回原版：在临时目录里跑，不动本机的面板，要用 root 运行。`check_install.sh` 用同样的办法核对网站上的安装脚本：校验、版本号、已装宝塔、升级、节点程序的来源。

## 节点测试

| 套件 | 测什么 |
| --- | --- |
| `t1_vhost` | 站点增强：伪静态、PATH_INFO、反向代理、防火墙、配置出错时回滚；带登录信息的请求不走缓存，不用的缓存目录会清掉；代理目标是域名 |
| `t2_php` | 旧版 PHP：安装、切换、身份、ini、切回；临时目录被换成链接时拒绝；上传上限；容器被删会重建；没在运行时写错的 ini 也被拒；名字只差一个连字符的站点各用各的进程池，旧版本留下的混用会自动修好 |
| `t3_cron` | 计划任务：创建、按时触发、超时、日志、删除；没能运行起来、运行途中被结束都留下失败记录；网站账号读不到输出 |
| `t4_edge` | 负载均衡与 CDN：分流、摘除故障后端（含要求域名的 HTTPS 源站、互不拖慢）、缓存与清除、登录后的内容不缓存、源站看到真实访客地址且伪造无效、强制缓存与压缩、HTTP/2、后端域名换地址或解析不了（含访客地址识别） |
| `t5_pages` | Pages：发布、回滚、恶意压缩包、浏览器缓存、写错的 `_headers` 不挡发布并有说明、GBK 文件名、构建时连不上本机服务；域名重复时拒绝；构建途中改的设置不丢；单页应用里带响应头的路径 |
| `t6_guard` | 进程守护：拉起、重启次数、放弃后改好能再启动、环境变量和输出不外露、删除 |
| `t7_workers` | Workers：运行、KV、定时触发、别的账号读不到代码和变量、新建重名被拒、换语言后回滚、星期算法与 Cloudflare 一致 |
| `t10_offsite` | 异地备份：FTP、WebDAV、对象存储、NAS 挂载目录；取回、过期清理、最新一份始终保留；换存放位置后补传；远端一直不收的文件不挡住其他文件 |
| `t11_btinbox` | 宝塔迁移包收件目录：列出、删除迁移包，清理导入用的暂存文件 |
| `t12_dbconf` | 导入后改写站点的数据库配置：只改对得上的文件，原文件另存，不跟出站点的链接；GBK 文件按字节改写；另存文件的列表与清理 |
| `t14_region` | IP 归属地库的下载和查询（节点上没有时从 GitHub 下载约 48 MB），按地区允许 / 禁止访问，白名单、证书验证和内网放行，库丢失时网站不受影响 |
| `t15_update` | 节点升级：只收 Plus 版本和加密的下载地址；文件和校验表对不上就不装；新版本起不来时换回原来的程序和服务配置（会重启代理程序，约 1 分半） |
| `t13_traffic` | Nginx 防火墙：全局规则、白名单、总开关、封禁，nginx 不接受的规则退回；网站监控报表：访问量、访客、蜘蛛、来源，日志轮转不漏不重，慢请求，停止统计 |

## 面板级测试

| 套件 | 测什么 |
| --- | --- |
| `p1_api` | 各功能的面板接口：站点增强、旧版 PHP、计划任务、负载均衡 / CDN、Pages，以及错误输入的拒绝 |
| `p2_btimport` | 迁移包导入：预览方案、导入两个站点（旧版 PHP、伪静态、反代、别名、数据库）、计划任务、重复导入 |
| `p3_dbconf` | 导入后自动改写数据库配置，站点用新配置连上新库；别的账号导入的不能撤销；另存原配置的列表与删除；撤销导入后站点、数据库、另存的配置都清除 |
| `p4_btapi` | 通过宝塔 API 拉取并导入：对着本机的仿真宝塔（`panel/btmock.py`），含证书、zip 备份、只读保证、密钥不落盘、旧备份的提醒与新建 |
| `p5_offsite` | 异地备份的面板接口，启用后不用手动触发也会自动同步；取回丢失的本机备份 |
| `p6_access` | 权限与审计：没登录、普通用户、分销商对全部 Plus 接口（`panel/routes.txt`）分别得到 401 / 403；管理员的操作留下带操作人和节点的审计记录，被拒绝的不留 |
| `p7_safety` | 三条会误伤数据的后台路径：写入密钥只改对应的变量，手写的 `.env` 内容不动；部署失败只恢复到这次部署之前，不用旧备份；删除邮件域名只删面板发布的邮件记录（对着仿真 PowerDNS） |
| `p8_keep` | 部署前备份只留最近 3 份；保留份数不删手动备份、暂停时不清理；改解析不冲掉已有记录（对着仿真 PowerDNS）；WordPress 上传目录里的 PHP 真的被 nginx 拒绝。会重启一次面板服务，约 2 分钟 |
| `p9_ops` | 在线编辑不改属主和权限；只换证书也生效、对不上的证书不保存；节点离线时错过的改动自动补上；节点不接受的配置说出原因；入口节点的地址自动告诉源站节点；计划任务失败告警与自动解除，删除任务时告警一并关闭；做得久的操作不被请求超时打断；删站前备份失败就不删。会重启两次面板服务，约 4 分钟 |
| `p10_traffic` | 防火墙和监控报表的面板接口：按网站开关、封禁与解封的审计、参数转发、不合法的域名 |
| `p11_sso` | 单点登录：对着仿真登录服务（`panel/idpmock.py`）走完整的 OIDC 和 OAuth 2.0 登录；签名、受众、过期、nonce、state 不对的一律不收；用户组限制与管理员升降；按邮箱匹配的规则；自己绑定、两步验证、改密码后绑定失效；密钥的保管 |
| `p12_update` | 一键升级：对着本机的仿真下载网站检查新版本；网站出错时留着上次的结果；版本不对、从源码编译的面板拒绝；节点没升上去就不动面板；面板没升成时说清原因、可以重来。`/opt/dockpanel/scripts` 里的升级脚本在测试期间换成假的，结束时换回 |

新增面板接口时要在 `panel/routes.txt` 里加一行，`p6_access` 会核对这份清单和源码一致。不要求管理员身份的接口写在 `panel/routes-open.txt`，并说明原因。

SAML 和 LDAP 需要真的服务端。`sso/authentik.py` 对着一个专门用来测试的 authentik 把四种格式各走一遍（环境变量见文件开头），不在 CI 里跑。

每套测试自己建站点、数据库、计划任务，结束时只删自己建的（导入的站点用「撤销导入」清掉）。测试要建的站点已经存在时直接退出，不覆盖。
面板默认每小时只让建 3 个站点，测试期间会临时调高这个限额，结束时改回原值。

## 只能在测试节点上运行

这些测试会改 nginx 配置、建站点、拉镜像起容器、挂载目录。**不要在有真实站点的服务器上运行。**
所有脚本在开头检查 `/etc/dockpanel/plus/test-node` 这个标记文件，没有就拒绝执行。

## 怎么跑

一台用完就丢的 Ubuntu 24.04（虚拟机或 CI runner），root：

```bash
cargo build --manifest-path panel/agent/Cargo.toml
DPPLUS_AGENT_BIN=$PWD/panel/agent/target/debug/dockpanel-agent bash scripts/plus/tests/setup-node.sh
bash scripts/plus/tests/run-node.sh              # 全部
bash scripts/plus/tests/run-node.sh t3_cron      # 只跑一套
```

`setup-node.sh` 安装 nginx、PHP 8.3 等依赖，启动代理程序，建两个测试站点（`lab.dockpanel.test`、`php83.dockpanel.test`），然后写入标记文件。
机器上已经有按官方脚本装好的节点时，不需要 `DPPLUS_AGENT_BIN`，它会直接用运行中的代理程序。

每套输出一行 `== N passed, M failed`；失败套件的完整输出在 `/root/.dpplus-tests/<套件名>.log`（可用 `DPPLUS_WORK` 改位置）。

需要 Docker（旧版 PHP、Pages 构建、Workers 运行时都是容器）和外网（拉镜像）。

面板级测试在节点测试的准备之上，再起一套面板后端：

```bash
cargo build --manifest-path panel/backend/Cargo.toml
DPPLUS_API_BIN=$PWD/panel/backend/target/debug/dockpanel-api bash scripts/plus/tests/setup-panel.sh
bash scripts/plus/tests/run-panel.sh             # 全部
bash scripts/plus/tests/run-panel.sh p3_dbconf   # 只跑一套
```

`setup-panel.sh` 起一个 PostgreSQL 容器（`dpplus-test-postgres`），写 `/etc/dockpanel/api.env`，启动面板后端（监听 `127.0.0.1:3080`）。节点上已经有面板在运行时它什么都不做。
第一次运行测试时会用随机生成的密码初始化一个测试管理员，密码只保存在 `/root/.dpplus-tests/panel-admin.env`（仅 root 可读）。已经初始化过的面板，把测试管理员的 `DP_EMAIL=`、`DP_PASSWORD=` 两行写进这个文件。

## CI

`.github/workflows/plus-ci.yml` 在每次推送到 `plus` 时运行四件事：Plus 模块的单元测试和原版钩子检查、前端类型检查、输入框测试与构建、在全新 runner 上跑这里的节点测试、在另一台全新 runner 上起面板后端跑面板级测试。

## 这里没有覆盖的

- 审计记录只抽查了计划任务这一类操作，其余操作是否都写了审计靠代码检查。
- 多用户之间的隔离（一个管理员看不到另一个账号的节点和站点）没有测。
- 页面本身。目前靠人工打开检查。
- 真实的外部服务：宝塔面板、阿里云 OSS、腾讯云 COS、NAS 硬件、Cloudflare。对象存储和 WebDAV 用的是 `node/offsite_servers.py` 里的本机测试服务端。
- 多台节点之间的分发。负载均衡和 CDN 只在单节点上测。
