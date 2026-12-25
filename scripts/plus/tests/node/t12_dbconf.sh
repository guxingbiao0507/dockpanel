#!/bin/bash
# 导入后改写站点的数据库配置：只改指向被导入那个库的文件，原文件另存到网站目录之外。
. "$(dirname "$0")/../lib.sh"
D=lab.dockpanel.test; W=/var/www/$D/public; K=/var/lib/dockpanel/plus/bt-dbconf/$D
NEW='"host":"127.0.0.1","port":33071,"name":"shop_new","user":"shop_new","password":"n3w-Pass"'
call() { ag POST /plus/bt/db-config "{\"domain\":\"${2:-$D}\",\"old_name\":\"$1\",$NEW}"; }
for f in wp-config.php .env config/database.php data/common.inc.php; do [ ! -e "$W/$f" ] || { echo "$W/$f 已存在，不覆盖"; exit 1; }; done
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
[ ! -e "$W/data" ] || { echo "$W/data 已存在，不覆盖"; exit 1; }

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

echo "[6] GBK 编码的配置文件"
mkdir -p "$W/data"; G="$W/data/common.inc.php"
# 注释是 GBK 的“数据库”，后面跟一个第二字节是反斜杠的字
printf '<?php\n// \xca\xfd\xbe\xdd\xbf\xe2\x95\x5c\n$cfg_dbhost = '"'"'localhost'"'"';\n$cfg_dbname = '"'"'gbkshop'"'"';\n$cfg_dbuser = '"'"'u'"'"';\n$cfg_dbpwd = '"'"'old-secret'"'"';\n$cfg_db_language = '"'"'gbk'"'"';\n' > "$G"
iconv -f utf-8 -t utf-8 "$G" >/dev/null 2>&1 && bad "样例文件确实不是 UTF-8" || ok "样例文件确实不是 UTF-8"
R=$(call gbkshop | head -1)
has "改了 GBK 的 DedeCMS 配置" "$R" '"file":"public/data/common.inc.php"'
T=$(iconv -f gbk -t utf-8 "$G" 2>&1)
has "仍是合法的 GBK，中文注释原样" "$T" '// 数据库'
has "GBK 文件里的库名" "$T" "\$cfg_dbname = 'shop_new';"; has "GBK 文件里的地址" "$T" "\$cfg_dbhost = '127.0.0.1:33071';"
has "没碰的设置原样" "$T" "\$cfg_db_language = 'gbk';"; hasnt "GBK 文件里旧密码不在了" "$T" 'old-secret'
[ "$(head -c 17 "$G" | tail -c 8 | od -An -tx1 | tr -d ' \n')" = cafdbeddbfe2955c ] && ok "没改到的字节一个不差" || bad "没改到的字节一个不差" "$(head -c 18 "$G" | od -An -tx1)"
S2=$(ls "$K"/*/public__data__common.inc.php 2>/dev/null | tail -1)
cmp -s <(printf '<?php\n// \xca\xfd\xbe\xdd\xbf\xe2\x95\x5c\n') <(head -c 18 "$S2" 2>/dev/null) && has "另存的是原始字节" "$(cat "$S2" | tr -d '\200-\377')" 'old-secret' || bad "另存的是原始字节"
printf '<?php\n// \xca\xfd\n$cfg_dbname = '"'"'gbk2'"'"';\n$cfg_dbpwd = '"'"'keep'"'"';\n' > "$G"
R=$(ag POST /plus/bt/db-config "{\"domain\":\"$D\",\"old_name\":\"gbk2\",\"host\":\"127.0.0.1\",\"port\":3306,\"name\":\"a\",\"user\":\"u\",\"password\":\"密码123\"}" | head -1)
has "GBK 文件遇到带中文的新密码：不改并说明" "$R" '多半是 GBK'
has "文件没动" "$(cat "$G" | tr -d '\200-\377')" "'keep'"

echo "[7] 另存原文件的列表"
L=$(ag GET /plus/bt/db-config/kept | head -1)
has "列表里有这个站点" "$L" "\"domain\":\"$D\""
python3 -c "import json,sys; k=[x for x in json.loads(sys.argv[1])['kept'] if x['domain']==sys.argv[2]][0]; sys.exit(0 if k['files']>=3 and k['bytes']>0 and k['saved_at']>0 else 1)" "$L" "$D" && ok "带文件数、大小和时间" || bad "带文件数、大小和时间" "$L"
hasnt "列表里没有文件内容" "$L" 'old-secret'

echo "[8] 清掉另存的原文件"
has "域名不合法 400" "$(ag POST /plus/bt/db-config/forget '{"domain":"../x"}' | tail -1)" 400
has "清理" "$(ag POST /plus/bt/db-config/forget "{\"domain\":\"$D\"}" | head -1)" '"removed":true'
[ ! -e "$K" ] && ok "副本目录已删除" || bad "副本目录已删除"
has "再清一次不报错" "$(ag POST /plus/bt/db-config/forget "{\"domain\":\"$D\"}" | head -1)" '"removed":false'

# 收尾：只清自己建的东西
rm -f "$W/wp-config.php" "$W/.env" "$W/config/database.php" "$W/data/common.inc.php"; rmdir "$W/config" "$W/data" 2>/dev/null; rm -rf "$WORK/dbconf-out"
summary
