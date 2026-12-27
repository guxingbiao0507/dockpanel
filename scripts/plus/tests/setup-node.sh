#!/bin/bash
# 把一台“用完就丢”的 Ubuntu 24.04 机器准备成 Plus 的测试节点：装依赖、启动代理程序、建两个测试站点。
# CI 用它；也可以在一次性的虚拟机或容器里手动执行。不要在有真实站点的服务器上运行。
#
# 用法（root）：DPPLUS_AGENT_BIN=/path/to/dockpanel-agent bash setup-node.sh
# 机器上已经有运行中的代理程序（按官方脚本装好的节点）时，不需要 DPPLUS_AGENT_BIN。
set -euo pipefail
[ "$(id -u)" = 0 ] || { echo "需要 root"; exit 1; }
HERE=$(cd "$(dirname "$0")" && pwd)
export DEBIAN_FRONTEND=noninteractive

echo "[1] 依赖"
apt-get update -qq
apt-get install -y -qq nginx php8.3-fpm php8.3-cli python3-pyftpdlib curl zip unzip >/dev/null
systemctl enable --now nginx php8.3-fpm >/dev/null 2>&1
mkdir -p /etc/dockpanel/plus /var/lib/dockpanel/git /var/backups/dockpanel /var/www
# 安装脚本会写的那份 nginx 基础配置
[ -e /etc/nginx/conf.d/00-dockpanel-hardening.conf ] || printf 'server_tokens off;\nfastcgi_hide_header X-Powered-By;\nproxy_hide_header X-Powered-By;\n' > /etc/nginx/conf.d/00-dockpanel-hardening.conf
nginx -t 2>&1 | tail -1 && systemctl reload nginx

echo "[2] 代理程序"
if ! curl -s -m 3 --unix-socket /run/dockpanel/agent.sock http://agent/health >/dev/null 2>&1; then
  : "${DPPLUS_AGENT_BIN:?没有运行中的代理程序，需要用 DPPLUS_AGENT_BIN 指定编译好的 dockpanel-agent}"
  install -m 755 "$DPPLUS_AGENT_BIN" /usr/local/bin/dockpanel-agent
  # 不带安装脚本的沙箱，足够测试用。要写成正式的服务文件，不能用 systemd-run：
  # 临时单元一停就消失，p9_ops 模拟节点离线后就再也启动不了它。
  printf '[Service]\nRuntimeDirectory=dockpanel\nRuntimeDirectoryPreserve=yes\nEnvironment=RUST_LOG=info\nExecStart=/usr/local/bin/dockpanel-agent\n' > /etc/systemd/system/dockpanel-agent.service
  systemctl daemon-reload && systemctl start dockpanel-agent
  for i in $(seq 1 30); do [ -S /run/dockpanel/agent.sock ] && break; sleep 1; done
  [ -S /run/dockpanel/agent.sock ] || { echo "代理程序没有启动："; journalctl -u dockpanel-agent --no-pager | tail -30; exit 1; }
fi

# 到这一步才标记：之后的测试脚本只在有这个标记的机器上运行
touch /etc/dockpanel/plus/test-node
. "$HERE/lib.sh"

echo "[3] 测试站点"
site() { # 域名 请求体
  if ag GET "/nginx/sites/$1" | grep -q '"config_exists":true' || false; then echo "  $1 已存在"; return; fi
  R=$(ag PUT "/nginx/sites/$1?new_site=true" "$2"); echo "  $1 → $(printf '%s' "$R" | tail -1)"
  printf '%s' "$R" | tail -1 | grep -q '^20' || { printf '%s\n' "$R" | head -c 800; journalctl -u dockpanel-agent --no-pager | tail -20; exit 1; }
}
site lab.dockpanel.test '{"runtime":"static"}'
site php83.dockpanel.test '{"runtime":"php","php_socket":"unix:/run/php/php8.3-fpm.sock"}'
mkdir -p /var/www/lab.dockpanel.test/public /var/www/php83.dockpanel.test/public
# 面板建站时会给每个站点一个专用的系统账号做属主；这里没有面板，自己建一个。
# 旧版 PHP 以站点属主的身份运行，拒绝属主是 root 的站点。
id dpsite >/dev/null 2>&1 || useradd --system --no-create-home --shell /usr/sbin/nologin dpsite
[ "$(stat -c %U /var/www/php83.dockpanel.test)" != root ] || chown -R dpsite:www-data /var/www/php83.dockpanel.test
[ -s /var/www/lab.dockpanel.test/public/index.html ] || echo "lab static site" > /var/www/lab.dockpanel.test/public/index.html
IP=$(grep -rhoP 'listen \K[0-9.]+(?=:80;)' /etc/nginx/sites-enabled/ 2>/dev/null | head -1 || true); IP=${IP:-127.0.0.1}
echo "  站点监听地址：$IP"
curl -s -m 10 -o /dev/null -w '  lab.dockpanel.test → HTTP %{http_code}\n' -H 'Host: lab.dockpanel.test' "http://$IP/"
echo "准备完成。运行测试：bash $HERE/run-node.sh"
