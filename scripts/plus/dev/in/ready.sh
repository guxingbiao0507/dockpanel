#!/bin/bash
# 在节点容器里运行：跑测试前的一次性准备。做过了就什么都不做。
set -euo pipefail
T=/src/scripts/plus/tests
bash /src/scripts/plus/dev/in/admin.sh >/dev/null
[ -f /root/.dpplus-tests/.node-ready ] && exit 0
bash $T/setup-node.sh
# 面板建数据库时只等代理程序 60 秒；第一次要现拉镜像，常常来不及。先拉好。
docker pull -q mariadb:11 >/dev/null 2>&1 || echo "提示：没能预先拉取 mariadb:11，第一次建数据库的测试可能超时，重跑一次即可。"
touch /root/.dpplus-tests/.node-ready
