#!/bin/bash
# Nginx 防火墙（全局规则、总开关、封禁）和网站监控报表。站点 php83.dockpanel.test
. "$(dirname "$0")/../lib.sh"
D=php83.dockpanel.test; CONF=/etc/nginx/sites-enabled/$D.conf; ROOT=/var/www/$D/public; LOG=/var/log/nginx/$D.access.log
WAF=/etc/dockpanel/plus/waf.json; MON=/etc/dockpanel/plus/monitor.json; SHARED=/etc/nginx/conf.d/dpplus-waf.conf; DATA=/var/lib/dockpanel/plus/monitor
cp -a $CONF $WORK/$D.t13.before
# 节点上原有的全局设置，测完放回去
BEFORE=$(ag GET /plus/waf | head -1 | python3 -c 'import json,sys;print(json.dumps(json.load(sys.stdin)["global"]))')
MBEFORE=$(ag GET /plus/monitor/settings | head -1)
back() { ag PUT /plus/waf "$BEFORE" >/dev/null; ag PUT /plus/monitor/settings "$MBEFORE" >/dev/null; ag PUT /plus/vhost/$D '{}' >/dev/null; rm -f $ROOT/t13.php $ROOT/slow.php; }
trap back EXIT
put() { ag PUT /plus/waf "$1"; sleep 1; }
echo '<?php echo "PAGE";' > $ROOT/t13.php; echo '<?php usleep(1300000); echo "SLOW";' > $ROOT/slow.php; chown $(stat -c %U:%G $ROOT) $ROOT/t13.php $ROOT/slow.php
CH='Mozilla/5.0 (Windows NT 10.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36'
val() { printf '%s' "$1" | head -1 | python3 -c "import json,sys;d=json.load(sys.stdin);print($2)" 2>&1; }

echo "[1] 全局规则只对开了防护的网站生效"
has "打开全部规则" "$(put '{"sqli":true,"xss":true,"traversal":true,"sensitive":true,"scanner":true}')" '"ok":true'
has "没开防护的网站不拦" "$(web $D '/t13.php?id=1%20union%20select%201')" 200
has "单独打开这个网站" "$(agp /plus/waf/site/$D '{"enabled":true}')" '"ok":true'
has "列表里是开启" "$(val "$(ag GET /plus/waf)" "[s['enabled'] for s in d['sites'] if s['domain']=='$D']")" '[True]'
has "正常访问" "$(web $D '/t13.php?q=select+a+union+member&next=/a/b')$(cat $WORK/web.out)" 200PAGE
for u in '/t13.php?id=1%20union%20select%201' '/t13.php?id=1+UNION+ALL+SELECT+1' "/t13.php?id=1%27%20or%201=1" '/t13.php?id=sleep(5)' '/t13.php?a=%3Cscript%3Ealert(1)' '/t13.php?a=<img+src=x+onerror=alert(1)>' '/t13.php?f=../../../etc/passwd' '/t13.php?f=php://filter' '/.env' '/.git/config' '/backup.sql' '/wp-config.php.bak'; do
  has "拦 $u" "$(web $D "$u" -g --path-as-is)" 403; done
has "拦扫描工具" "$(web $D /t13.php -A 'sqlmap/1.7')" 403
R=$(ag GET "/plus/waf/log?domain=$D&limit=50"); for k in sqli xss traversal sensitive scanner; do has "记录里写明类型 $k" "$R" "\"reason\":\"$k\""; done
has "按类型筛选" "$(val "$(ag GET "/plus/waf/log?domain=$D&reason=xss&limit=50")" "set(r['reason'] for r in d['rows'])")" "{'xss'}"
has "按内容搜索" "$(val "$(ag GET "/plus/waf/log?q=BACKUP.sql&limit=5")" "d['rows'][0]['uri']")" '/backup.sql'

agp /plus/waf/site/$D '{"enabled":false}' >/dev/null; [ ! -e /etc/dockpanel/plus/vhost/$D.json ] && ok "关掉后不留空的设置文件" || bad "关掉后不留空的设置文件"; agp /plus/waf/site/$D '{"enabled":true}' >/dev/null

echo "[2] 白名单、总开关、封禁"
put '{"sqli":true,"uri_white":["/t13.php"],"ua_black":["^badbot"]}' >/dev/null
has "URL 白名单放行" "$(web $D '/t13.php?id=1%20union%20select%201')" 200; has "其他路径仍拦" "$(web $D '/slow2.php?id=1%20union%20select%201')" 403
has "全局 UA 规则" "$(web $D '/a' -A 'BadBot/1')" 403; has "正则的开头有效" "$(web $D /t13.php -A 'x badbot')" 200
put '{"enabled":false,"sqli":true,"ip_black":["'$IP'"]}' >/dev/null; has "总开关关掉后都放行" "$(web $D '/t13.php?id=1%20union%20select%201')" 200
put '{"sqli":true,"ip_black":["'$IP'"]}' >/dev/null; has "全局黑名单" "$(web $D /t13.php)" 403
put '{"sqli":true,"ip_black":["'$IP'"],"ip_white":["'${IP%.*}.0/24'"]}' >/dev/null; has "全局白名单优先" "$(web $D '/t13.php?id=1%20union%20select%201')" 200
put '{}' >/dev/null; R=$(ag POST /plus/waf/ban "{\"ip\":\"$IP\"}"); sleep 1; has "封禁" "$R" "\"$D\""; has "封禁立即生效" "$(web $D /t13.php)" 403
ag POST /plus/waf/unban "{\"ip\":\"$IP\"}" >/dev/null; sleep 1; has "解封" "$(web $D /t13.php)" 200
has "不能封本机" "$(ag POST /plus/waf/ban '{"ip":"127.0.0.1"}')" 400; has "不接受过大的网段" "$(ag PUT /plus/waf '{"ip_black":["0.0.0.0/0"]}')" 400
cp $SHARED $WORK/shared; has "nginx 不接受的规则被退回" "$(ag PUT /plus/waf '{"uri_black":["(unclosed"]}')" 422
cmp -s $SHARED $WORK/shared && nginx -t 2>/dev/null && ok "配置保持原样且可用" || bad "配置保持原样且可用"; hasnt "设置也没有保存" "$(cat $WAF)" unclosed

ag PUT /plus/waf '{"alert_hits":20}' >/dev/null; web $D '/t13.php' >/dev/null
at() { val "$(ag GET /plus/waf/attack)" "$1"; }
N0=$(at "d['blocked']"); put '{"alert_hits":20,"ip_black":["'$IP'"]}' >/dev/null; for i in $(seq 22); do web $D /t13.php >/dev/null; done
has "拦截次数够多算攻击" "$(at "d['attack'],d['calm']")" "True False"; has "说得出来源和网站" "$(at "d['ips'][0]['name'],[s['name'] for s in d['sites']]")" "$D"; N1=$(($(at "d['blocked']")-N0)); [ $N1 -gt 0 ] && [ $N1 -le 22 ] && ok "只加了这几次" || bad "只加了这几次" "$N1"
put '{"alert_hits":20000}' >/dev/null; has "没到次数不算" "$(at "d['attack'],d['calm']")" "False True"; put '{"alert_hits":0}' >/dev/null; has "可以关掉" "$(at "d['attack'],d['limit']")" "False 0"
has "次数有范围" "$(ag PUT /plus/waf '{"alert_hits":3}')" 400; put '{}' >/dev/null

echo "[2.5] 面板自己的 JS/CSS 压缩传输"
P=$(grep -oE 'listen [0-9]+ ssl' /etc/nginx/sites-enabled/dockpanel-panel.conf /etc/nginx/conf.d/dockpanel-panel.conf 2>/dev/null | grep -oE '[0-9]+' | head -1); J=$(ls /opt/dockpanel/frontend/dist/assets/index-*.js 2>/dev/null | head -1)
if [ -n "$P" ] && [ -n "$J" ]; then
  H=$(curl -sk -D - -o $WORK/js.gz -H 'Accept-Encoding: gzip' https://127.0.0.1:$P/assets/$(basename $J)); has "脚本是压缩的" "$H" 'Content-Encoding: gzip'; gunzip -c < $WORK/js.gz | cmp -s - $J && ok "解开后一字不差" || bad "解开后一字不差"
  has "安全头还在" "$H" 'nosniff'; hasnt "接口不压缩" "$(curl -sk -D - -o /dev/null -H 'Accept-Encoding: gzip' https://127.0.0.1:$P/api/auth/setup-status)" 'gzip'
fi

echo "[3] 访问统计"
ag GET "/plus/monitor/site/$D" >/dev/null; A=$(ag GET "/plus/monitor/site/$D?days=1")
n() { val "$1" "d['totals']['$2']"; }; U="tst$RANDOM$RANDOM"
web $D "/t13.php?$U" -A "$CH $U" >/dev/null; web $D "/t13.php?$U" -A "$CH $U" -e 'https://search.example.org/?q=1' >/dev/null; web $D /t13.php -A 'Mozilla/5.0 (compatible; Baiduspider/2.0)' >/dev/null; web $D "/none-$U.php" -A "$CH $U" >/dev/null
B=$(ag GET "/plus/monitor/site/$D?days=1")
eq() { [ "$2" = "$3" ] && ok "$1" || bad "$1" "want $3 got $2"; }
eq "请求数加 4" $(($(n "$B" requests)-$(n "$A" requests))) 4; eq "浏览量加 2（蜘蛛和 404 不算）" $(($(n "$B" pv)-$(n "$A" pv))) 2; eq "访客加 1" $(($(n "$B" uv)-$(n "$A" uv))) 1
eq "蜘蛛加 1" $(($(n "$B" spider)-$(n "$A" spider))) 1; eq "错误加 1" $(($(n "$B" errors)-$(n "$A" errors))) 1
has "来源网站" "$B" 'search.example.org'; has "蜘蛛名字" "$B" '百度'; eq "再看一次不会重复计" "$(n "$(ag GET "/plus/monitor/site/$D?days=1")" requests)" "$(n "$B" requests)"
eq "今天只到当前这个钟点" "$(val "$B" "d['begun']")" $((10#$(date +%H)+1)); eq "过去的日子没有这一项" "$(val "$(ag GET "/plus/monitor/site/$D?days=1&back=1")" "d['begun']")" None
eq "按小时 24 个点" "$(val "$B" "len(d['series'])")" 24; eq "7 天 7 个点" "$(val "$(ag GET "/plus/monitor/site/$D?days=7")" "len(d['series'])")" 7
has "总表里有这个网站" "$(ag GET '/plus/monitor?days=1')" "\"domain\":\"$D\""; has "日期不合法" "$(ag GET '/plus/monitor?from=x&to=y')" 400
has "近 10 分钟有访客" "$([ "$(val "$B" "d['active']")" -ge 1 ] && echo yes)" yes
C=$(web $D '/t13.php?rot'); mv $LOG $LOG.1; web $D "/t13.php?old$U" >/dev/null; nginx -s reopen; sleep 1; web $D "/t13.php?new$U" >/dev/null
eq "日志轮转前后都不漏" $(($(n "$(ag GET "/plus/monitor/site/$D?days=1")" requests)-$(n "$B" requests))) 3
has "日志搜索" "$(val "$(ag GET "/plus/monitor/site/$D/log?q=new$U")" "len(d['rows'])")" 1; has "数据目录只有 root 能进" "$(stat -c %a $DATA)" 700
R=$(ag GET '/plus/waf/report?days=1'); has "拦截报表" "$([ "$(val "$R" "d['blocked']")" -ge 15 ] && echo yes)" yes; has "报表按网站归类" "$(val "$R" "[s['name'] for s in d['sites']]")" "$D"

echo "[4] 慢请求"
has "开启记录" "$(agp /plus/waf/site/$D '{"slow_secs":1}')" '"ok":true'; web $D "/slow.php?$U" >/dev/null; web $D "/t13.php?fast$U" >/dev/null; sleep 0.3
R=$(ag GET "/plus/monitor/site/$D/log?kind=slow"); has "慢的记下来" "$R" "/slow.php?$U"; hasnt "快的不记" "$R" "fast$U"; has "不支持的秒数" "$(ag PUT /plus/waf/site/$D '{"slow_secs":7}')" 422

echo "[5] 设置"
has "停止统计" "$(ag PUT /plus/monitor/settings '{"enabled":false}')" '"ok":true'; N=$(n "$(ag GET "/plus/monitor/site/$D?days=1")" requests); web $D /t13.php >/dev/null
eq "停止后不再增加" "$(n "$(ag GET "/plus/monitor/site/$D?days=1")" requests)" "$N"
ag PUT /plus/monitor/settings "{\"exclude_ips\":[\"$IP\"]}" >/dev/null; web $D /t13.php >/dev/null; eq "排除的 IP 不计" "$(n "$(ag GET "/plus/monitor/site/$D?days=1")" requests)" "$N"
has "保留天数有范围" "$(ag PUT /plus/monitor/settings '{"keep_days":0}')" 400

echo "[6] 清空后站点配置恢复原样"
agp /plus/vhost/$D '{}' >/dev/null; cmp -s $CONF $WORK/$D.t13.before && ok "逐字节一致" || { bad "逐字节一致"; diff $CONF $WORK/$D.t13.before | head; }
nginx -t 2>/dev/null && ok "nginx 配置可用" || bad "nginx 配置可用"
summary
