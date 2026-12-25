#!/bin/bash
# 在节点容器里运行：把编译好的程序换到面板上。用法：deploy.sh agent|api|web|all
# 第一次替换前会把原版留一份 .orig。
set -euo pipefail
what="${1:-all}"
put() { # 产物名 目标路径 服务名
  local src="/dpplus-work/target/debug/$1"
  [ -f "$src" ] || { echo "还没有编译出 $1，先运行 build"; exit 1; }
  [ -f "$2.orig" ] || cp -a "$2" "$2.orig"
  install -m 755 "$src" "$2.new" && mv -f "$2.new" "$2"
  systemctl restart "$3"; sleep 2; echo "$3: $(systemctl is-active "$3")"
}
case "$what" in agent|all) put dockpanel-agent /usr/local/bin/dockpanel-agent dockpanel-agent ;; esac
case "$what" in api|all) put dockpanel-api /usr/local/bin/dockpanel-api dockpanel-api ;; esac
case "$what" in web|all)
  [ -f /dpplus-web/frontend/dist/index.html ] || { echo "还没有打包前端，先运行 build web"; exit 1; }
  [ -d /opt/dockpanel/frontend/dist.orig ] || cp -a /opt/dockpanel/frontend/dist /opt/dockpanel/frontend/dist.orig
  rsync -a --delete /dpplus-web/frontend/dist/ /opt/dockpanel/frontend/dist/; echo "前端：已更新" ;;
esac
