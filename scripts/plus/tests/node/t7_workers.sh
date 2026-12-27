#!/bin/bash
# Workers：安装运行时、部署、经 nginx 访问、KV、变量、定时、失败回滚、版本回滚、Cloudflare 失败路径、删除。
. "$(dirname "$0")/../lib.sh"
W=labhello; H=worker.dockpanel.test
body() { python3 - "$@" <<'PY'
import json, sys
code, extra = sys.argv[1], json.loads(sys.argv[2])
d = {"domains": ["worker.dockpanel.test"], "code": code, "kv": ["CACHE"], "vars": {"GREETING": "你好"}}
d.update(extra); print(json.dumps(d))
PY
}
V1='export default { async fetch(req, env) { const n = Number(await env.CACHE.get("n") || 0) + 1; await env.CACHE.put("n", String(n)); const u = new URL(req.url); return Response.json({ v: 1, n, greet: env.GREETING, host: u.host, path: u.pathname, ip: req.headers.get("CF-Connecting-IP") }); }, async scheduled(ev, env) { await env.CACHE.put("cron", ev.cron); console.log("cron ran", ev.cron); } };'
echo "[1] 运行时"
R=$(TMO=3000 ag POST /plus/workers-runtime/install); has "安装/启动运行时" "$R" '"ok":true'
has "列表显示就绪" "$(ag GET /plus/workers)" '"ready":true'
echo "[2] 部署并访问"
R=$(TMO=300 agp /plus/workers/$W "$(body "$V1" '{"crons":["*/5 * * * *"]}')"); has "部署" "$R" '"ok":true'
C=$(web $H /a/b?x=1); has "经 nginx 访问 200" "$C" 200
O=$(cat $WORK/web.out); has "看到原始域名与路径" "$O" '"host":"worker.dockpanel.test","path":"/a/b"'
has "环境变量" "$O" '"greet":"你好"'; has "KV 计数 1" "$O" '"n":1'
hasnt "客户端 IP 不是回环" "$O" '"ip":"127.0.0.1"'
C=$(web $H /); has "KV 计数递增" "$(cat $WORK/web.out)" '"n":2'
has "列表状态 running" "$(ag GET /plus/workers)" '"state":"running"'
for f in manifest.json workers/$W/current/index.js state logs; do runuser -u www-data -- ls /var/lib/dockpanel/plus/workers/$f >/dev/null 2>&1 && bad "别的账号碰不到 $f" || ok "别的账号碰不到 $f"; done
echo "[3] 定时触发与日志"
has "手动触发" "$(TMO=180 ag POST /plus/workers/$W/trigger '{}')" '"outcome":"ok"'
has "日志里有输出" "$(ag GET /plus/workers/$W/logs)" 'cron ran'
echo "[4] 坏代码不会上线"
R=$(TMO=300 agp /plus/workers/$W "$(body 'export default { fetch( { return 1 } }' '{}')"); has "语法错误被拒 422" "$R" '422'
has "报错里带原因" "$R" '部署失败'
C=$(web $H /); has "线上仍是旧版本" "$(cat $WORK/web.out)" '"v":1'
has "版本号没有前进" "$(ag GET /plus/workers)" '"version":1'
echo "[5] 新版本与回滚"
V2=${V1/v: 1/v: 2}
R=$(TMO=300 agp /plus/workers/$W "$(body "$V2" '{}')"); has "部署 v2" "$R" '"version":2'
C=$(web $H /); has "线上是 v2 且 KV 数据保留" "$(cat $WORK/web.out)" '"v":2,"n":4'
R=$(TMO=300 ag POST /plus/workers/$W/rollback/1); has "回滚" "$R" '"ok":true'; sleep 1
C=$(web $H /); has "回到 v1 的代码" "$(cat $WORK/web.out)" '"v":1'
echo "[6] 校验与 Cloudflare 失败路径"
has "非法名称被拒" "$(agp /plus/workers/Bad_Name '{"code":"x"}')" '400'
has "缺少凭据被拒" "$(ag POST /plus/workers/$W/cloudflare '{}')" 'API 令牌'
has "有 KV 但没给 ID 被拒" "$(ag POST /plus/workers/$W/cloudflare '{"api_token":"x_invalid_token_for_test","account_id":"0000"}')" '资源 ID'
R=$(TMO=900 ag POST /plus/workers/$W/cloudflare '{"api_token":"x_invalid_token_for_test","account_id":"0000","options":{"kv":[{"binding":"CACHE","id":"0"}]}}')
has "假令牌得到 Cloudflare 的报错" "$R" '422'; hasnt "报错里没有令牌" "$R" 'x_invalid_token_for_test'
echo "[7] 运行时重启后数据还在"
docker restart dpplus-workers >/dev/null; for i in $(seq 30); do sleep 1; web $H / >/dev/null; grep -q '"v":1' $WORK/web.out && break; done
has "重启后仍可访问且 KV 保留" "$(cat $WORK/web.out)" '"v":1,"n":6'
echo "[8] 删除"
has "删除" "$(ag DELETE /plus/workers/$W)" '"ok":true'; sleep 1
[ ! -e /etc/nginx/conf.d/dpplus-worker-$W.conf ] && [ ! -e /var/lib/dockpanel/plus/workers/workers/$W ] && [ ! -e /var/lib/dockpanel/plus/workers/state/$W ] && ok "配置、代码、数据已清理" || bad "配置、代码、数据已清理"
hasnt "列表已无" "$(ag GET /plus/workers)" "\"name\":\"$W\""
nginx -t 2>/dev/null && ok "nginx 健康" || bad "nginx 健康"
summary
