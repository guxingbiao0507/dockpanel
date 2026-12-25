# Plus 节点测试

对着一台真实运行的节点测 Plus 的功能：通过代理程序的接口做操作，再用 nginx、容器、systemd 的实际表现来判断对不对。不依赖面板后端和数据库。

| 套件 | 测什么 |
| --- | --- |
| `t1_vhost` | 站点增强：伪静态、PATH_INFO、反向代理、防火墙、配置出错时回滚 |
| `t2_php` | 旧版 PHP：安装、切换、身份、ini、切回 |
| `t3_cron` | 计划任务：创建、按时触发、超时、日志、删除 |
| `t4_edge` | 负载均衡与 CDN：分流、摘除故障后端、缓存与清除 |
| `t5_pages` | Pages：发布、回滚、恶意压缩包 |
| `t6_guard` | 进程守护：拉起、重启次数、删除 |
| `t7_workers` | Workers：运行、KV、定时触发 |
| `t10_offsite` | 异地备份：FTP、WebDAV、对象存储、NAS 挂载目录 |
| `t11_btinbox` | 宝塔迁移包收件目录：列出、删除迁移包，清理导入用的暂存文件 |
| `t12_dbconf` | 导入后改写站点的数据库配置：只改对得上的文件，原文件另存，不跟出站点的链接 |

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

## CI

`.github/workflows/plus-ci.yml` 在每次推送到 `plus` 时运行三件事：Plus 模块的单元测试和原版钩子检查、前端类型检查与构建、以及在全新 runner 上跑这里的节点测试。

## 这里没有覆盖的

- 经面板接口（`/api/plus/...`）的整链路，包括权限、审计和宝塔导入。它们需要面板后端和数据库一起运行，目前只在本地实验环境里测。
- 页面本身。目前靠人工打开检查。
- 真实的外部服务：宝塔面板、阿里云 OSS、腾讯云 COS、NAS 硬件、Cloudflare。对象存储和 WebDAV 用的是 `node/offsite_servers.py` 里的本机测试服务端。
- 多台节点之间的分发。负载均衡和 CDN 只在单节点上测。
