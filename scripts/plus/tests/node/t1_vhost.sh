#!/bin/bash
# 站点增强：伪静态、PATH_INFO、反向代理、防火墙、回滚。站点 php83.dockpanel.test
. "$(dirname "$0")/../lib.sh"
D=php83.dockpanel.test; CONF=/etc/nginx/sites-enabled/$D.conf; ROOT=/var/www/$D/public
cp -a $CONF $WORK/$D.conf.before
OWNER=$(stat -c %U:%G /var/www/$D)
cat > $ROOT/index.php <<'P'
<?php header('Content-Type: text/plain');
echo "V=".PHP_VERSION."\nS=".($_GET['s']??'')."\nPI=".($_SERVER['PATH_INFO']??'')."\nSN=".$_SERVER['SCRIPT_NAME']."\nHOST=".$_SERVER['HTTP_HOST']."\n";
P
mkdir -p $ROOT/uploads && echo '<?php echo "EVIL";' > $ROOT/uploads/x.php && echo img > $ROOT/a.jpg
chown -R $OWNER $ROOT

echo "[1] info + 读取"
has "plus info" "$(ag GET /plus/info)" '"plus":"0.1.0"'
R=$(ag GET /plus/vhost/$D); has "读取站点（未配置）" "$R" '"exists":false'; has "模板识别到 PHP socket" "$R" 'php8.3-fpm'

echo "[2] ThinkPHP 伪静态 + PATH_INFO"
BODY=$(python3 - <<'P'
import json
print(json.dumps({"rewrite":"location / {\n    if (!-e $request_filename) {\n        rewrite ^(.*)$ /index.php?s=$1 last;\n        break;\n    }\n}\n","rewrite_preset":"thinkphp","pathinfo":True}))
P
)
R=$(agp /plus/vhost/$D "$BODY"); has "保存成功" "$R" '"ok":true'
nginx -t 2>/dev/null && ok "nginx -t 通过" || bad "nginx -t 通过"
C=$(web $D /index/user/list); has "伪静态 200" "$C" 200; has "s 参数=路由" "$(cat $WORK/web.out)" 'S=/index/user/list'
C=$(web $D /index.php/api/v1/ping); has "PATH_INFO 200" "$C" 200; has "PATH_INFO 值" "$(cat $WORK/web.out)" 'PI=/api/v1/ping'; has "SCRIPT_NAME" "$(cat $WORK/web.out)" 'SN=/index.php'
C=$(web $D /a.jpg); has "静态文件仍直出" "$C" 200
C=$(web $D /nope.php); has "不存在的 php 返回 404" "$C" 404

echo "[3] 语法错误的规则必须被拒绝并回滚"
SUM=$(sha256sum $CONF | cut -d' ' -f1)
R=$(agp /plus/vhost/$D '{"rewrite":"rewrit ^/x /y last;"}'); has "返回 422" "$R" 422; has "带 nginx 报错" "$R" 'rewrit'
[ "$(sha256sum $CONF | cut -d' ' -f1)" = "$SUM" ] && ok "配置文件未被改动" || bad "配置文件未被改动"
nginx -t 2>/dev/null && ok "nginx 仍然健康" || bad "nginx 仍然健康"
R=$(agp /plus/vhost/$D '{"rewrite":"location / {"}'); has "括号不配对 400" "$R" 400
C=$(web $D /index/user/list); has "原规则仍生效" "$(cat $WORK/web.out)" 'S=/index/user/list'

echo "[4] 反向代理到其它主机（带 Host 改写）"
BODY=$(IP=$IP python3 - <<'P'
import json,os
t="http://%s/" % os.environ["IP"]
print(json.dumps({"pathinfo":True,"proxies":[{"name":"到另一站点","path":"/remote/","target":t,"host":"lab.dockpanel.test"},{"name":"缓存","path":"^~ /cached/","target":t,"host":"lab.dockpanel.test","cache_minutes":5}]}))
P
)
R=$(agp /plus/vhost/$D "$BODY"); has "保存代理" "$R" '"ok":true'
LAB=$(curl -s -m 10 -H 'Host: lab.dockpanel.test' http://$IP/ | head -c 200)
C=$(web $D /remote/); has "代理 200" "$C" 200
[ "$(head -c 200 $WORK/web.out)" = "$LAB" ] && ok "代理内容=目标站点内容" || bad "代理内容=目标站点内容" "$(head -c 200 $WORK/web.out)"
web $D /cached/ >/dev/null; H=$(curl -s -m 10 -o /dev/null -D - -H "Host: $D" http://$IP/cached/ | tr -d '\r'); has "第二次命中缓存" "$H" 'X-Cache-Status: HIT'
for h in "Authorization: Basic eDp5" "Cookie: _ga=1; PHPSESSID=abc"; do
  hasnt "带登录信息的请求不走缓存（${h%%:*}）" "$(curl -s -m 10 -o /dev/null -D - -H "Host: $D" -H "$h" http://$IP/cached/)" 'X-Cache-Status: HIT'
done
PX=/var/lib/dockpanel/plus/cache/px_php83_dockpanel_test; [ -d $PX ] && ok "缓存目录已建立" || bad "缓存目录已建立"
C=$(web $D /index.php/x); has "代理与 PHP 并存" "$(cat $WORK/web.out)" 'PI=/x'

python3 - <<'PY' >/dev/null 2>&1 &
import http.server
class H(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        if self.path == '/app/go': self.send_response(302); self.send_header('Location', 'http://localhost:18809/app/next'); self.end_headers(); return
        b = f"PATH={self.path} HOST={self.headers['Host']}".encode(); self.send_response(200); self.end_headers(); self.wfile.write(b)
http.server.ThreadingHTTPServer(('127.0.0.1', 18809), H).serve_forever()
PY
PH=$!; sleep 1
R=$(agp /plus/vhost/$D '{"proxies":[{"path":"^~ /named/","target":"http://localhost:18809/app/","host":"$proxy_host"},{"path":"^~ /app/","target":"http://localhost:18809"}]}'); has "目标是域名的代理" "$R" '"ok":true'
hasnt "nginx 配置里没有要它自己解析的域名" "$(grep -E '^\s*(proxy_pass|upstream)' $CONF)" 'localhost;'; has "写的是地址" "$(cat $CONF)" 'server 127.0.0.1:18809;'
C=$(web $D /named/x); has "路径和 Host 与原来一样" "$(cat $WORK/web.out)" 'PATH=/app/x HOST=localhost:18809'
has "跳转地址改写成本站路径" "$(curl -s -o /dev/null -D - -H "Host: $D" http://$IP/named/go | tr -d '\r')" "Location: http://$D/named/next"
has "不带路径的目标也改写" "$(curl -s -o /dev/null -D - -H "Host: $D" http://$IP/app/go | tr -d '\r')" "Location: http://$D/app/next"
has "解析不了的目标不接受" "$(agp /plus/vhost/$D '{"proxies":[{"path":"/x/","target":"http://no-such-host.invalid/"}]}')" 'host not found'; kill $PH

echo "[*] 防盗链和缓存不改变文件由谁提供"
mkdir -p $WORK/up; echo IMG > $WORK/up/only.jpg; echo '<p>x</p>' > $WORK/up/index.html
python3 -m http.server 18811 --bind 127.0.0.1 --directory $WORK/up >/dev/null 2>&1 & UPH=$!; sleep 1
HOT='"waf":{"enabled":true,"hotlink_exts":["jpg"],"hotlink_allow_empty":true}'; UP='"path":"/","target":"http://127.0.0.1:18811"'
agp /plus/vhost/$D "{$HOT,\"proxies\":[{$UP}]}" >/dev/null; C=$(web $D /only.jpg); has "反代站的图片照常打开" "$C$(cat $WORK/web.out)" 200IMG
has "盗链仍被拦" "$(web $D /only.jpg -e 'http://evil.example.net/')" 403; has "大小写不同也拦" "$(web $D /only.JPG -e 'http://evil.example.net/')" 403
has "本站引用放行" "$(web $D /only.jpg -e "http://$D/page")" 200; has "其他文件不受影响" "$(web $D /index.html -e 'http://evil.example.net/')" 200
agp /plus/vhost/$D "{$HOT,\"rewrite\":\"location / { try_files \$uri /a.jpg; }\"}" >/dev/null; has "伪静态给出的图片照常打开" "$(web $D /made/up.jpg)" 200
agp /plus/vhost/$D "{\"proxies\":[{$UP,\"cache_minutes\":5}]}" >/dev/null; web $D / >/dev/null; O=$(curl -s -o /dev/null -D - -H "Host: $D" http://$IP/)
has "开缓存后安全响应头还在" "$O" 'X-Frame-Options'; has "也有缓存状态" "$O" 'X-Cache-Status: HIT'; kill $UPH
agp /plus/vhost/$D '{}' >/dev/null

echo "[5] 防火墙"
BODY=$(python3 - <<'P'
import json
print(json.dumps({"waf":{"enabled":True,"cc_rate":2,"cc_burst":3,"ua_black":["sqlmap|nikto"],"uri_black":["\\.(?:sql|bak)$","/\\.git/"],"no_php_dirs":["uploads"],"hotlink_exts":["jpg","png"],"hotlink_allow":["good.example.com"],"hotlink_allow_empty":True}}))
P
)
R=$(agp /plus/vhost/$D "$BODY"); has "保存防火墙" "$R" '"ok":true'
sleep 1.2
C=$(web $D / -A 'sqlmap/1.7'); has "恶意 UA 403" "$C" 403
sleep 1.2; C=$(web $D /db.sql); has "敏感后缀 403" "$C" 403
sleep 1.2; C=$(web $D /.git/config); has ".git 403" "$C" 403
sleep 1.2; C=$(web $D /uploads/x.php); has "上传目录禁止执行 PHP 403" "$C" 403; hasnt "未执行 PHP" "$(cat $WORK/web.out)" EVIL
sleep 1.2; C=$(web $D /a.jpg -e 'http://evil.example.net/'); has "盗链 403" "$C" 403
sleep 1.2; C=$(web $D /a.jpg -e 'http://good.example.com/x'); has "白名单来源 200" "$C" 200
sleep 1.2; C=$(web $D /a.jpg); has "空来源 200" "$C" 200
sleep 2; CODES=""; for i in $(seq 1 12); do CODES="$CODES $(web $D /a.jpg)"; done; has "超频触发 429" "$CODES" 429; has "未超频部分 200" "$CODES" 200
[ ! -d $PX ] && ok "不再用缓存后目录被清掉" || bad "不再用缓存后目录被清掉"
has "拦截日志有记录" "$(ag GET "/plus/waf/log?domain=$D&limit=50")" '"reason":"ua"'
has "日志含 CC 记录" "$(ag GET "/plus/waf/log?domain=$D&limit=50")" '"reason":"cc"'
# IP 黑/白名单
# 请求来自容器自身网卡地址 $IP
NET=${IP%.*}.0/24
R=$(agp /plus/vhost/$D "{\"waf\":{\"enabled\":true,\"ip_black\":[\"$NET\"]}}"); has "保存黑名单" "$R" '"ok":true'
C=$(web $D /a.jpg); has "黑名单 IP 403" "$C" 403
R=$(agp /plus/vhost/$D "{\"waf\":{\"enabled\":true,\"ip_black\":[\"$NET\"],\"ip_white\":[\"$IP\"],\"ua_black\":[\"sqlmap\"]}}"); has "保存白名单" "$R" '"ok":true'
C=$(web $D /a.jpg -A sqlmap); has "白名单 IP 放行（含 UA 规则）" "$C" 200

echo "[6] 清空设置后与原配置逐字节一致"
R=$(agp /plus/vhost/$D '{}'); has "清空" "$R" '"ok":true'
cmp -s $CONF $WORK/$D.conf.before && ok "配置恢复为原样" || { bad "配置恢复为原样"; diff $CONF $WORK/$D.conf.before | head -20; }
[ ! -e /etc/dockpanel/plus/vhost/$D.json ] && ok "设置文件已移除" || bad "设置文件已移除"
rm -rf $ROOT/uploads $ROOT/a.jpg
summary
