# 与原版保持同步

这个仓库是 [ovexro/dockpanel](https://github.com/ovexro/dockpanel) 的增强分支。原版更新很快，
所以 Plus 的做法是：**新功能全部放在自己的目录里，原版文件只留一行钩子**，合并原版时几乎不会冲突。

## 分支

| 分支 | 内容 |
| --- | --- |
| `main` | 永远等于原版 `main`，不放自己的提交 |
| `plus` | 原版 + Plus 增强，日常开发、发布都用它 |

## Plus 的代码在哪

| 位置 | 内容 |
| --- | --- |
| `panel/agent/src/plus/` | 节点代理程序里的增强（站点增强、旧版 PHP、计划任务……） |
| `panel/backend/src/plus/` | 面板后端接口，全部在 `/api/plus/` 之下 |
| `panel/frontend/src/plus/` | 前端页面、菜单、中文界面 |
| `scripts/plus/` | 宝塔导出脚本、同步脚本 |
| `docs/plus/` | 文档 |

运行时的数据：`/etc/dockpanel/plus`（设置）、`/var/lib/dockpanel/plus`（状态与缓存）、`/var/log/dpplus`（日志）。

面板自己的网页由代理程序放一个 `/etc/nginx/conf.d/dockpanel-panel.locations/dpplus-gzip.conf` 来压缩 JS 和 CSS，不改原版的面板配置；原版以后自己加了 `gzip`，代理程序就不再写这个文件（已有的要手动删除）。

## 钩子清单

原版文件里一共只有下面这些改动。合并冲突时，保留原版的新内容，再把对应那一行加回去。

| 文件 | 钩子 | 作用 |
| --- | --- | --- |
| `panel/agent/src/main.rs` | `mod plus;` | 引入模块 |
| 同上 | `if let Some(code) = plus::oneshot(&argv) { … }`（在“未知参数报错”之前） | `--plus-cron-run` 等一次性模式 |
| 同上 | `.merge(plus::router())`（在鉴权 `.layer` 之前） | 注册 `/plus/...` 接口 |
| 同上 | `tokio::spawn(plus::startup());` | 启动时初始化 |
| `panel/agent/src/services/nginx.rs` | `render_site_config_with` 末尾：`rendered.map(\|text\| crate::plus::vhost::decorate(domain, text))` | 每次原版重新生成站点配置时，把 Plus 的设置放回去 |
| 同上 | `remove_domain_leftovers` 开头：`crate::plus::vhost::on_site_removed(domain);` | 删站时清理 Plus 设置 |
| `panel/agent/src/routes/nginx.rs` | 改名成功后：`crate::plus::vhost::on_site_renamed(&old_domain, new_domain);` | 站点改名时带走 Plus 设置 |
| `panel/agent/src/routes/nginx.rs` | `put_site`（新建时）、`rename_site`、`add_alias` 开头，三处 `crate::plus::domains::plus_holds(…)` | 域名已被 Pages、Workers 或入口站点使用时拒绝 |
| `panel/backend/src/main.rs` | `mod plus;` 与 `.merge(plus::router())` | 注册 `/api/plus/...` |
| `panel/backend/src/main.rs` | `plus::init(&db).await;` | 启动时创建 Plus 自己的数据表（不动原版的迁移目录） |
| 同上 | `tokio::spawn(plus::background(…));` | 后台补发节点错过的配置，检查计划任务和异地备份是否失败 |
| `panel/backend/src/services/notifications.rs` | `crate::plus::notify::reshape(url, payload)` | 飞书 / 钉钉 / 企业微信机器人的消息格式 |
| `panel/backend/src/routes/deploy.rs` | 部署前备份的结果存进 `pre_deploy`；失败恢复处用 `crate::plus::safety::pre_deploy_backup(&pre_deploy)` 代替查备份表 | 部署失败只恢复到这次部署之前，不用旧备份 |
| `panel/backend/src/routes/{deploy,secrets}.rs` | 写入密钥处用 `crate::plus::safety::put_env(…)` 代替 `agent.put(…)` | 密钥合并进 `.env`，不整个替换 |
| `panel/backend/src/routes/mail.rs` | `auto_delete_mail_dns` 里的 `is_cf_mail_record`、`pdns_mail_cleanup` | 删除邮件域名时只删面板发布的邮件记录 |
| `panel/backend/src/routes/mail.rs` | `auto_create_mail_dns` 里的 `cf_mail_publish`、`pdns_mail_publish` | 添加邮件域名时不覆盖已有记录 |
| `panel/backend/src/routes/dns.rs` | 增、改、删记录前读取现有记录处，三处 `crate::plus::dns::read_zone(get_resp).await?` | 读不到现有记录就不改 PowerDNS |
| `panel/backend/src/services/{backup_scheduler,backup_policy_executor}.rs` | 写入 `backups` 成功后：`crate::plus::retention::record(…)` | 记下自动备份的来源 |
| `panel/backend/src/services/backup_scheduler.rs` | 定时备份用 `post_long(…, BACKUP_OP_TIMEOUT_SECS)` 代替 `post` | 备份超过 60 秒的网站也能完成 |
| `panel/backend/src/routes/sites.rs` | 删站前备份失败处：`crate::plus::safety::requires_backup(&headers)` | 页面要求“必须先备份”时，备份失败就不删 |
| `panel/backend/src/services/auto_healer.rs` | 清理旧备份处：`WHERE bs.enabled AND …`、`retention::schedule_excess`、`retention::policy_excess` | 只清理自动产生的备份，暂停时不清理 |
| `panel/backend/src/routes/git_deploys.rs` | 两处部署前备份用 `post_long(…, BACKUP_OP_TIMEOUT_SECS)` 代替 `post` | 大网站的备份不会做到一半被中断 |
| `panel/agent/src/routes/backups.rs` | `SiteDbBody` 加 `reason`；`create` 里 `crate::plus::predeploy::on_created(…)` | 部署前的备份只留最近 3 份 |
| `panel/agent/src/services/backups.rs` | `create_backup` 超时分支删掉写了一半的文件 | 不留没人认领的半份备份 |
| `panel/agent/src/routes/files.rs` | 保存用 `crate::plus::own::write(…)`，新建后 `crate::plus::own::adopt(…)`；`services/files.rs` 里加了 `SitePath::give_to` | 在线编辑不改属主和权限，新文件归网站用户 |
| `panel/agent/src/services/database_backup.rs` | MySQL 恢复的时限用 `crate::plus::DB_RESTORE_SECS` | 大数据库导入不会在 10 分钟时中断 |
| `panel/agent/src/routes/wordpress.rs` | `crate::plus::wp::check(…)`、`crate::plus::wp::harden(…)` | 上传目录禁止运行 PHP 由 nginx 执行 |
| `panel/backend/Cargo.toml` | `samael`、`ldap3` 两个依赖 | 单点登录的 SAML 和 LDAP |
| `panel/backend/Cargo.toml` | `tokio-tungstenite`、`tokio-rustls` 两个依赖 | 面板中转节点终端（`plus/term.rs`）。两个库原版的依赖树里本来就有，只是没有直接用；`Cargo.lock` 里相应多两行 |
| `panel/backend/src/routes/terminal.rs` | 签发票据后调用 `crate::plus::term_direct(...)` | 原版界面（或接口）直连本机 root 终端不经面板中转；签发票据时在终端审计里记一条，审计才不留空白 |
| `panel/backend/src/auth.rs` | `ServerScope` 里查节点归属的那一句加上 `OR (SELECT role = 'admin' ...)` | 原版只让添加节点的那个账号操作它，第二个管理员看得到节点却什么都做不了。管理员本来就能在面板本机开 root 终端，这里让管理员对每台节点一视同仁；普通账号仍然只能用自己名下的。节点本身的编辑、删除、换令牌（`routes/servers.rs`）没有改，仍归添加人 |
| `panel/agent/src/routes/terminal.rs` | `let (mut session_deadline, mut plus_last_key)`，收发数据的两处各调用一次 `crate::plus::term_alive(...)`，断开时的提示换成 `crate::plus::TERM_ENDED` | 原版终端开满 30 分钟就断，前台跑着的长命令会被一起杀掉。改成 30 分钟没有任何输入输出才断；只有输出没有按键最多 4 小时；最长 8 小时。提示语说的是这套规则 |
| `panel/frontend/src/pages/Terminal.tsx` | 取票据前先问 `plusTerminalRelay(qs)`（有中转就不取票据），连接地址前加 `data.relay ? data.relay(cols, rows) :` | 原版终端页的服务器（root）终端也走面板中转，和节点终端一样留下会话、命令和录像；网站终端不变 |
| `panel/backend/src/services/credential_reencrypt.rs` | `SIMPLE_SUBJECTS` 里的 `("plus_sso_providers", "id", "secret")` | 更换主密钥时一起重新加密 |
| `panel/backend/src/services/credential_reencrypt.rs` | `SIMPLE_SUBJECTS` 里的 `("plus_monitor_opts", "monitor_id", "notify_url")`，`COVERED_MODULES` 里的 `("uptime", "plus_monitor_opts.notify_url")` | 监控单独的通知地址是加密保存的，更换主密钥时一起重新加密（上游有一个测试会查漏） |
| `panel/backend/src/routes/auth.rs` | `revoke_user_credentials` 里的 `crate::plus::sso::forget_added(…)` | 改密码、重置密码时清掉自己加的单点登录绑定 |
| `panel/backend/src/routes/oauth.rs` | `crate::plus::sso::panel_url(&state)` 代替 `config.base_url`；`oauth_authorize` 开头的 `crate::plus::sso::reauth(…)` | 没配 `BASE_URL` 时，原版第三方登录用「面板地址」设置；重新登录时去对的地方 |
| `panel/frontend/src/pages/Login.tsx` | `<SsoLogin … />` | 单点登录按钮；第三方登录后的两步验证 |
| `panel/frontend/src/pages/Account.tsx` | `<SsoLinks />` | 单点登录绑定 |
| `panel/backend/src/routes/update.rs` | `apply_update`、`apply_fleet` 开头：`crate::plus::update::refuse()?;` | 原版的更新接口只能下载到原版程序，会把 Plus 换掉，所以拒绝；升级走 `/api/plus/update/*` |
| `panel/backend/src/routes/agent_updates.rs` | `resolve_agent_target` 末尾：`crate::plus::update::agent_target(…)` | 同上，不让节点自动换成原版 |
| `panel/agent/src/routes/panel_update.rs` | `start_agent_self_update` 里校验版本号之后：`crate::plus::may_self_update(…)`、`updater_running()`；`UpdateRequest` 加 `plus_url` 并传给升级脚本；开始前删掉旧结论 | 节点只收 Plus 版本，从面板给的地址下载；上一次没收尾时不再开始，也不会把旧的失败原因当成这次的 |
| `panel/agent/src/{routes/health.rs,routes/panel_update.rs,services/phone_home.rs}` | `crate::plus::running()` 代替 `env!("CARGO_PKG_VERSION")`（1、2、1 处） | 报 Plus 的版本号。两个 Plus 版本可以基于同一个原版版本，只看原版版本号分不出有没有升上去 |
| `panel/backend/src/{routes/update.rs,services/panel_snapshot.rs,services/panel_update.rs}` | `crate::plus::update::running()` 代替 `env!("CARGO_PKG_VERSION")`（1、1、3 处）；`is_release(…)`；发给节点的 `plus_url` | 同上。一键升级用的是原版的升级调度 |
| `panel/backend/src/services/telemetry_collector.rs` | `check_for_updates_inner` 开头：`crate::plus::update::poll(pool)` | 查自己的新版本；从源码编译的面板仍查原版 |
| `scripts/agent-self-update.sh` | `DOCKPANEL_PLUS_URL` 两处 | 节点从自己的地址下载 |
| `scripts/{agent-self-update.sh,restore-snapshot.sh}` | `chmod 0711 "$STATE_DIR"`，原版是 0700 | 旧版 PHP 的套接字和 CDN 缓存在 `/var/lib/dockpanel/plus` 下，0700 会让 nginx 进不去，升级后这些网站全部 502 |
| `scripts/update.sh` | “DockPanel Plus” 一段；`GITHUB_REPO` 可用 `DOCKPANEL_GITHUB_REPO` 指定；拉取代码时用 `$SYNC_BRANCH`；`PLUS_URL` 几处 | 不下载原版程序；从源码更新时跟着当前分支，不换成 `main` |
| `scripts/setup.sh` | `PLUS_URL`、`GITHUB_REPO` 两行，`download_binaries` 里用到 `PLUS_URL` 的四处 | 从 Plus 网站下载，没有下载地址时拒绝装成原版；取不到校验表就停止 |
| `scripts/install-agent.sh` | `BASE_URL` 后面的 `PLUS_URL` 一段；两处取不到校验值改为停止；`--panel-pin` 和安装前连一次面板 | 新节点装 Plus 节点程序，而不是原版；连不上面板的节点装了也没用，先停下 |
| `panel/backend/src/routes/servers.rs` | 添加节点的命令：`crate::plus::join::address`、`join::finish` | 没设域名的面板给出正在用的地址，并带上证书指纹，否则节点不认自签名证书，永远「待连接」 |
| `panel/agent/src/services/phone_home.rs` | `crate::plus::panelpin::client()` 两处、`panelpin::why` 一处 | 按指纹核对面板证书；连不上时日志写出具体原因 |
| `panel/agent/src/{routes/mod.rs,services/phone_home.rs}` | `crate::plus::token::keep` 一处、`token::current` 两处 | 更换接入令牌时把 `agent.env` 里的两份一起换掉，报到也用新的；原版只写 `agent.token`，节点会掉线，重启后旧令牌又生效 |
| `panel/backend/src/routes/agent_checkin.rs` | 登记证书指纹后 `state.agents.invalidate(server_id)` | 否则清掉指纹期间建立的连接一直被沿用，节点重新登记后面板还是连不上，要重启面板才好 |
| `scripts/install-agent.sh` | 最后用 `restart` 代替 `start` | 在已经装过的节点上重新执行时，才会换用新的令牌、地址和指纹 |
| `panel/frontend/src/pages/Servers.tsx` | `<Rejoin id={s.id} />` 一行 | 重新获取节点的接入命令，不用删除节点 |
| `.github/workflows/{release,live-surfaces}.yml` | `if: github.repository == 'ovexro/dockpanel'`（3、1 处） | 在 fork 里不发布原版的程序，也不检查原版的官网 |
| `panel/frontend/vite.config.ts` | `brand()` 插件 | 产品名 QuickPanel。前端源码仍写 DockPanel，构建时由 `panel/frontend/brand.ts` 统一替换，合并时照收原版的写法即可 |
| `panel/backend/src`、`panel/agent/src`、三个安装脚本 | 邮件、告警标题、两步验证名称、提示文字里的 QuickPanel | 产品名。配置文件里的 `Managed by DockPanel`、请求头 `X-DockPanel-*` 是程序识别用的，不能改 |
| `panel/frontend/src/pages/Telemetry.tsx` | `<UpdateNote />` 与三处 `PLUS_BUILD` | 一键升级的界面；停用原版的几个按钮 |
| `panel/frontend/src/{api.ts,context/ServerContext.tsx,context/AuthContext.tsx,pages/Migration.tsx}` | 用 `plus/activeServer.ts` 的 `getActiveServer`、`setActiveServer` 代替 `localStorage` 里的 `dp-active-server` | 每个标签页各记各的节点 |
| `panel/frontend/src/main.tsx` | `import "./plus/i18n";`、`import { plusRoutes } …`、`{plusRoutes}` | 中文界面与页面路由 |
| `panel/frontend/src/main.tsx` | `import LayoutShell from "./plus/bt/Shell";` | 宝塔风格界面（外壳入口；非宝塔风格时原样交给原版的 `LayoutShell`） |
| `panel/frontend/src/data/navItems.ts` | `import { plusNavGroup } …`、`plusNavGroup,` | 侧边栏菜单 |
| `panel/backend/src/services/uptime.rs` | 检查分发里多一个分支 `t if crate::plus::monitor_type_ok(t) => crate::plus::uptime_check(…)`，分发之后一行 `crate::plus::uptime_refine(…)` | 域名解析（dns）类型的监控；http 监控的 JSON 规则；连续失败几次才算异常 |
| `panel/backend/src/services/uptime.rs` | 变成异常时 `let public_cause = crate::plus::uptime_public_cause(…)`，故障记录、自动事件、订阅者通知三处用 `public_cause` 代替 `cause` | 故障原因会公开在状态页上，脚本输出、进程名、JSON 字段值、解析地址不能公开；**合并上游时如果多了别处用 `cause` 对外，也要换** |
| `panel/backend/src/services/uptime.rs` | 心跳丢失和恢复各一行 `crate::plus::uptime_beat(…)` | 心跳监控的单独通知和异常时执行任务 |
| `panel/backend/src/routes/monitors.rs` | 创建和修改两处的类型检查各加 `&& !crate::plus::monitor_type_ok(…)` | 让 dns 类型能保存 |
| `tests/{site-disabled-stays-offline,docs-claims,published-docs-truth}-pin-e2e.sh` | 枚举源文件时排除 `plus/` 目录 | 原版的三项自检统计路由数与配置写入点；Plus 的代码不计入原版对外公布的数字 |
| `tests/{migration-analyze-async,site-transfer-visibility}-pin-e2e.sh` | 匹配 `getActiveServer()`、`setActiveServer(null)` | 跟上面标签页那一处的写法一致 |
| `tests/unattended-host-scope-pin-e2e.sh`（J9） | 统计 WebSocket 入口时不算 `plus/term.rs` 这一个文件 | 原版这一条是“新增终端转发之前先停下来”的提醒：票据必须先把终端范围签进去，否则少带一个参数就是 root。原版 v2.75.0 起节点只认签在票据里的范围；节点终端中转只对管理员开放、票据由面板自己签且范围写死为整机、浏览器带来的参数一律不转发，这几条由 `p14_fleet` 实测。只放过这一个文件，`plus/` 里再加别的 WebSocket 入口仍会报出来 |

`scripts/plus/sync-upstream.sh` 合并后会自动检查这些钩子是否都还在。

## 怎么同步

**自动**：`.github/workflows/plus-upstream-sync.yml` 每周一检查原版，有更新就向 `plus` 开一个合并 PR
（有冲突时会在 PR 里标出）。首次使用需要在仓库 Settings → Actions → General 里把
“Workflow permissions” 设为 *Read and write*，并勾选 *Allow GitHub Actions to create and approve pull requests*。
如果原版改动了 `.github/workflows/` 下的文件，GitHub 不允许自动任务推送，这时用下面的手动方式。

**手动**：

```bash
scripts/plus/sync-upstream.sh          # 只在本地合并并检查钩子
scripts/plus/sync-upstream.sh --push   # 合并后推送 main 和 plus
```

合并后建议：编译代理程序与后端、跑 `cargo test plus::`、构建前端，再运行
`node src/plus/i18n/tools/extract.mjs`（在 `panel/frontend` 下）看原版新增了哪些还没翻译的界面文字。
