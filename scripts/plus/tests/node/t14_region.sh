#!/bin/bash
# IP 归属地库、归属地显示、按地区限制访问。站点 php83.dockpanel.test
# 节点上没有归属地库时会从 GitHub 下载（约 48 MB）。访客地址用一份临时的 real_ip 设置来冒充。
. "$(dirname "$0")/../lib.sh"
D=php83.dockpanel.test; CONF=/etc/nginx/sites-enabled/$D.conf; ROOT=/var/www/$D/public
SHARED=/etc/nginx/conf.d/dpplus-waf.conf; REGION=/etc/nginx/conf.d/dpplus-region.conf; FAKE=/etc/nginx/conf.d/dpplus-t14.conf; DIR=/var/lib/dockpanel/plus/ip2region
val() { printf '%s' "$1" | head -1 | python3 -c "import json,sys;d=json.load(sys.stdin);print($2)" 2>&1; }
BEFORE=$(ag GET /plus/waf | head -1 | python3 -c 'import json,sys;print(json.dumps(json.load(sys.stdin)["global"]))')
back() { [ -d $DIR.t14 ] && [ ! -e $DIR ] && mv $DIR.t14 $DIR; ag PUT /plus/waf "$BEFORE" >/dev/null; ag PUT /plus/vhost/$D '{}' >/dev/null; rm -f $FAKE $ROOT/t14.php; mkdir -p $ROOT/.well-known; rm -f $ROOT/.well-known/acme-challenge/t14; nginx -s reload; }
trap back EXIT
put() { ag PUT /plus/waf "$1"; sleep 1; }
from() { web $D "${2:-/t14.php}" -H "X-Real-IP: $1" "${@:3}"; }
echo '<?php echo "PAGE";' > $ROOT/t14.php; chown $(stat -c %U:%G $ROOT) $ROOT/t14.php

echo "[1] 归属地库"
if [ "$(val "$(ag GET /plus/geo)" "d['ready']")" != True ]; then
  has "开始下载" "$(ag POST /plus/geo/download)" '"ok":true'; has "同时只下载一份" "$(ag POST /plus/geo/download)" 409
  for i in $(seq 200); do [ "$(val "$(ag GET /plus/geo)" "d['running']")" = False ] && break; sleep 3; done
fi
G=$(ag GET /plus/geo); has "可以使用" "$(val "$G" "d['ready'],d['error']")" "True"; [ -z "$(ls $DIR/*.part 2>/dev/null)" ] && ok "没有留下半个文件" || bad "没有留下半个文件"
look() { val "$(ag GET "/plus/geo/lookup?ip=$1")" "d['geo']"; }
has "国内到省市" "$(look 202.96.128.86)" "中国 广东"; has "国外到国家" "$(look 8.8.8.8)" "美国"; has "IPv6" "$(look 2400:3200::1)" "中国"; [ -z "$(look 10.0.0.1)" ] && ok "内网地址没有归属地" || bad "内网地址没有归属地"
has "不是 IP" "$(ag GET '/plus/geo/lookup?ip=abc')" 400

echo "[2] 按地区限制"
if [ ! -e /etc/nginx/conf.d/dpplus-realip.conf ]; then echo "real_ip_header X-Real-IP;" > $FAKE; fi; echo "set_real_ip_from $IP;" >> $FAKE; nginx -t 2>/dev/null && nginx -s reload; sleep 1
agp /plus/waf/site/$D '{"enabled":true}' >/dev/null
[ ! -e $REGION ] && ok "没开时没有地区文件" || bad "没开时没有地区文件"
S=$(date +%s%N); R=$(put '{"region_mode":"allow","region_list":["CN-内地"]}'); echo "        保存用时 $((($(date +%s%N)-S)/1000000)) 毫秒，$(wc -l < $REGION) 行"; has "只允许国内" "$R" '"ok":true'
has "国内放行" "$(from 202.96.128.86)$(cat $WORK/web.out)" 200PAGE; has "国外拦截" "$(from 8.8.8.8)" 403; has "国内 IPv6 放行" "$(from 2400:3200::1)" 200; has "国外 IPv6 拦截" "$(from 2001:4860:4860::8888)" 403
has "内地不含香港" "$(from 203.198.7.66)" 403; has "内网放行" "$(web $D /t14.php)" 200
mkdir -p $ROOT/.well-known/acme-challenge; echo TOKEN > $ROOT/.well-known/acme-challenge/t14; hasnt "证书验证不拦" "$(from 8.8.8.8 /.well-known/acme-challenge/t14)" 403; has "绕不过去" "$(from 8.8.8.8 '/.well-known/acme-challenge/../../t14.php' --path-as-is)" 403
R=$(ag GET "/plus/waf/log?domain=$D&reason=region&limit=5"); has "拦截记录写明类型和归属地" "$(val "$R" "[(r['reason'],r['geo']) for r in d['rows'] if r['ip']=='8.8.8.8'][0]")" "('region', '美国"
put '{"region_mode":"allow","region_list":["CN-内地"],"uri_white":["/t14.php"]}' >/dev/null; has "URL 白名单放行国外" "$(from 8.8.8.8)" 200
put '{"region_mode":"allow","region_list":["CN-内地"],"ip_white":["8.8.8.8"]}' >/dev/null; has "IP 白名单放行国外" "$(from 8.8.8.8)" 200
put '{"region_mode":"deny","region_list":["US","CN-广东"]}' >/dev/null; has "禁止美国" "$(from 8.8.8.8)" 403; has "禁止广东" "$(from 202.96.128.86)" 403; has "其他省放行" "$(from 114.114.114.114)" 200; has "其他国家放行" "$(from 133.11.0.1)" 200
agp /plus/waf/site/$D '{"region":false}' >/dev/null; has "单个网站可以不用" "$(from 8.8.8.8)" 200; agp /plus/waf/site/$D '{"region":true}' >/dev/null; has "再打开" "$(from 8.8.8.8)" 403
has "没有这个地区" "$(ag PUT /plus/waf '{"region_mode":"deny","region_list":["XX"]}')" 400; has "不选地区不能开" "$(ag PUT /plus/waf '{"region_mode":"allow"}')" 400; has "被拒后原来的还在" "$(from 8.8.8.8)" 403

sed -i 's/^    [0-9a-f].* 1;$//' $REGION; nginx -s reload; sleep 1; has "（规则清空后放行）" "$(from 8.8.8.8)" 200; touch $DIR/ip2region_v4.xdb; put '{"region_mode":"deny","region_list":["US","CN-广东"]}' >/dev/null; has "换了库文件，原样保存也会重新生成" "$(from 8.8.8.8)" 403

echo "[3] 统计和告警里的归属地"
CH='Mozilla/5.0 (Windows NT 10.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36'
n() { val "$(ag GET "/plus/monitor/site/$D?days=1")" "sum(r['count'] for r in d['regions'] if r['name']=='江苏')"; }; A=$(n); from 114.114.114.114 /t14.php -A "$CH" >/dev/null; [ $(($(n)-A)) = 1 ] && ok "访客地区加 1" || bad "访客地区加 1" "$A $(n)"
has "访问 IP 带归属地" "$(val "$(ag GET "/plus/monitor/site/$D?days=1")" "[i['geo'] for i in d['ips'] if i['name']=='114.114.114.114']")" "江苏"; has "访问日志带归属地" "$(val "$(ag GET "/plus/monitor/site/$D/log?q=114.114.114.114&limit=1")" "d['rows'][0]['geo']")" "江苏"
has "攻击来源地区" "$(val "$(ag GET '/plus/waf/report?days=1')" "[r['name'] for r in d['regions']]")" "美国"

echo "[4] 库不在了也不影响网站"
mv $DIR $DIR.t14; has "说明还没下载" "$(val "$(ag GET /plus/geo)" "d['ready']")" False; has "拦截照旧" "$(from 8.8.8.8)" 403; has "换地区要先下载" "$(ag PUT /plus/waf '{"region_mode":"deny","region_list":["JP"]}')" 422; has "没有改动" "$(from 8.8.8.8)" 403
R=$(ag GET "/plus/monitor/site/$D?days=1"); has "报表照常" "$(val "$R" "d['geo']")" False; mv $DIR.t14 $DIR
put '{}' >/dev/null; has "关闭后放行" "$(from 8.8.8.8)" 200; [ ! -e $REGION ] && ok "地区文件已删除" || bad "地区文件已删除"

echo "[5] 清空后站点配置恢复原样"
agp /plus/vhost/$D '{}' >/dev/null; hasnt "站点里没有残留" "$(cat $CONF)" dpp_; nginx -t 2>/dev/null && ok "nginx 配置可用" || bad "nginx 配置可用"
summary
