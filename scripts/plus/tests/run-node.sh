#!/bin/bash
# 运行 Plus 的节点测试。用法：run-node.sh [套件名…]   不带参数时全部运行。
# 只能在标记为测试节点的机器上运行（见 README.md）。每套输出一行结果，任何一套失败则整体失败；
# 失败套件的完整输出保存在 $DPPLUS_WORK（默认 /root/.dpplus-tests）下的 <套件名>.log。
HERE=$(cd "$(dirname "$0")" && pwd)
. "$HERE/lib.sh"
ALL="t1_vhost t2_php t3_cron t4_edge t5_pages t6_guard t7_workers t10_offsite t11_btinbox t12_dbconf t13_traffic t14_region t15_update"
rc=0
for t in ${@:-$ALL}; do
  [ -f "$HERE/node/$t.sh" ] || { echo "$t: 没有这个套件"; rc=1; continue; }
  bash "$HERE/node/$t.sh" > "$WORK/$t.log" 2>&1; code=$?
  printf '%s: %s\n' "$t" "$(grep -E '^== [0-9]+ passed' "$WORK/$t.log" | tail -1)"
  if [ $code -ne 0 ]; then rc=1; grep -E '^\s+FAIL' -A 2 "$WORK/$t.log" | head -60; [ -n "$(grep -E '^== ' "$WORK/$t.log")" ] || tail -20 "$WORK/$t.log"; fi
done
exit $rc
