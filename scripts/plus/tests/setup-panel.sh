#!/bin/bash
# 在已经用 setup-node.sh 准备好的测试节点上再起一套面板后端（PostgreSQL 容器 + dockpanel-api），给面板级测试用。
# 节点上已经有面板在 127.0.0.1:3080 响应时什么都不做。不要在有真实站点的服务器上运行。
#
# 用法（root）：DPPLUS_API_BIN=/path/to/dockpanel-api bash setup-panel.sh
set -euo pipefail
[ "$(id -u)" = 0 ] || { echo "需要 root"; exit 1; }
HERE=$(cd "$(dirname "$0")" && pwd)
. "$HERE/lib.sh"
up() { curl -s -m 5 -o /dev/null -w '%{http_code}' http://127.0.0.1:3080/api/auth/setup-status 2>/dev/null || true; }
if [ "$(up)" = 200 ]; then echo "面板已经在运行，不需要准备"; exit 0; fi
: "${DPPLUS_API_BIN:?没有运行中的面板，需要用 DPPLUS_API_BIN 指定编译好的 dockpanel-api}"
[ ! -e /etc/dockpanel/api.env ] || { echo "/etc/dockpanel/api.env 已存在但面板没有响应，不覆盖；请先查明原因"; exit 1; }
command -v docker >/dev/null || { echo "需要 docker（面板的数据库和站点数据库都跑在容器里）"; exit 1; }

echo "[1] PostgreSQL"
PG=$(head -c 18 /dev/urandom | od -An -tx1 | tr -d ' \n')
docker run -d --name dpplus-test-postgres -e POSTGRES_USER=dockpanel -e POSTGRES_PASSWORD="$PG" -e POSTGRES_DB=dockpanel \
  -p 127.0.0.1:5450:5432 postgres:16-alpine >/dev/null
# 镜像初始化时会先起一个只听本地套接字的临时实例、建完库再关掉重启：走套接字检查会撞上
# 这个临时实例。所以走 TCP 检查（临时实例不听 TCP），并且要连续两次成功才算起来。
pg_ok() { docker exec dpplus-test-postgres pg_isready -h 127.0.0.1 -U dockpanel -q 2>/dev/null; }
ready=0
for i in $(seq 1 60); do
  if pg_ok; then ready=$((ready + 1)); [ "$ready" -ge 2 ] && break; else ready=0; fi
  sleep 1
done
[ "$ready" -ge 2 ] || { echo "PostgreSQL 没有起来"; docker logs dpplus-test-postgres 2>&1 | tail -20; exit 1; }

echo "[2] 面板后端"
[ -n "$TOKEN" ] || { echo "读不到代理程序的令牌"; exit 1; }
( umask 077; cat > /etc/dockpanel/api.env <<ENV
DATABASE_URL=postgres://dockpanel:$PG@127.0.0.1:5450/dockpanel
JWT_SECRET=$(head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n')
AGENT_SOCKET=/run/dockpanel/agent.sock
AGENT_TOKEN=$TOKEN
LISTEN_ADDR=127.0.0.1:3080
ENV
)
install -m 755 "$DPPLUS_API_BIN" /usr/local/bin/dockpanel-api
systemd-run --quiet --unit dockpanel-api --property=EnvironmentFile=/etc/dockpanel/api.env --setenv=RUST_LOG=info /usr/local/bin/dockpanel-api
for i in $(seq 1 60); do [ "$(up)" = 200 ] && break; sleep 1; done
[ "$(up)" = 200 ] || { echo "面板后端没有启动："; journalctl -u dockpanel-api --no-pager | tail -40; exit 1; }
echo "准备完成。运行测试：bash $HERE/run-panel.sh"
