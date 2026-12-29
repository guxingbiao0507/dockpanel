#!/bin/bash
# 在节点容器里运行：按仓库对应的版本装一套原版面板（Plus 的程序稍后由 deploy.sh 换上去）。装过了就什么都不做。
set -euo pipefail
. /etc/dpplus-dev.env
if systemctl is-active -q dockpanel-api 2>/dev/null && systemctl is-active -q dockpanel-agent 2>/dev/null; then echo "面板已经装好"; exit 0; fi
for i in $(seq 60); do s=$(systemctl is-system-running 2>/dev/null || true); case "$s" in running|degraded) break;; esac; sleep 1; done
echo "systemd: $s"
# 仓库是只读挂载的：拷一份到安装脚本要用的位置，顺手去掉 Windows 换行
mkdir -p /opt/dockpanel
rsync -a --delete --exclude target --exclude node_modules --exclude .git --exclude dist --exclude 'frontend/dist' /src/ /opt/dockpanel/
find /opt/dockpanel/scripts -name '*.sh' -exec sed -i 's/\r$//' {} +
VER="v$(grep -m1 '^version' /src/panel/agent/Cargo.toml | cut -d'"' -f2)"
echo "安装原版 $VER（下载编译好的程序，需要能访问 GitHub）…"
[ "${DPPLUS_MIRROR:-}" = cn ] && export DOWNLOAD_URL=https://mirrors.aliyun.com/docker-ce
DOCKPANEL_GITHUB_REPO=ovexro/dockpanel INSTALL_FROM_RELEASE=1 DOCKPANEL_VERSION="$VER" TERM=dumb bash /opt/dockpanel/scripts/setup.sh </dev/null
systemctl is-active dockpanel-agent dockpanel-api
