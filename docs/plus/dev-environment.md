# 本地环境：在自己的电脑上起一套面板

面板本身只能装在 Linux 服务器上（它要管 nginx、systemd、Docker）。想在 macOS、Windows 或 Linux 桌面上体验、改代码、跑测试，用这里的本地环境：一条命令起一个带 systemd 的 Ubuntu 容器当“节点”，面板装在它里面；代理程序、后端和前端都在容器里编译。

**你的电脑上只需要 Docker**，不用装 Rust、Node、PostgreSQL。

## 准备

| 系统 | 需要 |
| --- | --- |
| macOS（Intel 或 Apple 芯片） | Docker Desktop，或 OrbStack / Colima |
| Windows 10 / 11 | Docker Desktop（WSL 2 后端）；或者只在 WSL 里装了 Docker 也行 |
| Linux | Docker Engine 和 compose 插件 |

给 Docker 至少 6 GB 内存和 20 GB 磁盘。第一次编译比较吃资源。

## 用法

在仓库根目录：

```bash
# macOS / Linux / Windows 的 Git Bash 或 WSL
bash scripts/plus/dev/dev.sh up
```

```powershell
# Windows PowerShell
powershell -ExecutionPolicy Bypass -File scripts\plus\dev\dev.ps1 up
```

第一次大约 20–40 分钟（装面板、从头编译），结束时打印面板地址。之后：

| 命令 | 做什么 |
| --- | --- |
| `up` | 第一次建环境；以后再执行只补没做完的部分 |
| `apply [agent\|api\|web\|all]` | 改完代码后：编译并换到面板上（增量，通常一两分钟） |
| `build [..]` / `deploy [..]` | 只编译 / 只部署 |
| `test unit` | Plus 的单元测试 |
| `test node [套件…]` | 节点测试，见 [tests/README.md](../../scripts/plus/tests/README.md) |
| `test panel [套件…]` | 面板级测试 |
| `url` / `password` / `status` | 面板地址 / 测试管理员的登录信息 / 运行状态 |
| `shell` / `logs [api\|agent]` | 进节点的命令行 / 看服务日志 |
| `stop` / `start` | 停下 / 再启动，数据都在 |
| `destroy` | 删除整个环境（会先问一次） |

面板地址默认是 `https://127.0.0.1:18443`。证书是自签名的，浏览器会提示不安全，选择继续访问。
登录用的测试管理员在第一次 `up` 时自动创建，密码随机生成、只保存在节点容器里，用 `password` 命令查看。

## 环境变量

| 变量 | 作用 |
| --- | --- |
| `DPPLUS_MIRROR=cn` | 国内网络：基础镜像、apt、crates、npm、节点里的 Docker 都改用国内镜像源。要在第一次 `up` 之前设置 |
| `DPPLUS_HTTPS_PORT` | 面板端口，默认 `18443` |
| `DPPLUS_HTTP_PORT` | 节点的 80 端口映射到本机的哪个端口，默认 `18480` |
| `DPPLUS_NODE_MEM` | 节点容器的内存上限，默认 `4g` |

PowerShell 里这样设置：`$env:DPPLUS_MIRROR = "cn"`。

## 它在你的电脑上放了什么

- 三个容器：`dpplus-dev-node`（节点，面板在里面）、`dpplus-dev-builder`（编译 Rust）、`dpplus-dev-web`（编译前端）。
- 四个数据卷：节点自己的 Docker 数据、编译产物、前端产物、crates 缓存。
- 两个只绑定在 `127.0.0.1` 上的端口，局域网里的其它机器访问不到。

仓库目录以只读方式挂进容器，脚本不会改你的工作区。`destroy` 会把上面这些全部删掉。

节点容器是特权容器（里面要跑 systemd、自己的 Docker 和防火墙）。它是开发和体验用的，**不要拿它当正式环境，也不要把端口改成对外开放**。

## 访问节点里的站点

节点里建的站点监听节点的 80 端口，映射在本机的 `18480`。站点靠域名区分，所以要带上 Host：

```bash
curl -H "Host: lab.dockpanel.test" http://127.0.0.1:18480/
```

或者在本机的 hosts 文件里把测试域名指到 `127.0.0.1`，再用 `http://域名:18480/` 访问。

## 已知情况

- 安装步骤要从 GitHub 下载原版对应版本的程序，需要能访问 GitHub。
- 这套脚本在 Windows（经 WSL 里的 Docker）上从零跑通过。macOS、Docker Desktop 和原生 Linux 上用的是同一套容器和脚本，但没有逐个实测，遇到问题请提 issue。
- Windows 上检出仓库时，`scripts/plus` 下的脚本由 `.gitattributes` 固定为 LF 换行；如果你在加这个文件之前就检出过，重新检出一次这些文件。
- 节点测试会在节点里建站点、起容器、改 nginx 配置。它们只动这个本地节点，不会碰到你的电脑。
