#!/bin/bash
# 旧版 PHP 的镜像拉不到时，在节点上核对其余配置真的生效了。
. "$(dirname "$0")/../lib.sh"
A=btnoimg.dockpanel.test; O=$WORK/web.out
C=$(web $A /goods/list); has "伪静态已生效" "$(cat $O)" 'path=/goods/list'; has "先用面板自带的 PHP 8.3 运行" "$(cat $O)" 'php=8.3'
C=$(web $A /upstream/hello.txt); has "反代已生效" "$(cat $O)" 'backend-says-hi'
summary
