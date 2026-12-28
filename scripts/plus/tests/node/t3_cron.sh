#!/bin/bash
# 服务器级计划任务：创建、立即执行、日志、失败/超时、非 root 用户、删除。
. "$(dirname "$0")/../lib.sh"
J=labtask01; F=labtask02; T=labtask03; U=labtask04
mk() { python3 -c 'import json,sys; print(json.dumps(dict(name=sys.argv[1],schedule=sys.argv[2],script=sys.argv[3],timeout_secs=int(sys.argv[4]),user=sys.argv[5])))' "$@"; }
echo "[1] 周期校验"
has "合法周期" "$(ag POST /plus/cron/check '{"schedule":"*/5 2-4 * * 1-5"}')" 'Mon,Tue,Wed,Thu,Fri *-*-* 2..4:0/5:00'
has "给出下次执行时间" "$(ag POST /plus/cron/check '{"schedule":"0 3 * * *"}')" '"next":["'
has "非法周期 400" "$(ag POST /plus/cron/check '{"schedule":"61 * * * *"}')" 400
echo "[2] 创建并立即执行"
R=$(ag PUT /plus/cron/$J "$(mk 实验任务 '* * * * *' $'echo hello-$(id -un)\ndate +%s > '"$WORK/cron.stamp" 60 root)"); has "创建" "$R" '"ok":true'
has "定时器已启用" "$(systemctl is-enabled dpplus-cron-$J.timer)" enabled; has "定时器在等待" "$(systemctl is-active dpplus-cron-$J.timer)" active
has "启动" "$(ag POST /plus/cron/$J/run)" '"ok":true'; sleep 3
R=$(ag GET /plus/cron/$J/history); has "有执行记录" "$R" '"status":"ok"'; has "输出被记录" "$R" 'hello-root'
LOG=$(printf '%s' "$R" | python3 -c 'import sys,json; print(json.loads(sys.stdin.read().rsplit("\n",1)[0])["runs"][0]["log"])')
has "读取日志" "$(ag GET "/plus/cron/$J/log?file=$LOG")" 'hello-root'
[ -s /var/log/dpplus/cron/$J/$LOG ] && ok "日志文件在" || bad "日志文件在"
for f in /var/log/dpplus/cron/$J/$LOG /var/lib/dockpanel/plus/cron/$J.jsonl; do runuser -u www-data -- cat $f >/dev/null 2>&1 && bad "网站账号读不到 $(basename $(dirname $f)) 里的输出" || ok "网站账号读不到 $(basename $(dirname $f)) 里的输出"; done
has "拒绝越权日志名" "$(ag GET "/plus/cron/$J/log?file=../../../etc/passwd")" 400
ag PUT /plus/cron/$F "$(mk 读输入 '0 0 1 1 *' $'cat\necho after-cat' 60 root)" >/dev/null; ag POST /plus/cron/$F/run >/dev/null; sleep 3
has "会读输入的命令不会吃掉后面的脚本" "$(ag GET /plus/cron/$F/history)" 'after-cat'; ag DELETE /plus/cron/$F >/dev/null
echo "[3] 失败与超时"
ag PUT /plus/cron/$F "$(mk 失败任务 '0 0 1 1 *' 'echo boom >&2; exit 7' 60 root)" >/dev/null; ag POST /plus/cron/$F/run >/dev/null
ag PUT /plus/cron/$T "$(mk 超时任务 '0 0 1 1 *' 'sleep 300 & sleep 300' 5 root)" >/dev/null; ag POST /plus/cron/$T/run >/dev/null
ag PUT /plus/cron/$U "$(mk 普通用户 '0 0 1 1 *' 'id -un; touch /etc/dpplus-should-fail 2>&1' 60 www-data)" >/dev/null; ag POST /plus/cron/$U/run >/dev/null
sleep 14
R=$(ag GET /plus/cron/$F/history); has "失败状态" "$R" '"status":"fail"'; has "退出码 7" "$R" '"exit_code":7'; has "错误输出被记录" "$R" boom
R=$(ag GET /plus/cron/$T/history); has "超时状态" "$R" '"status":"timeout"'
[ -z "$(pgrep -f 'sleep 300')" ] && ok "超时后子进程全部清理" || bad "超时后子进程全部清理" "$(pgrep -af 'sleep 300')"
R=$(ag GET /plus/cron/$U/history); has "以 www-data 运行" "$R" 'www-data'; [ ! -e /etc/dpplus-should-fail ] && ok "普通用户无 root 权限" || bad "普通用户无 root 权限"
has "不存在的用户被拒" "$(ag PUT /plus/cron/labtask05 "$(mk x '* * * * *' 'true' 60 nosuchuser)")" 400
mv /etc/dockpanel/plus/cron/$F.sh $WORK/$F.sh; ag POST /plus/cron/$F/run >/dev/null; sleep 2
R=$(ag GET /plus/cron/$F/history); has "没能运行起来也留下失败记录" "$R" '任务没有运行：无法准备脚本'
has "面板收集结果时看得到它" "$(ag GET "/plus/cron/results?since=0")" '任务没有运行'; mv $WORK/$F.sh /etc/dockpanel/plus/cron/$F.sh
echo "[*] 运行途中被结束"
K=labtask06; O=labtask07
has "日写 */2 时，日和星期都要满足" "$(ag POST /plus/cron/check '{"schedule":"0 3 */2 * 1"}')" '"calendar":["Mon *-*-1/2 3:0:00"]'
ag PUT /plus/cron/$K "$(mk 被停掉 '0 0 1 1 *' 'echo began; sleep 200' 300 root)" >/dev/null; ag POST /plus/cron/$K/run >/dev/null
ag PUT /plus/cron/$O "$(mk 吃内存 '0 0 1 1 *' 'echo began; python3 -c "x=bytearray(300*1024*1024); print(len(x))"' 60 root)" >/dev/null
systemctl set-property --runtime dpplus-cron-$O.service MemoryMax=60M MemorySwapMax=0; ag POST /plus/cron/$O/run >/dev/null; sleep 4
hasnt "还在运行的不会被当成中断" "$(ag GET /plus/cron/$K/history)" '"status"'
systemctl stop dpplus-cron-$K.service 2>/dev/null
for i in $(seq 1 30); do sleep 1; ag GET /plus/cron/$K/history | grep -q status && ag GET /plus/cron/$O/history | grep -q status && break; done
R=$(ag GET /plus/cron/$K/history); has "被停掉的留下失败记录" "$R" '"status":"fail"'; has "并说明原因" "$R" '任务没有跑完：它在运行途中被外部结束了'; has "之前的输出还在" "$R" 'began'
R=$(ag GET /plus/cron/$O/history); has "内存用尽的说明是内存" "$R" '任务没有跑完：内存用尽'
has "面板收集结果时看得到" "$(ag GET "/plus/cron/results?since=0")" '内存用尽'
[ -z "$(ls /run/dpplus-cron | grep -E "$K|$O")" ] && ok "没有留下脚本副本" || bad "没有留下脚本副本"
sleep 21; [ "$(ag GET /plus/cron/$K/history | grep -o '"status"' | wc -l)" = 1 ] && ok "同一次只记一条" || bad "同一次只记一条"
systemctl revert dpplus-cron-$O.service 2>/dev/null; ag DELETE /plus/cron/$K >/dev/null; ag DELETE /plus/cron/$O >/dev/null
echo "[4] 到点自动执行（等待下一分钟）"
rm -f $WORK/cron.stamp; sleep $((62 - 10#$(date +%S)))
[ -s $WORK/cron.stamp ] && ok "定时器按时触发" || bad "定时器按时触发"
R=$(ag GET "/plus/cron/results?since=0"); has "结果汇总接口" "$R" '"status":"timeout"'
has "列表含下次执行时间" "$(ag GET /plus/cron)" '"next":"'
echo "[5] 停用与删除"
R=$(ag PUT /plus/cron/$J "$(mk 实验任务 '* * * * *' 'true' 60 root | sed 's/}$/,"enabled":false}/')"); has "停用" "$R" '"ok":true'
has "定时器已停" "$(systemctl is-active dpplus-cron-$J.timer)" inactive
for x in $J $F $T $U; do ag DELETE /plus/cron/$x >/dev/null; done
[ -z "$(systemctl list-units --all --plain --no-legend 'dpplus-cron-labtask*')" ] && ok "systemd 里没有留下失败记录" || bad "systemd 里没有留下失败记录"
[ -z "$(ls /etc/systemd/system/ | grep dpplus-cron)" ] && ok "单元文件已清理" || bad "单元文件已清理"
[ -z "$(ls /etc/dockpanel/plus/cron/ 2>/dev/null)" ] && ok "任务文件已清理" || bad "任务文件已清理"
rm -f $WORK/cron.stamp
summary
