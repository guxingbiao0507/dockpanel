#!/bin/bash
# “自动改写数据库配置”和“撤销导入”的节点侧步骤。用法：check_dbconf.sh after-import|after-undo
. "$(dirname "$0")/../lib.sh"
B=/var/backups/dockpanel/bt-import/dpplus-panel-wp; D=btwp.dockpanel.test; K=/var/lib/dockpanel/plus/bt-dbconf/$D
case "$1" in
after-import)
  W=/var/www/$D/public
  C=$(web $D /db.php); O=$(cat $WORK/web.out)
  has "站点用改写后的配置连上了新库" "$O" 'GOODS=3'; has "连的是新库名" "$O" 'DB=bt_wp'
  hasnt "配置里不再有旧服务器的密码" "$(cat $W/wp-config.php)" 'old-server-password'
  has "DB_HOST 带上了新端口" "$(grep DB_HOST $W/wp-config.php)" "'127.0.0.1:"
  has "表前缀等其它设置原样保留" "$(cat $W/wp-config.php)" "\$table_prefix = 'wp_';"
  has ".env 配的是别的库，没有被动" "$(cat $W/.env)" 'DB_DATABASE=some_other_db'
  has "文件属主没变" "$(stat -c %U $W/wp-config.php)" "$(stat -c %U $W/index.php)"
  S=$(ls $K/*/public__wp-config.php 2>/dev/null | head -1)
  [ -n "$S" ] && ok "原文件已另存" || bad "原文件已另存" "$(ls -R $K 2>&1 | head -5)"
  has "另存的是改写前的内容" "$(cat "$S" 2>/dev/null)" 'old-server-password'
  has "另存文件仅 root 可读" "$(stat -c %a:%U "$S" 2>/dev/null)" '600:root'
  has "另存目录不在网站目录下" "$(stat -c %a "$K")" '700'
  [ "$(find /var/www/$D -name '*wp-config*' | wc -l)" = 1 ] && ok "网站目录里没有留下备份副本" || bad "网站目录里没有留下备份副本" "$(find /var/www/$D -name '*wp-config*')"
  [ -z "$(ls /var/backups/dockpanel/databases/bt_wp/bt-import-* 2>/dev/null)" ] && ok "导入用的暂存导出文件已清掉" || bad "导入用的暂存导出文件已清掉" ;;
after-undo)
  [ ! -e /var/www/$D ] && ok "站点目录已删除" || bad "站点目录已删除"
  [ ! -e /etc/nginx/sites-enabled/$D.conf ] && ok "nginx 配置已删除" || bad "nginx 配置已删除"
  [ -z "$(docker ps -a --format '{{.Names}}' | grep -x dockpanel-db-bt_wp)" ] && ok "数据库容器已删除" || bad "数据库容器已删除"
  [ ! -e $K ] && ok "另存的原配置已清掉" || bad "另存的原配置已清掉"
  nginx -t 2>&1 | grep -q successful && ok "nginx 配置仍然有效" || bad "nginx 配置仍然有效"
  [ -d $B ] && ok "迁移包还在（撤销不动它）" || bad "迁移包还在（撤销不动它）" ;;
esac
summary
