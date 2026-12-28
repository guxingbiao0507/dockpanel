#!/bin/bash
# 通过宝塔 API 拉取并导入之后，在节点上核对。用法：check_btapi.sh <标签>
. "$(dirname "$0")/../lib.sh"
TAG="$1"; A="apishop-$TAG.dockpanel.test"; B="apiold-$TAG.dockpanel.test"; O=$WORK/web.out
# 装上证书后，面板会把 HTTP 跳到 HTTPS，所以站点一走 HTTPS 核对。
webs() { curl -sk --max-time 20 --resolve "$1:443:$IP" "https://$1$2"; }
C=$(web $A /); has "装了证书后 HTTP 跳转到 HTTPS" "$C" '301'
R=$(webs $A /); has "站点一取的是较新的备份" "$R" 'API-SHOP'; has "站点一跑在 PHP 7.4" "$R" 'php=7.4'
has "伪静态生效" "$(webs $A /goods/1)" 'path=/goods/1'
has "别名与静态文件" "$(webs www.$A /static/a.txt)" 'asset-ok'
CN=$(echo | openssl s_client -connect "$IP:443" -servername "$A" 2>/dev/null | openssl x509 -noout -subject 2>/dev/null); has "用的是宝塔上的那张证书" "$CN" "$A"
[ "$(stat -c %U /var/www/$A/public/index.php)" != root ] && ok "文件属主不是 root" || bad "文件属主不是 root"
N=$(docker exec "dockpanel-db-api_shop_$TAG" sh -c "mariadb -uapi_shop_$TAG -p\"\$MYSQL_PASSWORD\" api_shop_$TAG -N -e 'select group_concat(name) from goods'" 2>&1); has "数据库一的数据" "$N" '茶叶,瓷器'
C=$(web $B /); has "站点二首页（zip 备份转换）" "$(cat $O)" 'API-OLD'; has "站点二跑在 PHP 8.3" "$(cat $O)" 'php=8.3'
C=$(web $B /sub/b.txt); has "站点二子目录文件" "$(cat $O)" 'zip-ok'
C=$(web $B /sub/%E8%AF%B4%E6%98%8E.txt); has "zip 里的中文文件名没有乱码" "$(cat $O)" 'zh-ok'
[ ! -e /var/www/$B/public/.user.ini ] && ok "旧服务器的 .user.ini 限制已去掉" || bad "旧服务器的 .user.ini 限制已去掉"
N=$(docker exec "dockpanel-db-api_old_$TAG" sh -c "mariadb -uapi_old_$TAG -p\"\$MYSQL_PASSWORD\" api_old_$TAG -N -e 'select body from notes'" 2>&1); has "数据库二的数据" "$N" '旧站数据'
nginx -t 2>/dev/null && ok "nginx 健康" || bad "nginx 健康"
summary
