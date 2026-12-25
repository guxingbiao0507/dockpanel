#!/bin/bash
# 进程守护：启动、被杀后自动拉起、环境变量与用户、停止、放弃重启、删除。
. "$(dirname "$0")/../lib.sh"
G=labguard0001; U=dpplus-guard-$G.service; L=/var/log/dpplus/guard/$G.log
echo "[1] 创建并启动"
R=$(agp /plus/guard/$G '{"name":"实验进程","command":"echo start as $(id -un) msg=$MSG 100%; exec sleep 3600","user":"www-data","env":["MSG=hello world"],"restart_secs":1}')
has "创建" "$R" '"active":"active"'
has "按指定用户与环境变量运行" "$(cat $L)" 'start as www-data msg=hello world 100%'
P1=$(systemctl show $U -p MainPID --value); [ "$P1" -gt 0 ] && ok "有 PID" || bad "有 PID"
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
echo "[6] 删除"
has "删除" "$(ag DELETE /plus/guard/$G)" '"ok":true'
[ ! -e /etc/systemd/system/$U ] && [ ! -e $L ] && ok "文件已清理" || bad "文件已清理"
systemctl is-active $U >/dev/null 2>&1 && bad "进程已停" || ok "进程已停"
summary
