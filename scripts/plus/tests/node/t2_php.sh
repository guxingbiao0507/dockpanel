#!/bin/bash
# 旧版 PHP（容器）：7.4 / 5.6 切换、身份与隔离、上游重渲染后设置仍在。
. "$(dirname "$0")/../lib.sh"
D=php83.dockpanel.test; CONF=/etc/nginx/sites-enabled/$D.conf; ROOT=/var/www/$D/public
cp -a $CONF $WORK/$D.conf.before2
OWNER=$(stat -c %U:%G /var/www/$D); OUID=$(stat -c %u /var/www/$D)
cat > $ROOT/index.php <<'P'
<?php session_start(); header('Content-Type: text/plain');
echo "V=".PHP_VERSION."\nPI=".(isset($_SERVER['PATH_INFO'])?$_SERVER['PATH_INFO']:'')."\n";
echo "UID=".(function_exists('posix_geteuid')?posix_geteuid():'?')."\n";
$f=__DIR__.'/w.txt'; echo "WRITE=".(@file_put_contents($f,'x')!==false?'ok':'no')."\n";
echo "OUTSIDE=".(@file_get_contents('/etc/hostname')===false?'blocked':'readable')."\n";
echo "EXEC=".(function_exists('exec')?'on':'off')."\n";
echo "SESS=".(session_id()?'ok':'no')."\n";
echo "MYSQLI=".(extension_loaded('mysqli')?'y':'n')." PDO=".(extension_loaded('pdo_mysql')?'y':'n')." GD=".(extension_loaded('gd')?'y':'n')." REDIS=".(extension_loaded('redis')?'y':'n')."\n";
P
chown $OWNER $ROOT/index.php

echo "[1] 版本列表"
R=$(ag GET /plus/php/legacy); has "列出 7.4" "$R" '"version":"7.4"'; has "列出 5.6" "$R" '"version":"5.6"'

echo "[*] 网站账号在临时目录的位置放了一个链接"
VIC=/var/lib/dockpanel/plus/test-victim; mkdir -p $VIC; chmod 755 $VIC; chown root:root $VIC; rm -rf /var/www/$D/.dpplus-tmp
runuser -u "$(stat -c %U /var/www/$D)" -- ln -s $VIC /var/www/$D/.dpplus-tmp
R=$(TMO=600 agp /plus/vhost/$D '{"php_version":"7.4"}'); has "拒绝并说明原因" "$R" '可能是一个链接'; has "是 422" "$R" 422
[ "$(stat -c '%U %a' $VIC)" = 'root 755' ] && ok "链接指向的目录没有被改动" || bad "链接指向的目录没有被改动" "$(stat -c '%U %a' $VIC)"
rm -f /var/www/$D/.dpplus-tmp; rmdir $VIC

echo "[2] 站点切到 PHP 7.4"
R=$(TMO=600 agp /plus/vhost/$D '{"php_version":"7.4","pathinfo":true}'); has "保存" "$R" '"ok":true'
C=$(web $D /index.php/a/b); O=$(cat $WORK/web.out); has "200" "$C" 200; has "运行在 7.4" "$O" 'V=7.4.'; has "PATH_INFO" "$O" 'PI=/a/b'
has "以站点属主身份运行" "$O" "UID=$OUID"; has "可写自己的目录" "$O" 'WRITE=ok'; has "读不到站点外文件" "$O" 'OUTSIDE=blocked'
has "危险函数已禁用" "$O" 'EXEC=off'; has "会话可用" "$O" 'SESS=ok'; has "常用扩展齐全" "$O" 'MYSQLI=y PDO=y GD=y'
[ "$(stat -c %u $ROOT/w.txt)" = "$OUID" ] && ok "产生的文件属主正确" || bad "产生的文件属主正确" "$(stat -c %U $ROOT/w.txt)"
has "容器在运行" "$(docker inspect -f '{{.State.Status}}' dpplus-php74)" running
R=$(ag GET /plus/php/legacy); has "列表显示站点归属" "$R" "\"sites\":[\"$D\"]"
has "版本信息" "$(ag GET /plus/php/legacy/7.4/info)" '"version":"7.4.'

echo "[3] 上游重新渲染站点配置后，设置仍然保留"
R=$(ag PUT /nginx/sites/$D "{\"runtime\":\"php\",\"php_socket\":\"unix:/run/php/php8.3-fpm.sock\",\"php_preset\":\"generic\",\"pool_user\":\"${OWNER%%:*}\",\"pool_group\":\"${OWNER##*:}\",\"max_upload_mb\":128}"); has "上游重渲染成功" "$R" '"success":true'; sleep 1
has "标记仍在" "$(cat $CONF)" 'dpplus:begin php'; has "上游改动已生效" "$(cat $CONF)" 'client_max_body_size 128'
C=$(web $D /index.php/a/b); has "仍运行在 7.4" "$(cat $WORK/web.out)" 'V=7.4.'
cp -a $CONF $WORK/$D.conf.rerendered
CF="$(docker info -f '{{.DockerRootDir}}')/containers/$(docker inspect -f '{{.Id}}' dpplus-php74)/config.v2.json"
has "重载不会被当成人为停止（重启服务器后容器能自己起来）" "$(grep -o '"HasBeenManuallyStopped":[a-z]*' "$CF")" 'Stopped":false'
docker stop dpplus-php74 >/dev/null; for i in $(seq 1 45); do sleep 2; [ "$(docker inspect -f '{{.State.Status}}' dpplus-php74)" = running ] && break; done; sleep 2
C=$(web $D /index.php/a/b); has "容器停了会自动拉起" "$(cat $WORK/web.out)" 'V=7.4.'
docker rm -f dpplus-php74 >/dev/null; for i in $(seq 1 45); do sleep 2; [ "$(docker inspect -f '{{.State.Status}}' dpplus-php74 2>/dev/null)" = running ] && break; done; sleep 2
C=$(web $D /index.php/a/b); has "容器被删掉会自动重建" "$(cat $WORK/web.out)" 'V=7.4.'

echo "[*] 上传上限：nginx 跟着 PHP 的设置放宽"
R=$(TMO=600 agp /plus/vhost/$D '{"php_version":"7.4","php":{"upload_max_mb":200}}'); has "保存" "$R" '"ok":true'
echo '<?php echo "GOT=".($_FILES["f"]["size"]??"none");' > $ROOT/up.php; chown $OWNER $ROOT/up.php; truncate -s 150M $WORK/up.bin
has "150 MB 的文件能传上去" "$(curl -s -m 100 -H "Host: $D" -F "f=@$WORK/up.bin" http://$IP/up.php)" "GOT=$((150*1048576))"
R=$(TMO=600 agp /plus/vhost/$D '{"php_version":"7.4"}'); [ "$(grep -c '^ *client_max_body_size' $CONF)" = 1 ] && has "改小后回到网站自己的上限" "$(grep '^ *client_max_body_size' $CONF)" '128m' || bad "改小后回到网站自己的上限"
rm -f $WORK/up.bin $ROOT/up.php

echo "[*] 名字只差一个连字符的两个站点，各用各的进程池"
# 建站点要占用真实域名和证书，这里直接照现有站点的配置复制两份
H1=dev-api.dockpanel.test; H2=dev.api.dockpanel.test; PD=/var/lib/dockpanel/plus/php/7.4/pool.d; SU=${OWNER%%:*}
for h in $H1 $H2; do
  mkdir -p /var/www/$h/public; echo "<?php echo 'DIR='.__DIR__.' V='.PHP_VERSION;" > /var/www/$h/public/index.php; chown -R $OWNER /var/www/$h
  sed "s/$D/$h/g" $WORK/$D.conf.before2 > /etc/nginx/sites-enabled/$h.conf
done
nginx -t >/dev/null 2>&1 && nginx -s reload
for h in $H1 $H2; do has "$h 切到 7.4" "$(TMO=600 agp /plus/vhost/$h '{"php_version":"7.4","waf":{"enabled":true,"cc_rate":50}}')" '"ok":true'; done
for h in $H1 $H2; do web $h /index.php >/dev/null; has "$h 用自己的池" "$(cat $WORK/web.out)" "DIR=/var/www/$h/public V=7.4."; done
# 装作是旧版本留下的：两个站点的池文件同名，后保存的那个占着，两份配置都指向它
NEW=$(basename "$(grep -l "^; domain=$H1\$" $PD/*.conf)" .conf); OLD=dev_api_dockpanel_test
sed "s/$NEW/$OLD/g" $PD/$NEW.conf > $PD/$OLD.conf; rm -f $PD/$NEW.conf
sed -i "s/$NEW/$OLD/g" /etc/nginx/sites-enabled/$H1.conf; sed -i '/dpplus:begin http/,/dpplus:end/d' /etc/nginx/sites-enabled/$H1.conf
sed -i '/dpp_/d' /etc/nginx/sites-enabled/$H1.conf; nginx -t >/dev/null 2>&1 && nginx -s reload
docker exec dpplus-php74 sh -c 'kill -USR2 1'; sleep 2
web $H2 /index.php >/dev/null; hasnt "旧版本的毛病重现：另一个站点打不开" "$(cat $WORK/web.out)" "DIR=/var/www/$H2/public"
systemctl restart dockpanel-agent
for i in $(seq 1 45); do sleep 2; [ -e $PD/$NEW.conf ] && grep -q "^; domain=$H2\$" $PD/$OLD.conf && grep -q "$NEW" /etc/nginx/sites-enabled/$H1.conf && break; done; sleep 3
for h in $H1 $H2; do web $h /index.php >/dev/null; has "换上新版本后 $h 自动修好" "$(cat $WORK/web.out)" "DIR=/var/www/$h/public V=7.4."; done
R=$(ag DELETE /nginx/sites/$H1); sleep 3
web $H2 /index.php >/dev/null; has "删掉一个，另一个不受影响" "$(cat $WORK/web.out)" "DIR=/var/www/$H2/public"
[ -z "$(grep -l "^; domain=$H1\$" $PD/*.conf)" ] && ok "删掉的站点没有留下池" || bad "删掉的站点没有留下池"
ag DELETE /nginx/sites/$H2 >/dev/null; sleep 3
rm -f /etc/nginx/sites-enabled/$H1.conf /etc/nginx/sites-enabled/$H2.conf; rm -rf "/var/www/$H1" "/var/www/$H2"; nginx -s reload; sleep 1

echo "[4] 切到 PHP 5.6"
R=$(TMO=600 agp /plus/vhost/$D '{"php_version":"5.6"}'); has "保存" "$R" '"ok":true'
C=$(web $D /); O=$(cat $WORK/web.out); has "运行在 5.6" "$O" 'V=5.6.'; has "5.6 身份正确" "$O" "UID=$OUID"
[ ! -e /var/lib/dockpanel/plus/php/7.4/pool.d/php83_dockpanel_test.conf ] && ok "7.4 的进程池已移除" || bad "7.4 的进程池已移除"

echo "[5] 仍有站点使用时不能卸载；php.ini 写错会被拒绝"
has "卸载被拒绝" "$(ag DELETE /plus/php/legacy/5.6)" 409
R=$(ag PUT /plus/php/legacy/5.6/ini '{"ini":"memory_limit = 300M\nupload_max_filesize = 99M\n"}'); has "修改 ini" "$R" '"ok":true'; sleep 2
cat > $ROOT/i.php <<'P'
<?php echo "UP=".ini_get('upload_max_filesize');
P
chown $OWNER $ROOT/i.php; C=$(web $D /i.php); has "ini 已生效（池设置优先级更高的项除外）" "$(cat $WORK/web.out)" 'UP=50M'

echo "[6] 回到面板自带 PHP，并卸载旧版本"
R=$(agp /plus/vhost/$D '{}'); has "清空" "$R" '"ok":true'
C=$(web $D /); has "回到 8.3" "$(cat $WORK/web.out)" 'V=8.3.'
has "运行时写错的 ini 被拒" "$(ag PUT /plus/php/legacy/5.6/ini '{"ini":"memory_limit = (((\n"}')" 422
docker stop dpplus-php56 >/dev/null; BEFORE=$(ag GET /plus/php/legacy/5.6/ini)
R=$(ag PUT /plus/php/legacy/5.6/ini '{"ini":"memory_limit = (((\n"}'); has "没在运行时写错的 ini 也被拒" "$R" 422; [ "$(ag GET /plus/php/legacy/5.6/ini)" = "$BEFORE" ] && ok "内容没有变" || bad "内容没有变"
R=$(ag PUT /plus/php/legacy/5.6/ini '{"ini":"memory_limit = 200M\n"}'); has "写对的能保存，并且检查过" "$R" '"checked":true'
has "卸载 5.6" "$(ag DELETE /plus/php/legacy/5.6)" '"ok":true'
has "卸载 7.4" "$(ag DELETE /plus/php/legacy/7.4)" '"ok":true'
[ -z "$(docker ps -aq --filter name=dpplus-php)" ] && ok "容器已清理" || bad "容器已清理"
rm -f $ROOT/w.txt $ROOT/i.php; rm -rf /var/www/$D/.dpplus-tmp
summary
