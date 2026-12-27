#!/bin/bash
# 负载均衡与 CDN：分发、健康检查摘除/恢复、缓存命中、按 URL 与全量清缓存、统计、删除。
. "$(dirname "$0")/../lib.sh"
W=$WORK/edge; mkdir -p $W/a $W/b; echo A > $W/a/index.html; echo B > $W/b/index.html; echo imgA > $W/a/x.jpg; echo imgB > $W/b/x.jpg
(cd $W/a && exec python3 -m http.server 18801 --bind 127.0.0.1 >/dev/null 2>&1) & PA=$!
(cd $W/b && exec python3 -m http.server 18802 --bind 127.0.0.1 >/dev/null 2>&1) & PB=$!
trap 'kill $PA $PB 2>/dev/null' EXIT; sleep 1
LB=labedge0001; CDN=labedge0002; H=lb.dockpanel.test; C=cdn.dockpanel.test
hit() { for i in $(seq 1 $2); do curl -s -m 5 -H "Host: $1" http://$IP/ ; done | sort | uniq -c | tr -s ' \n' ' '; }

echo "[1] 负载均衡"
R=$(agp /plus/edge/$LB "{\"name\":\"实验负载均衡\",\"kind\":\"lb\",\"domains\":[\"$H\"],\"backends\":[{\"addr\":\"127.0.0.1:18801\",\"weight\":1},{\"addr\":\"127.0.0.1:18802\",\"weight\":1}],\"health\":{\"enabled\":true,\"path\":\"/\",\"interval_secs\":2,\"timeout_secs\":2,\"fails\":2}}"); has "创建" "$R" '"ok":true'
O=$(hit $H 20); has "两个后端都收到请求" "$O" 'A'; has "两个后端都收到请求(2)" "$O" 'B'
R=$(ag PUT /plus/edge/labedge0009 "{\"domains\":[\"x.dockpanel.test\"],\"backends\":[{\"addr\":\"127.0.0.1:1; } evil\"}]}"); has "恶意后端地址被拒" "$R" 400
echo "[2] 健康检查：停掉一个后端"
kill $PB; sleep 9
has "配置已标记 down" "$(cat /etc/nginx/conf.d/dpplus-edge-$LB.conf)" '127.0.0.1:18802 weight=1 max_fails=3 fail_timeout=10s down;'
O=$(hit $H 12); has "请求全部落到存活后端" "$O" '12 A'
has "状态接口显示故障原因" "$(ag GET /plus/edge)" '"down":true'
(cd $W/b && exec python3 -m http.server 18802 --bind 127.0.0.1 >/dev/null 2>&1) & PB=$!; sleep 8
hasnt "恢复后自动取消 down" "$(cat /etc/nginx/conf.d/dpplus-edge-$LB.conf)" ' down;'
O=$(hit $H 20); has "恢复后重新分发" "$O" 'B'
kill $PB; sleep 9; has "再次摘除" "$(cat /etc/nginx/conf.d/dpplus-edge-$LB.conf)" ' down;'
systemctl restart dockpanel-agent; for i in $(seq 1 30); do sleep 1; [ "$(ag GET /plus/edge | tail -1)" = 200 ] && break; done
(cd $W/b && exec python3 -m http.server 18802 --bind 127.0.0.1 >/dev/null 2>&1) & PB=$!; sleep 9
hasnt "代理程序重启期间恢复的后端也会放回来" "$(cat /etc/nginx/conf.d/dpplus-edge-$LB.conf)" ' down;'
O=$(hit $H 20); has "代理程序重启后重新分发" "$O" 'B'

echo "[3] CDN 缓存"
R=$(agp /plus/edge/$CDN "{\"name\":\"实验CDN\",\"kind\":\"cdn\",\"domains\":[\"$C\"],\"backends\":[{\"addr\":\"127.0.0.1:18801\"}],\"health\":{\"enabled\":false},\"cache\":{\"enabled\":true,\"default_minutes\":0,\"rules\":[{\"exts\":[\"jpg\",\"png\"],\"minutes\":60}]}}"); has "创建" "$R" '"ok":true'
hdr() { curl -s -m 5 -o $WORK/e.out -D - -H "Host: $C" "http://$IP$1" | tr -d '\r' | grep -i x-cache-status; }
has "首次 MISS" "$(hdr /x.jpg)" MISS; has "再次 HIT" "$(hdr /x.jpg)" HIT
echo changed > $W/a/x.jpg; hdr /x.jpg >/dev/null; has "缓存期内仍是旧内容" "$(cat $WORK/e.out)" imgA
hasnt "首页（未配置规则）不缓存" "$(curl -s -D - -o /dev/null -H "Host: $C" http://$IP/ )" 'X-Cache-Status: HIT'
R=$(ag POST /plus/edge/$CDN/purge "{\"urls\":[\"http://$C/x.jpg\"]}"); has "按 URL 清除 1 条" "$R" '"removed":1'
has "清除后回源" "$(hdr /x.jpg)" MISS; has "拿到新内容" "$(cat $WORK/e.out)" changed
hdr /x.jpg >/dev/null; R=$(ag POST /plus/edge/$CDN/purge '{}'); has "全量清除" "$R" '"removed":1'
R=$(ag GET /plus/edge/$CDN/stats); has "统计含命中数" "$R" '"hit":'; has "统计含请求数" "$R" '"requests":'
echo "[4] 删除"
has "删 LB" "$(ag DELETE /plus/edge/$LB)" '"ok":true'; has "删 CDN" "$(ag DELETE /plus/edge/$CDN)" '"ok":true'
[ -z "$(ls /etc/nginx/conf.d/ | grep dpplus-edge)" ] && ok "配置已清理" || bad "配置已清理"
nginx -t 2>/dev/null && ok "nginx 健康" || bad "nginx 健康"
rm -rf $W
summary
