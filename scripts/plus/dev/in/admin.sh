#!/bin/bash
# 在节点容器里运行：全新的面板先建一个测试管理员（密码随机生成，只存在节点里），并把节点标记为测试节点。
# 用法：admin.sh [show]   show 时把登录信息打印出来。
set -euo pipefail
mkdir -p /etc/dockpanel/plus /root/.dpplus-tests && touch /etc/dockpanel/plus/test-node
for i in $(seq 60); do curl -s -m 3 -o /dev/null http://127.0.0.1:3080/api/auth/setup-status && break; sleep 1; done
F=/root/.dpplus-tests/panel-admin.env
if [ ! -f "$F" ] && [ "$(curl -s -m 5 http://127.0.0.1:3080/api/auth/setup-status | grep -c '"needs_setup":true')" = 0 ]; then
  echo "这个面板已经有管理员了，但节点里没有记录它的登录信息；用你自己建的账号登录。"; exit 0
fi
( cd /src/scripts/plus/tests/panel && python3 -c 'import lib; lib.login()' )
if [ "${1:-}" = show ]; then echo "邮箱：$(grep '^DP_EMAIL=' "$F" | cut -d= -f2-)"; echo "密码：$(grep '^DP_PASSWORD=' "$F" | cut -d= -f2-)"; fi
