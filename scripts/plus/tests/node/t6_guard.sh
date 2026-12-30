#!/bin/bash
# 进程守护：启动、被杀后自动拉起、环境变量与用户、停止、放弃重启、删除。
. "$(dirname "$0")/../lib.sh"
G=labguard0001; U=dpplus-guard-$G.service; L=/var/log/dpplus/guard/$G.log
echo "[1] 创建并启动"
R=$(agp /plus/guard/$G '{"name":"实验进程","command":"echo start as $(id -un) msg=$MSG 100%; printf %s \"$SECRET\" > /tmp/dpplus-guard-env; exec sleep 3600","user":"www-data","env":["MSG=hello world","SECRET=a\"b\\c $HOME 100% #x"],"restart_secs":1}')
has "创建" "$R" '"active":"active"'
has "按指定用户与环境变量运行" "$(cat $L)" 'start as www-data msg=hello world 100%'
runuser -u www-data -- cat $L >/dev/null 2>&1 && bad "网站账号读不到守护进程的输出" || ok "网站账号读不到守护进程的输出"
P1=$(systemctl show $U -p MainPID --value); [ "$P1" -gt 0 ] && ok "有 PID" || bad "有 PID"
[ "$(cat /tmp/dpplus-guard-env)" = 'a"b\c $HOME 100% #x' ] && ok "变量里的特殊字符原样传入" || bad "变量里的特殊字符原样传入" "$(cat /tmp/dpplus-guard-env)"; rm -f /tmp/dpplus-guard-env
EF=/etc/dockpanel/plus/guard/$G.env
hasnt "谁都能读的单元文件里没有变量" "$(cat /etc/systemd/system/$U)" 'MSG='; hasnt "systemctl show 也看不到" "$(systemctl show $U -p Environment)" 'hello'
[ "$(stat -c '%a %U' $EF)" = '600 root' ] && ok "变量文件只有 root 能读" || bad "变量文件只有 root 能读" "$(stat -c '%a %U' $EF)"
echo "[2] 被杀后自动拉起"
kill -9 $P1; sleep 3
P2=$(systemctl show $U -p MainPID --value); [ "$P2" -gt 0 ] && [ "$P2" != "$P1" ] && ok "新进程已拉起" || bad "新进程已拉起 ($P1 -> $P2)"
has "列表显示重启次数" "$(ag GET /plus/guard)" '"restarts":1'
echo "[3] 停止 / 启动 / 日志"
has "停止" "$(ag POST /plus/guard/$G/stop)" '"active":"inactive"'
has "启动" "$(ag POST /plus/guard/$G/start)" '"active":"active"'
has "日志接口" "$(ag GET /plus/guard/$G/log)" 'start as www-data'
has "非法操作被拒" "$(ag POST /plus/guard/$G/explode)" '不支持'
echo "[4] 非法定义"
has "多行命令被拒" "$(agp /plus/guard/labguard0002 '{"name":"x","command":"a\nb"}')" '单行'
has "不存在的用户被拒" "$(agp /plus/guard/labguard0002 '{"name":"x","command":"sleep 1","user":"nosuch_dp"}')" '没有这个用户'
[ ! -e /etc/systemd/system/dpplus-guard-labguard0002.service ] && ok "被拒的定义没有留下文件" || bad "被拒的定义没有留下文件"
echo "[5] 反复失败后放弃"
R=$(agp /plus/guard/$G '{"name":"实验进程","command":"exit 3","restart_secs":1,"max_restarts":2}'); sleep 5
has "达到上限后停止重启" "$(systemctl show $U -p ActiveState --value)" failed
R=$(agp /plus/guard/$G '{"name":"实验进程","command":"exec sleep 3600","restart_secs":1,"max_restarts":2,"env":["K=v1"]}'); has "放弃之后改好命令再保存能启动" "$R" '"active":"active"'
# 旧版本把变量写在单元文件里：代理程序重启后挪走，进程不受影响
P1=$(systemctl show $U -p MainPID --value); sed -i 's|^EnvironmentFile=.*|Environment="K=v1"|' /etc/systemd/system/$U; rm -f $EF
systemctl restart dockpanel-agent; for i in $(seq 1 30); do sleep 1; [ "$(ag GET /plus/guard | tail -1)" = 200 ] && break; done; sleep 2
hasnt "旧单元文件里的变量已挪走" "$(cat /etc/systemd/system/$U)" 'K=v1'; has "挪到了变量文件" "$(cat $EF)" 'K="v1"'
[ "$(systemctl show $U -p MainPID --value)" = "$P1" ] && ok "进程没有被重启" || bad "进程没有被重启"
echo "[6] 删除"
has "删除" "$(ag DELETE /plus/guard/$G)" '"ok":true'
[ ! -e /etc/systemd/system/$U ] && [ ! -e $L ] && [ ! -e $EF ] && ok "文件已清理" || bad "文件已清理"
systemctl is-active $U >/dev/null 2>&1 && bad "进程已停" || ok "进程已停"
echo "[*] 节点程序不会自己换成原版"
R=$(ag POST /panel/update '{"target_version":"v9.9.9"}'); has "更新请求被拒并说明" "$R" 'Plus 功能全部消失'
hasnt "没有更新在进行" "$(ag GET /panel/update/status)" '"in_flight"'
summary
