# 下载网站和发布新版本

安装和升级都从自己的下载地址取文件，不经过原版的发布渠道。网站是单独的项目，不在这个仓库里；换成别的网站也行，只要提供下面几个地址。

| 地址 | 内容 |
| --- | --- |
| `/install.sh` | `scripts/plus/release/install.sh`，把 `__PLUS_URL__` 换成 `https://网站/dl` |
| `/dl/latest.txt` | 最新版本号 |
| `/dl/versions.json`、`/dl/latest.json` | 版本列表，给下载页用 |
| `/dl/<版本>/<文件>` | 四个程序（x86_64、arm64）、网页、源码包、`checksums.txt`、`release.json` |

用户执行：

```bash
curl -fsSL https://你的网站/install.sh -o install.sh && sudo bash install.sh
```

没装过就安装，装过就升级。装好以后在面板的「面板更新」里点一下就能升级面板和所有节点；也可以在服务器上执行 `sudo bash /opt/dockpanel/scripts/update.sh`，它记得下载地址。面板靠 `/dl/latest.json` 发现新版本，节点从面板告诉它的同一个地址下载。

## 发布一个版本

1. 提交代码。打包的是提交过的内容，没提交的改动不会进去。
2. 编译打包，需要 Linux 或 WSL，以及 Docker：`bash scripts/plus/release/build.sh v2.273.4-plus.1`。版本号是「v 原版版本 -plus. 序号」，国内网络加 `DPPLUS_MIRROR=cn`。第一次大约要一小时。
3. 上传到 Cloudflare R2：`node scripts/plus/release/publish.mjs dist-release/v2.273.4-plus.1`。网站项目默认在本仓库旁边的 `quickpanel-site`，在别处时用 `SITE_DIR` 指定。加 `--local` 只放进本机的模拟存储，用来预览。

已经发布的版本不能换内容，有问题就用下一个序号重新发。文件全部上传完才会切换最新版本，中途失败不影响用户。

## 安全

- 只接受 https 的下载地址（本机除外）。
- 源码包、网页和程序都要和 `checksums.txt` 对上才会安装；取不到校验表就停止。
- 升级没成功时，版本记录会改回原来的版本。
- 面板和节点只接受「v 原版版本 -plus. 序号」这种版本号，不会降级，也不会换成原版。
- 校验表和文件在同一个地方，能发现下载损坏，挡不住存储账户被盗。目前没有数字签名。

## 测试

`scripts/plus/tests/check_install.sh` 在临时目录里跑，不动本机，CI 也会执行。
