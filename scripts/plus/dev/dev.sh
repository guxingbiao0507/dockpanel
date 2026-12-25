#!/usr/bin/env bash
# Plus 的本地环境：一条命令在自己的电脑上起一套面板。macOS、Linux、Windows（Git Bash 或 WSL）通用，只需要 Docker。
# 用法见 `dev.sh help`，说明见 docs/plus/dev-environment.md。
set -euo pipefail
export MSYS_NO_PATHCONV=1                       # Git Bash 不要改写传给容器的 /路径
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
IN=/src/scripts/plus/dev/in; T=/src/scripts/plus/tests
if [ "${DPPLUS_MIRROR:-}" = cn ]; then          # 国内网络：镜像、apt、crates、npm 都走国内源
  export DPPLUS_RUST_IMAGE="${DPPLUS_RUST_IMAGE:-docker.m.daocloud.io/library/rust:1-bookworm}"
  export DPPLUS_NODE_IMAGE="${DPPLUS_NODE_IMAGE:-docker.m.daocloud.io/library/node:22-bookworm-slim}"
fi
PORT="${DPPLUS_HTTPS_PORT:-18443}"
command -v docker >/dev/null 2>&1 || { echo "没有找到 docker。请先安装并启动 Docker Desktop（macOS / Windows）或 Docker Engine（Linux）。"; exit 1; }
docker info >/dev/null 2>&1 || { echo "docker 没有在运行，或当前用户没有权限使用它。"; exit 1; }
dc() { docker compose -f "$HERE/compose.yml" "$@"; }
node() { docker exec dpplus-dev-node "$@"; }
running() { [ "$(docker inspect -f '{{.State.Running}}' dpplus-dev-node 2>/dev/null)" = true ] || { echo "环境没有在运行，先执行：dev.sh up（或 dev.sh start）"; exit 1; }; }
url() { echo; echo "面板地址：https://127.0.0.1:$PORT   （自签名证书，浏览器会提示不安全，选择继续访问）"; echo "登录信息：dev.sh password"; }
build() { # agent|api|web|all
  case "${1:-all}" in
    agent|api) docker exec dpplus-dev-builder bash $IN/build.sh "$1" ;;
    web) docker exec dpplus-dev-web bash $IN/build-web.sh build ;;
    all) docker exec dpplus-dev-builder bash $IN/build.sh all; docker exec dpplus-dev-web bash $IN/build-web.sh build ;;
    *) echo "不认识的目标：$1（agent、api、web、all）"; exit 2 ;;
  esac
}
ready_for_tests() { node bash $IN/ready.sh; }

case "${1:-help}" in
  up)       # 第一次：建环境、装面板、编译 Plus 并换上去。之后再执行只做没做完的部分。
    dc up -d --build
    node bash $IN/install.sh
    build all
    node bash $IN/deploy.sh all
    node bash $IN/admin.sh
    url ;;
  build)    running; build "${2:-all}" ;;
  deploy)   running; node bash $IN/deploy.sh "${2:-all}" ;;
  apply)    running; build "${2:-all}"; node bash $IN/deploy.sh "${2:-all}" ;;     # 改完代码后：编译并换上去
  test)     running
    case "${2:-}" in
      unit)  docker exec dpplus-dev-builder bash $IN/build.sh all test plus:: ;;
      node)  ready_for_tests; node bash $T/run-node.sh "${@:3}" ;;
      panel) ready_for_tests; node bash $T/run-panel.sh "${@:3}" ;;
      *) echo "用法：dev.sh test unit | node [套件…] | panel [套件…]"; exit 2 ;;
    esac ;;
  url)      running; url ;;
  password) running; node bash $IN/admin.sh show ;;
  status)   dc ps; running; node systemctl is-active dockpanel-agent dockpanel-api nginx | paste -sd' ' -; url ;;
  shell)    running; docker exec -it dpplus-dev-node bash ;;
  logs)     running; node journalctl -u "dockpanel-${2:-api}" --no-pager -n "${3:-80}" ;;
  stop)     dc stop ;;
  start)    dc start; url ;;
  destroy)  # 删除整个环境，包括里面的站点、数据库和编译缓存
    if [ "${2:-}" != --yes ]; then
      read -r -p "这会删除本地环境的三个容器和四个数据卷（里面的站点、数据库、编译缓存都会丢失）。输入 yes 继续：" a; [ "$a" = yes ] || { echo "已取消"; exit 0; }
    fi
    dc down -v ;;
  help|-h|--help|*)
    cat <<'TXT'
Plus 本地环境（只需要 Docker）

  dev.sh up                    第一次运行：建环境、装面板、编译并部署 Plus（约 20–40 分钟，之后是增量）
  dev.sh apply [agent|api|web|all]   改完代码后：编译并换到面板上
  dev.sh build [..] / deploy [..]    只编译 / 只部署
  dev.sh test unit                   单元测试
  dev.sh test node [套件…]           节点测试（scripts/plus/tests/node）
  dev.sh test panel [套件…]          面板级测试（scripts/plus/tests/panel）
  dev.sh url | password | status     面板地址 / 测试管理员的登录信息 / 运行状态
  dev.sh shell | logs [api|agent]    进节点的命令行 / 看服务日志
  dev.sh stop | start                停下 / 再启动（数据都在）
  dev.sh destroy                     删除整个环境

环境变量：DPPLUS_MIRROR=cn 使用国内镜像源；DPPLUS_HTTPS_PORT（默认 18443）、DPPLUS_HTTP_PORT（默认 18480）改端口。
TXT
    ;;
esac
