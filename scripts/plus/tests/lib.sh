# Plus 节点测试的公共辅助，由每个测试套件 source。ag METHOD PATH [JSON]  → 打印 "HTTP状态 响应体"
# 这些测试会改 nginx 配置、建站点、起容器、挂载目录，只能在专门用来测试的节点上运行。
if [ ! -e /etc/dockpanel/plus/test-node ]; then
  echo "拒绝运行：这台机器没有标记为测试节点。确认它不是生产环境后执行 touch /etc/dockpanel/plus/test-node" >&2; exit 2
fi
HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
WORK=${DPPLUS_WORK:-/root/.dpplus-tests}; mkdir -p "$WORK"
# 下面几行在调用方开了 set -e / pipefail 时也不能中途退出
TOKEN=$(grep '^AGENT_TOKEN=' /etc/dockpanel/api.env 2>/dev/null | cut -d= -f2- || true)
[ -n "$TOKEN" ] || TOKEN=$(cat /etc/dockpanel/agent.token 2>/dev/null || true)
[ -n "$TOKEN" ] || { echo "找不到代理程序的令牌（/etc/dockpanel/api.env 或 agent.token）" >&2; exit 2; }
ag() { local m=$1 p=$2 b=${3:-}; if [ -n "$b" ]; then curl -s -m ${TMO:-120} --unix-socket /run/dockpanel/agent.sock -X "$m" -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' -d "$b" -w '\n%{http_code}' "http://agent$p"; else curl -s -m ${TMO:-120} --unix-socket /run/dockpanel/agent.sock -X "$m" -H "Authorization: Bearer $TOKEN" -w '\n%{http_code}' "http://agent$p"; fi; echo; }
# nginx 重载是异步的：旧 worker 还会接一小会儿请求，所以改完配置等 1 秒再测
agp() { ag PUT "$1" "$2"; sleep 1; }
PASS=0; FAIL=0
ok() { PASS=$((PASS+1)); echo "  PASS  $1"; }
bad() { FAIL=$((FAIL+1)); echo "  FAIL  $1"; [ -n "${2:-}" ] && echo "        $2" | head -c 600 && echo; }
# expect NAME STRING SUBSTR
has() { if printf '%s' "$2" | grep -qF -- "$3"; then ok "$1"; else bad "$1" "want [$3] got: $(printf '%s' "$2" | tail -c 400)"; fi; }
hasnt() { if printf '%s' "$2" | grep -qF -- "$3"; then bad "$1" "unexpected [$3]"; else ok "$1"; fi; }
# 面板生成的站点监听本机的主网卡地址，不一定监听 127.0.0.1：从现有站点配置里取
IP=$(grep -rhoP 'listen \K[0-9.]+(?=:80;)' /etc/nginx/sites-enabled/ 2>/dev/null | head -1 || true)
IP=${IP:-127.0.0.1}
web() { curl -s -m 20 -o "$WORK/web.out" -w '%{http_code}' -H "Host: $1" "${@:3}" "http://$IP$2"; }
summary() { echo; echo "== $PASS passed, $FAIL failed"; [ $FAIL -eq 0 ]; }
