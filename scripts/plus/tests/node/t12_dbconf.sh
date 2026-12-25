#!/bin/bash
# 导入后改写站点的数据库配置：只改指向被导入那个库的文件，原文件另存到网站目录之外。
. "$(dirname "$0")/../lib.sh"
D=lab.dockpanel.test; W=/var/www/$D/public; K=/var/lib/dockpanel/plus/bt-dbconf/$D
NEW='"host":"127.0.0.1","port":33071,"name":"shop_new","user":"shop_new","password":"n3w-Pass"'
call() { ag POST /plus/bt/db-config "{\"domain\":\"${2:-$D}\",\"old_name\":\"$1\",$NEW}"; }
for f in wp-config.php .env config/database.php; do [ ! -e "$W/$f" ] || { echo "$W/$f 已存在，不覆盖"; exit 1; }; done
[ ! -e "$K" ] || { echo "$K 已存在，不覆盖"; exit 1; }
OWNER=$(stat -c %U:%G "$W"); mkdir -p "$W/config"
cat > "$W/wp-config.php" <<'X'
<?php
define( 'DB_NAME', 'shop' );
define( 'DB_USER', 'olduser' );
define( 'DB_PASSWORD', 'old-secret' );
define( 'DB_HOST', 'localhost' );
$table_prefix = 'wp_';
X
printf 'APP_NAME=Other\nDB_HOST=10.9.9.9\nDB_DATABASE=other_db\nDB_PASSWORD=keep-me\n' > "$W/.env"
cat > "$W/config/database.php" <<'X'
<?php
return ['type' => 'mysql', 'hostname' => '10.0.0.5', 'database' => 'shop', 'username' => 'root', 'password' => 'old-secret', 'hostport' => '3306', 'prefix' => 'tp_'];
X
chown -R "$OWNER" "$W/wp-config.php" "$W/.env" "$W/config"; chmod 640 "$W/wp-config.php"

echo "[1] 入参检查"
has "域名不合法 400" "$(call shop '../etc' | tail -1)" 400
has "站点不存在 404" "$(call shop nosuch.dockpanel.test | tail -1)" 404
has "库名带符号 400" "$(ag POST /plus/bt/db-config "{\"domain\":\"$D\",\"old_name\":\"shop\",\"host\":\"127.0.0.1\",\"port\":3306,\"name\":\"a;b\",\"user\":\"u\",\"password\":\"p\"}" | tail -1)" 400
has "密码带换行 400" "$(ag POST /plus/bt/db-config "{\"domain\":\"$D\",\"old_name\":\"shop\",\"host\":\"127.0.0.1\",\"port\":3306,\"name\":\"a\",\"user\":\"u\",\"password\":\"p\\nq\"}" | tail -1)" 400
has "被拒绝时文件没动" "$(cat "$W/wp-config.php")" "'old-secret'"

echo "[2] 库名对不上的不改"
R=$(call nomatch | head -1)
has "没有改任何文件" "$R" '"changed":[]'
has "说明了原因" "$R" '另一个数据库（shop）'
has "文件原样" "$(cat "$W/wp-config.php")" "'old-secret'"
[ ! -e "$K" ] && ok "没改就不留副本" || bad "没改就不留副本"

echo "[3] 改写"
R=$(call shop | head -1)
has "改了 wp-config.php" "$R" '"file":"public/wp-config.php"'
has "改了 database.php" "$R" '"file":"public/config/database.php"'
has ".env 指向别的库，跳过并说明" "$R" '另一个数据库（other_db）'
hasnt "响应里没有密码" "$R" 'n3w-Pass'
T=$(cat "$W/wp-config.php")
has "库名" "$T" "define( 'DB_NAME', 'shop_new' );"; has "地址带端口" "$T" "define( 'DB_HOST', '127.0.0.1:33071' );"
has "新密码" "$T" "'n3w-Pass'"; hasnt "旧密码不在了" "$T" 'old-secret'; has "其它内容保留" "$T" "\$table_prefix = 'wp_';"
T=$(cat "$W/config/database.php")
has "ThinkPHP 地址和端口分开写" "$T" "'hostname' => '127.0.0.1'"; has "ThinkPHP 端口" "$T" "'hostport' => '33071'"; has "ThinkPHP 前缀保留" "$T" "'prefix' => 'tp_'"
has ".env 原样" "$(cat "$W/.env")" 'DB_PASSWORD=keep-me'
has "属主和权限没变" "$(stat -c %U:%G:%a "$W/wp-config.php")" "$OWNER:640"
php -l "$W/wp-config.php" >/dev/null 2>&1 && php -l "$W/config/database.php" >/dev/null 2>&1 && ok "改完仍是合法的 PHP" || bad "改完仍是合法的 PHP"

echo "[4] 原文件另存"
S=$(ls "$K"/*/public__wp-config.php 2>/dev/null | head -1)
has "另存的是改写前的内容" "$(cat "$S" 2>/dev/null)" "'old-secret'"
has "仅 root 可读" "$(stat -c %a:%U "$S" 2>/dev/null)" '600:root'
has "目录仅 root 可进" "$(stat -c %a "$K")" '700'
[ "$(find /var/www/$D -name '*wp-config*' | wc -l)" = 1 ] && ok "网站目录里没有多出副本" || bad "网站目录里没有多出副本"
has "再跑一次不会重复改" "$(call shop | head -1)" '"changed":[]'

echo "[5] 指向站点之外的链接不跟"
mkdir -p "$WORK/dbconf-out"; cp "$S" "$WORK/dbconf-out/wp-config.php"; rm -f "$W/wp-config.php"; ln -s "$WORK/dbconf-out/wp-config.php" "$W/wp-config.php"
R=$(call shop | head -1)
hasnt "链接没被当成配置文件" "$R" 'wp-config.php'
has "链接指向的文件没动" "$(cat "$WORK/dbconf-out/wp-config.php")" "'old-secret'"

echo "[6] 清掉另存的原文件"
has "域名不合法 400" "$(ag POST /plus/bt/db-config/forget '{"domain":"../x"}' | tail -1)" 400
has "清理" "$(ag POST /plus/bt/db-config/forget "{\"domain\":\"$D\"}" | head -1)" '"removed":true'
[ ! -e "$K" ] && ok "副本目录已删除" || bad "副本目录已删除"
has "再清一次不报错" "$(ag POST /plus/bt/db-config/forget "{\"domain\":\"$D\"}" | head -1)" '"removed":false'

# 收尾：只清自己建的东西
rm -f "$W/wp-config.php" "$W/.env" "$W/config/database.php"; rmdir "$W/config" 2>/dev/null; rm -rf "$WORK/dbconf-out"
summary
