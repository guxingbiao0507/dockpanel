#!/bin/bash
# 负载均衡与 CDN：分发、健康检查摘除/恢复、缓存命中、按 URL 与全量清缓存、统计、删除。
. "$(dirname "$0")/../lib.sh"
W=$WORK/edge; mkdir -p $W/a $W/b; echo A > $W/a/index.html; echo B > $W/b/index.html; echo imgA > $W/a/x.jpg; echo imgB > $W/b/x.jpg
(cd $W/a && exec python3 -m http.server 18801 --bind 127.0.0.1 >/dev/null 2>&1) & PA=$!
(cd $W/b && exec python3 -m http.server 18802 --bind 127.0.0.1 >/dev/null 2>&1) & PB=$!
# HTTPS 源站，握手里没有域名就断开；另有几个连得上但永远不回答的地址
openssl req -x509 -newkey rsa:2048 -nodes -days 2 -subj /CN=origin.dockpanel.test -keyout $W/k.pem -out $W/c.pem 2>/dev/null
python3 - $W <<'PY' >/dev/null 2>&1 &
import http.server, socket, ssl, sys
hang = []
for p in range(18811, 18815):
    s = socket.socket(); s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1); s.bind(('127.0.0.1', p)); s.listen(200); hang.append(s)
x = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER); x.load_cert_chain(sys.argv[1] + '/c.pem', sys.argv[1] + '/k.pem')
x.sni_callback = lambda sock, name, ctx: None if name == 'origin.dockpanel.test' else ssl.ALERT_DESCRIPTION_UNRECOGNIZED_NAME
class H(http.server.BaseHTTPRequestHandler):
    def do_GET(self): self.send_response(200); self.end_headers(); self.wfile.write(b'TLS\n')
srv = http.server.ThreadingHTTPServer(('127.0.0.1', 18843), H); srv.socket = x.wrap_socket(srv.socket, server_side=True, do_handshake_on_connect=False); srv.serve_forever()
PY
PT=$!
trap 'kill $PA $PB $PT 2>/dev/null' EXIT; sleep 1
SLOW=labedge0003; TLS=labedge0004; REAL=labedge0005
LB=labedge0001; CDN=labedge0002; H=lb.dockpanel.test; C=cdn.dockpanel.test
hit() { for i in $(seq 1 $2); do curl -s -m 5 -H "Host: $1" http://$IP/ ; done | sort | uniq -c | tr -s ' \n' ' '; }

echo "[1] 负载均衡"
R=$(agp /plus/edge/$LB "{\"name\":\"实验负载均衡\",\"kind\":\"lb\",\"domains\":[\"$H\"],\"backends\":[{\"addr\":\"127.0.0.1:18801\",\"weight\":1},{\"addr\":\"127.0.0.1:18802\",\"weight\":1}],\"health\":{\"enabled\":true,\"path\":\"/\",\"interval_secs\":2,\"timeout_secs\":2,\"fails\":2}}"); has "创建" "$R" '"ok":true'
O=$(hit $H 20); has "两个后端都收到请求" "$O" 'A'; has "两个后端都收到请求(2)" "$O" 'B'
R=$(ag PUT /plus/edge/labedge0009 "{\"domains\":[\"x.dockpanel.test\"],\"backends\":[{\"addr\":\"127.0.0.1:1; } evil\"}]}"); has "恶意后端地址被拒" "$R" 400
echo "[2] 健康检查：停掉一个后端"
# 先放一个四个后端都要等满 20 秒才超时的站点：别的站点的检查不能被它拖住
ag PUT /plus/edge/$SLOW '{"name":"慢","domains":["slow.dockpanel.test"],"backends":[{"addr":"127.0.0.1:18811"},{"addr":"127.0.0.1:18812"},{"addr":"127.0.0.1:18813"},{"addr":"127.0.0.1:18814"}],"health":{"enabled":true,"path":"/","interval_secs":2,"timeout_secs":20,"fails":1}}' >/dev/null
R=$(ag PUT /plus/edge/$TLS '{"name":"HTTPS 源站","domains":["tls.dockpanel.test"],"scheme":"https","host_header":"origin.dockpanel.test","backends":[{"addr":"127.0.0.1:18843"}],"health":{"enabled":true,"path":"/","interval_secs":2,"timeout_secs":5,"fails":1}}'); has "建 HTTPS 源站" "$R" '"ok":true'; sleep 5
kill $PB; sleep 9
has "配置已标记 down" "$(cat /etc/nginx/conf.d/dpplus-edge-$LB.conf)" '127.0.0.1:18802 weight=1 max_fails=3 fail_timeout=10s down;'
O=$(hit $H 12); has "请求全部落到存活后端" "$O" '12 A'
probe() { ag GET /plus/edge | head -1 | python3 -c "import sys,json; e=[x for x in json.load(sys.stdin)['edges'] if x['id']=='$1'][0]; print(sorted((k, v['down'], v['last_error']) for k, v in e['health'].items()))"; }
has "HTTPS 源站按域名握手，检查正常" "$(probe $TLS)" "('127.0.0.1:18843', False, '')"
web tls.dockpanel.test / >/dev/null; has "HTTPS 源站能访问" "$(cat $WORK/web.out)" TLS
sleep 14; has "一个站点的后端是同时检查的" "$(probe $SLOW)" "('127.0.0.1:18814', True, '超时')"; ag DELETE /plus/edge/$SLOW >/dev/null; ag DELETE /plus/edge/$TLS >/dev/null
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
agp /plus/edge/$CDN "{\"name\":\"实验CDN\",\"kind\":\"cdn\",\"domains\":[\"$C\"],\"backends\":[{\"addr\":\"127.0.0.1:18801\"}],\"health\":{\"enabled\":false},\"cache\":{\"enabled\":true,\"default_minutes\":10,\"rules\":[{\"exts\":[\"jpg\"],\"minutes\":60}]}}" >/dev/null
st() { curl -s -m 5 -o /dev/null -D - "$@" -H "Host: $C" | tr -d '\r' | grep -i x-cache-status; }
U=http://$IP; st -H 'Authorization: Bearer x' $U/?a >/dev/null; has "带 Authorization 的回答没有存下来" "$(st $U/?a)" MISS; has "之后普通访客照常命中" "$(st $U/?a)" HIT
has "带 Authorization 不给缓存" "$(st -H 'Authorization: Bearer x' $U/?a)" BYPASS
for c in 'PHPSESSID=abc' '_ga=1; wordpress_logged_in_x=1' 'connect.sid=s'; do has "登录状态的页面不走缓存（${c%%=*}）" "$(st -b "$c" $U/?a)" BYPASS; done
has "只有统计用的 Cookie 照常命中" "$(st -b '_ga=GA1.2.3; _gid=GA1; theme=login' $U/?a)" HIT
st $U/x.jpg >/dev/null; has "图片不受登录状态影响" "$(st -b 'PHPSESSID=abc' $U/x.jpg)" HIT; has "图片带 Authorization 也不给缓存" "$(st -H 'Authorization: x' $U/x.jpg)" BYPASS
D2=/var/lib/dockpanel/plus/cache/edge_$CDN; [ -d $D2 ] && ok "缓存目录在用" || bad "缓存目录在用"
agp /plus/edge/$CDN "{\"name\":\"实验CDN\",\"kind\":\"cdn\",\"domains\":[\"$C\"],\"backends\":[{\"addr\":\"127.0.0.1:18801\"}],\"health\":{\"enabled\":false}}" >/dev/null

echo "[*] 强制缓存与压缩、HTTP/2"
python3 - <<'PY' >/dev/null 2>&1 &
import gzip, http.server
class H(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        b = b'plain text ' * 60; z = 'gzip' in (self.headers.get('Accept-Encoding') or '')
        if z: b = gzip.compress(b)
        self.send_response(200); self.send_header('Vary', 'Accept-Encoding, Cookie'); self.send_header('Cache-Control', 'private')
        if z: self.send_header('Content-Encoding', 'gzip')
        self.send_header('Content-Length', str(len(b))); self.end_headers(); self.wfile.write(b)
http.server.ThreadingHTTPServer(('127.0.0.1', 18804), H).serve_forever()
PY
PZ=$!; sleep 1; F=labedge0006; FD=force.dockpanel.test
R=$(agp /plus/edge/$F "$(python3 - $W $FD <<'PY'
import json, sys
c, k = (open(sys.argv[1] + f).read() for f in ('/c.pem', '/k.pem'))
print(json.dumps({"name": "强制缓存", "kind": "cdn", "domains": [sys.argv[2]], "backends": [{"addr": "localhost:18804"}], "ssl_cert": c, "ssl_key": k, "health": {"enabled": False}, "cache": {"enabled": True, "default_minutes": 10, "force": True}}))
PY
)"); has "建强制缓存站点" "$R" '"ok":true'
z() { curl -s -m 5 -o $W/z.out -D - "$@" -H "Host: $FD" $U/z | tr -d '\r'; }
z -H 'Accept-Encoding: gzip, br' >/dev/null; has "支持压缩的访客命中压缩版" "$(z -H 'Accept-Encoding: gzip')" 'Content-Encoding: gzip'
O=$(z); hasnt "不支持压缩的访客拿到原文" "$O" 'Content-Encoding'; has "内容可读" "$(head -c 40 $W/z.out | tr -d '\0')" 'plain text'; has "同样会缓存" "$(z)" 'X-Cache-Status: HIT'
has "按 URL 清除时两份一起清" "$(ag POST /plus/edge/$F/purge "{\"urls\":[\"http://$FD/z\"]}")" '"removed":2'
if nginx -V 2>&1 | grep -q http_v2_module; then has "HTTPS 用上了 HTTP/2" "$(curl -sk -m 5 -o /dev/null -w 'v=%{http_version}' --http2 --resolve $FD:443:$IP https://$FD/z)" 'v=2'; fi
has "面板的定时查询不数缓存" "$(ag GET '/plus/edge?brief=1')" '"cache_bytes":null'; hasnt "页面查询时给出大小" "$(ag GET /plus/edge)" '"cache_bytes":null'

echo "[*] 后端是域名"
GONE=gone$RANDOM$RANDOM.invalid   # 每次换一个：地址表会记住上次的
FC=/etc/nginx/conf.d/dpplus-edge-$F.conf; has "nginx 只拿到地址" "$(cat $FC)" 'server 127.0.0.1:18804 '; hasnt "没有域名" "$(cat $FC)" 'server localhost'
has "解析不了的后端不接受" "$(ag PUT /plus/edge/labedge0007 '{"name":"x","domains":["gone.dockpanel.test"],"backends":[{"addr":"'$GONE':18804"}],"health":{"enabled":false}}')" 'host not found'
# 地址变了、重启时解析不了：用代理程序自己记下的地址来模拟
NF=/var/lib/dockpanel/plus/names.json; systemctl stop dockpanel-agent; cp $NF $W/names.json
python3 - $NF $GONE <<'PY'
import json, sys, time
now = int(time.time()); j = json.load(open(sys.argv[1])); j['localhost'] = {'127.0.0.9': 1}; j[sys.argv[2]] = {'127.0.0.1': now}; j['far.invalid'] = {'192.0.2.1': now}; json.dump(j, open(sys.argv[1], 'w'))
PY
sed -i 's/server 127.0.0.1:18804 /server 127.0.0.9:18804 /' $FC; systemctl start dockpanel-agent
for i in $(seq 1 40); do sleep 1; grep -q 'server 127.0.0.1:18804 ' $FC && break; done
has "地址变了会自动跟上" "$(cat $FC)" 'server 127.0.0.1:18804 '; hasnt "旧地址不再使用" "$(cat $FC)" '127.0.0.9'
R=$(agp /plus/edge/labedge0007 '{"name":"x","domains":["gone.dockpanel.test"],"backends":[{"addr":"'$GONE':18804"}],"health":{"enabled":true,"interval_secs":2,"fails":1}}'); has "一时解析不了时用上次的地址" "$R" '"ok":true'
sleep 5; [ "$(curl -s -m 5 -o /dev/null -w '%{http_code}' -H 'Host: gone.dockpanel.test' $U/)" = 200 ] && ok "照常服务，健康检查也不误判" || bad "照常服务，健康检查也不误判"; hasnt "没有被摘除" "$(cat /etc/nginx/conf.d/dpplus-edge-labedge0007.conf)" ' down;'
agp /plus/edge/labedge0008 '{"name":"y","domains":["far.dockpanel.test"],"backends":[{"addr":"far.invalid:80"}],"health":{"enabled":false}}' >/dev/null
has "解析不了时仍说得出从哪个地址去源站" "$(ag GET /plus/realip | grep -o '"sources":[^]]*')" "\"$IP\""; ag DELETE /plus/edge/labedge0008 >/dev/null
nginx -t 2>/dev/null && ok "nginx 健康（域名后端）" || bad "nginx 健康（域名后端）"
ag DELETE /plus/edge/labedge0007 >/dev/null; ag DELETE /plus/edge/$F >/dev/null; kill $PZ

echo "[4] 经自己的节点访问时的访客地址"
S=lab.dockpanel.test; from() { curl -s -m 5 -o /dev/null -w '%{http_code}' --interface $1 -H "Host: $2" "${@:3}" $U/; }
agp /plus/vhost/$S '{"waf":{"enabled":true,"ip_black":["127.0.0.2"]}}' >/dev/null
agp /plus/edge/$REAL "{\"name\":\"前置\",\"domains\":[\"front.dockpanel.test\"],\"host_header\":\"$S\",\"backends\":[{\"addr\":\"$IP:80\"}],\"health\":{\"enabled\":false}}" >/dev/null
has "报告自己用哪个地址访问源站" "$(ag GET /plus/realip)" "\"sources\":[\"$IP\"]"
agp /plus/realip '{"trusted":[]}' >/dev/null; has "没有信任节点时，站点只看到节点的地址" "$(from 127.0.0.2 front.dockpanel.test)" 200
has "下发节点地址" "$(agp /plus/realip "{\"trusted\":[\"$IP\"]}")" '"ok":true'
has "站点防火墙按访客地址拦截" "$(from 127.0.0.2 front.dockpanel.test)" 403; has "别的访客不受影响" "$(from 127.0.0.3 front.dockpanel.test)" 200
has "经节点时伪造的地址不算数" "$(from 127.0.0.2 front.dockpanel.test -H 'X-Real-IP: 127.0.0.3' -H 'X-Forwarded-For: 127.0.0.3')" 403
has "直接访问时伪造的地址不算数" "$(from 127.0.0.2 $S -H 'X-Real-IP: 127.0.0.3')" 403; has "也冒充不了别人" "$(from 127.0.0.3 $S -H 'X-Real-IP: 127.0.0.2')" 200
has "不接受网段" "$(ag PUT /plus/realip '{"trusted":["0.0.0.0/0"]}')" 400
echo 'real_ip_header X-Forwarded-For;' > /etc/nginx/conf.d/00-dpplus-test.conf; R=$(ag PUT /plus/realip "{\"trusted\":[\"$IP\",\"198.51.100.9\"]}"); rm -f /etc/nginx/conf.d/00-dpplus-test.conf
has "服务器自己设过真实 IP 时不去争" "$R" 422; nginx -t 2>/dev/null && ok "nginx 健康（真实 IP）" || bad "nginx 健康（真实 IP）"
agp /plus/realip '{"trusted":[]}' >/dev/null; [ ! -e /etc/nginx/conf.d/dpplus-realip.conf ] && ok "清空后文件移除" || bad "清空后文件移除"
ag DELETE /plus/edge/$REAL >/dev/null; agp /plus/vhost/$S '{}' >/dev/null
[ ! -d $D2 ] && ok "关掉缓存后目录被清掉" || { sleep 8; [ ! -d $D2 ] && ok "关掉缓存后目录被清掉" || bad "关掉缓存后目录被清掉"; }
echo "[5] 删除"
has "删 LB" "$(ag DELETE /plus/edge/$LB)" '"ok":true'; has "删 CDN" "$(ag DELETE /plus/edge/$CDN)" '"ok":true'
[ -z "$(ls /etc/nginx/conf.d/ | grep dpplus-edge)" ] && ok "配置已清理" || bad "配置已清理"
nginx -t 2>/dev/null && ok "nginx 健康" || bad "nginx 健康"
rm -rf $W
summary
