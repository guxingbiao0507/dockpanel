#!/bin/bash
# 运行 Plus 的面板级测试：经面板接口走完整链路（面板 → 后端 → 代理程序），再在节点上核对结果。
# 用法：run-panel.sh [套件名…]   不带参数时全部运行。需要 setup-node.sh 和 setup-panel.sh 准备好的测试节点。
# 每套输出一行结果，任何一套失败则整体失败；完整输出保存在 $DPPLUS_WORK（默认 /root/.dpplus-tests）下的 <套件名>.log。
HERE=$(cd "$(dirname "$0")" && pwd)
. "$HERE/lib.sh"
ALL="p1_api p2_btimport p3_dbconf p4_btapi p5_offsite p6_access p7_safety p8_keep p9_ops p10_traffic p11_sso p12_update p13_join p14_fleet p15_notify p16_batch"
rc=0
for t in ${@:-$ALL}; do
  [ -f "$HERE/panel/$t.py" ] || { echo "$t: 没有这个套件"; rc=1; continue; }
  PYTHONIOENCODING=utf-8 python3 "$HERE/panel/$t.py" > "$WORK/$t.log" 2>&1; code=$?
  printf '%s: %s\n' "$t" "$(grep -E '^== [0-9]+ passed' "$WORK/$t.log" | tail -1)"
  if [ $code -ne 0 ]; then rc=1; grep -E '^\s+FAIL' -A 2 "$WORK/$t.log" | head -60; [ -n "$(grep -E '^== ' "$WORK/$t.log")" ] || tail -20 "$WORK/$t.log"; fi
done
exit $rc
