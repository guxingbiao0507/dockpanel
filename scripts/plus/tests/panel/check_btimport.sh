#!/bin/bash
# 迁移包导入之后，在节点上核对两个站点真的能用。
. "$(dirname "$0")/../lib.sh"
A=btshop.dockpanel.test; B=btspa.dockpanel.test; O=$WORK/web.out
C=$(web $A /); has "站点一首页" "$(cat $O)" 'BT-SHOP'; has "站点一跑在 PHP 7.4" "$(cat $O)" 'php=7.4'
C=$(web $A /goods/list); has "伪静态把内页交给 index.php" "$(cat $O)" 'path=/goods/list'
C=$(web $A /static/a.txt); has "静态文件" "$(cat $O)" 'asset-ok'
C=$(web www.$A /); has "别名域名可访问" "$(cat $O)" 'BT-SHOP'
C=$(web $A /upstream/hello.txt); has "路径反代到本机后端" "$(cat $O)" 'backend-says-hi'
has "文件属主是站点用户" "$(stat -c %U /var/www/$A/public/index.php)" "$(stat -c %U /var/www/$A/public)"
[ "$(stat -c %U /var/www/$A/public/index.php)" != root ] && ok "不是 root" || bad "不是 root"
C=$(web $B /); has "站点二首页（运行目录 /web）" "$(cat $O)" 'BT-SPA'; has "站点二跑在 PHP 8.3" "$(cat $O)" 'php=8.3'; has "运行目录之外的文件也在" "$(cat $O)" 'cfg=found'
N=$(docker exec dockpanel-db-bt_shop sh -c 'mariadb -ubt_shop -p"$MYSQL_PASSWORD" bt_shop -N -e "select count(*) from goods"' 2>&1); has "数据库里有导入的数据" "$N" '3'
nginx -t 2>/dev/null && ok "nginx 健康" || bad "nginx 健康"
summary
