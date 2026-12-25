# Plus 的本地环境，Windows PowerShell 入口。命令和 dev.sh 相同，见 `dev.ps1 help` 和 docs/plus/dev-environment.md。
# 有 Docker Desktop 时直接用它；没有、但 WSL 里装了 Docker 时，转到 WSL 里执行 dev.sh。
param([Parameter(Position = 0)][string]$Command = "help", [Parameter(Position = 1, ValueFromRemainingArguments = $true)][string[]]$Rest)
$ErrorActionPreference = "Stop"
$Here = Split-Path -Parent $MyInvocation.MyCommand.Path
if ($null -eq $Rest) { $Rest = @() }

if (-not (Get-Command docker -ErrorAction SilentlyContinue)) {
    if (Get-Command wsl -ErrorAction SilentlyContinue) {
        # WSL 的默认用户不一定能用 docker：不行就换 root
        $as = @()
        & wsl sh -c "docker info >/dev/null 2>&1"
        if ($LASTEXITCODE -ne 0) { & wsl -u root sh -c "docker info >/dev/null 2>&1"; if ($LASTEXITCODE -eq 0) { $as = @("-u", "root") } else { Write-Host "WSL 里的 docker 没有在运行。"; exit 1 } }
        $p = (& wsl wslpath -a ($Here -replace '\\', '/')).Trim()
        $envs = @()
        foreach ($n in "DPPLUS_MIRROR", "DPPLUS_HTTPS_PORT", "DPPLUS_HTTP_PORT", "DPPLUS_NODE_MEM") { $v = [Environment]::GetEnvironmentVariable($n); if ($v) { $envs += "$n=$v" } }
        & wsl @as env @envs bash "$p/dev.sh" $Command @Rest
        exit $LASTEXITCODE
    }
    Write-Host "没有找到 docker。请先安装并启动 Docker Desktop，或在 WSL 里安装 Docker。"; exit 1
}

if ($env:DPPLUS_MIRROR -eq "cn") {
    if (-not $env:DPPLUS_RUST_IMAGE) { $env:DPPLUS_RUST_IMAGE = "docker.m.daocloud.io/library/rust:1-bookworm" }
    if (-not $env:DPPLUS_NODE_IMAGE) { $env:DPPLUS_NODE_IMAGE = "docker.m.daocloud.io/library/node:22-bookworm-slim" }
}
$Port = if ($env:DPPLUS_HTTPS_PORT) { $env:DPPLUS_HTTPS_PORT } else { "18443" }
$In = "/src/scripts/plus/dev/in"; $T = "/src/scripts/plus/tests"
function Dc { & docker compose -f "$Here\compose.yml" @args; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE } }
function Node { & docker exec dpplus-dev-node @args; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE } }
function Running { $s = & docker inspect -f "{{.State.Running}}" dpplus-dev-node 2>$null; if ($s -ne "true") { Write-Host "环境没有在运行，先执行：dev.ps1 up（或 dev.ps1 start）"; exit 1 } }
function Url { Write-Host ""; Write-Host "面板地址：https://127.0.0.1:$Port   （自签名证书，浏览器会提示不安全，选择继续访问）"; Write-Host "登录信息：dev.ps1 password" }
function Build([string]$What) {
    if (-not $What) { $What = "all" }
    if ($What -in "agent", "api", "all") { & docker exec dpplus-dev-builder bash "$In/build.sh" $What; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE } }
    if ($What -in "web", "all") { & docker exec dpplus-dev-web bash "$In/build-web.sh" build; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE } }
    if ($What -notin "agent", "api", "web", "all") { Write-Host "不认识的目标：$What（agent、api、web、all）"; exit 2 }
}
function ReadyForTests { Node bash "$In/ready.sh" }
$First = if ($Rest.Count -gt 0) { $Rest[0] } else { "" }
$Others = if ($Rest.Count -gt 1) { $Rest[1..($Rest.Count - 1)] } else { @() }

switch ($Command) {
    "up" { Dc up -d --build; Node bash "$In/install.sh"; Build "all"; Node bash "$In/deploy.sh" all; Node bash "$In/admin.sh"; Url }
    "build" { Running; Build $First }
    "deploy" { Running; Node bash "$In/deploy.sh" $(if ($First) { $First } else { "all" }) }
    "apply" { Running; Build $First; Node bash "$In/deploy.sh" $(if ($First) { $First } else { "all" }) }
    "test" {
        Running
        switch ($First) {
            "unit" { & docker exec dpplus-dev-builder bash "$In/build.sh" all test "plus::"; exit $LASTEXITCODE }
            "node" { ReadyForTests; & docker exec dpplus-dev-node bash "$T/run-node.sh" @Others; exit $LASTEXITCODE }
            "panel" { ReadyForTests; & docker exec dpplus-dev-node bash "$T/run-panel.sh" @Others; exit $LASTEXITCODE }
            default { Write-Host "用法：dev.ps1 test unit | node [套件…] | panel [套件…]"; exit 2 }
        }
    }
    "url" { Running; Url }
    "password" { Running; Node bash "$In/admin.sh" show }
    "status" { Dc ps; Running; Node systemctl is-active dockpanel-agent dockpanel-api nginx; Url }
    "shell" { Running; & docker exec -it dpplus-dev-node bash }
    "logs" { Running; Node journalctl -u "dockpanel-$(if ($First) { $First } else { 'api' })" --no-pager -n 80 }
    "stop" { Dc stop }
    "start" { Dc start; Url }
    "destroy" {
        if ($First -ne "--yes") {
            $a = Read-Host "这会删除本地环境的三个容器和四个数据卷（里面的站点、数据库、编译缓存都会丢失）。输入 yes 继续"
            if ($a -ne "yes") { Write-Host "已取消"; exit 0 }
        }
        Dc down -v
    }
    default {
        Write-Host @"
Plus 本地环境（只需要 Docker）

  dev.ps1 up                    第一次运行：建环境、装面板、编译并部署 Plus（约 20-40 分钟，之后是增量）
  dev.ps1 apply [agent|api|web|all]   改完代码后：编译并换到面板上
  dev.ps1 build [..] / deploy [..]    只编译 / 只部署
  dev.ps1 test unit                   单元测试
  dev.ps1 test node [套件…]           节点测试
  dev.ps1 test panel [套件…]          面板级测试
  dev.ps1 url | password | status     面板地址 / 测试管理员的登录信息 / 运行状态
  dev.ps1 shell | logs [api|agent]    进节点的命令行 / 看服务日志
  dev.ps1 stop | start                停下 / 再启动（数据都在）
  dev.ps1 destroy                     删除整个环境

环境变量：DPPLUS_MIRROR=cn 使用国内镜像源；DPPLUS_HTTPS_PORT（默认 18443）、DPPLUS_HTTP_PORT（默认 18480）改端口。
"@
    }
}
