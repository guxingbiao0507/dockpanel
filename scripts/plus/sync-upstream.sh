#!/usr/bin/env bash
# 把原版（ovexro/dockpanel）的新提交合并进 plus 分支。
#
# 用法：scripts/plus/sync-upstream.sh [--push | --check]
#   不带参数：只在本地合并，方便先编译测试；
#   --push  ：合并成功后把 main（原版镜像）和 plus 推到你的仓库；
#   --check ：只检查钩子是否都还在，不拉取、不合并、不切分支。
#
# 分支约定：
#   main  永远等于原版 main，不放自己的提交；
#   plus  = 原版 + Plus 增强，日常开发都在这里。
set -euo pipefail
UPSTREAM_URL="https://github.com/ovexro/dockpanel"
cd "$(git rev-parse --show-toplevel)"

# 钩子是否都还在：任何一个丢了，Plus 功能会悄悄失效。
hooks() {
  missing=0
  check() { grep -qF -- "$2" "$1" || { echo "缺少钩子：$1 → $2" >&2; missing=1; }; }
  check panel/agent/src/main.rs 'mod plus;'
  check panel/agent/src/main.rs 'plus::oneshot(&argv)'
  check panel/agent/src/main.rs '.merge(plus::router())'
  check panel/agent/src/main.rs 'tokio::spawn(plus::startup())'
  check panel/agent/src/services/nginx.rs 'crate::plus::vhost::decorate(domain, text)'
  check panel/agent/src/services/nginx.rs 'crate::plus::vhost::on_site_removed(domain)'
  check panel/agent/src/routes/nginx.rs 'crate::plus::vhost::on_site_renamed('
  [ "$(grep -cF 'crate::plus::domains::plus_holds(' panel/agent/src/routes/nginx.rs)" = 3 ] || { echo "缺少钩子：panel/agent/src/routes/nginx.rs → 三处 plus_holds" >&2; missing=1; }
  check panel/backend/src/main.rs 'mod plus;'
  check panel/backend/src/main.rs '.merge(plus::router())'
  check panel/backend/src/main.rs 'plus::init(&db).await;'
  check panel/backend/src/services/notifications.rs 'crate::plus::notify::reshape(url, payload)'
  check panel/backend/src/routes/deploy.rs 'crate::plus::safety::pre_deploy_backup(&pre_deploy)'
  check panel/backend/src/routes/deploy.rs 'crate::plus::safety::put_env('
  check panel/backend/src/routes/secrets.rs 'crate::plus::safety::put_env('
  check panel/backend/src/routes/mail.rs 'crate::plus::safety::is_cf_mail_record(record, domain)'
  check panel/backend/src/routes/mail.rs 'crate::plus::safety::pdns_mail_cleanup('
  check panel/backend/src/routes/mail.rs 'crate::plus::dns::cf_mail_publish('
  check panel/backend/src/routes/mail.rs 'crate::plus::dns::pdns_mail_publish('
  [ "$(grep -cF 'crate::plus::dns::read_zone(get_resp)' panel/backend/src/routes/dns.rs)" = 3 ] || { echo "缺少钩子：panel/backend/src/routes/dns.rs → 三处 read_zone" >&2; missing=1; }
  check panel/backend/src/services/backup_scheduler.rs 'crate::plus::retention::record('
  check panel/backend/src/services/backup_policy_executor.rs 'crate::plus::retention::record('
  check panel/backend/src/services/auto_healer.rs 'WHERE bs.enabled AND bs.retention_count > 0'
  check panel/backend/src/services/auto_healer.rs 'crate::plus::retention::schedule_excess('
  check panel/backend/src/services/auto_healer.rs 'crate::plus::retention::policy_excess('
  check panel/agent/src/routes/backups.rs 'crate::plus::predeploy::on_created('
  check panel/agent/src/routes/files.rs 'crate::plus::own::write('
  check panel/agent/src/routes/files.rs 'crate::plus::own::adopt('
  check panel/agent/src/services/files.rs 'pub fn give_to('
  check panel/agent/src/services/database_backup.rs 'crate::plus::DB_RESTORE_SECS'
  check panel/backend/src/main.rs 'plus::background('
  check panel/backend/src/services/backup_scheduler.rs '.post_long(&agent_path'
  check panel/backend/src/routes/sites.rs 'crate::plus::safety::requires_backup('
  count() { [ "$(grep -cF -- "$2" "$1")" = "$3" ] || { echo "缺少钩子：$1 → 应有 $3 处 $2" >&2; missing=1; }; }
  count panel/backend/src/routes/git_deploys.rs 'BACKUP_OP_TIMEOUT_SECS' 2
  check panel/agent/src/services/backups.rs 'std::fs::remove_file(&filepath).ok();'
  count panel/backend/src/routes/update.rs 'crate::plus::update::refuse()?;' 2
  check panel/backend/src/routes/agent_updates.rs 'crate::plus::update::agent_target('
  check panel/agent/src/routes/panel_update.rs 'crate::plus::may_self_update(&target, plus_url)'
  check panel/agent/src/routes/panel_update.rs 'crate::plus::updater_running().await'
  check panel/agent/src/routes/panel_update.rs 'DOCKPANEL_PLUS_URL={plus_url}'
  count panel/agent/src/routes/panel_update.rs 'crate::plus::running()' 2
  check panel/agent/src/routes/health.rs 'version: crate::plus::running()'
  check panel/agent/src/services/phone_home.rs '"agent_version": crate::plus::running()'
  check panel/backend/src/routes/update.rs 'crate::plus::update::running()'
  check panel/backend/src/services/panel_snapshot.rs 'crate::plus::update::running()'
  count panel/backend/src/services/panel_update.rs 'crate::plus::update::running()' 3
  check panel/backend/src/services/panel_update.rs 'crate::plus::update::is_release(&target_version)'
  check panel/backend/src/services/panel_update.rs '"plus_url": crate::plus::update::download_url()'
  check panel/backend/src/services/telemetry_collector.rs 'crate::plus::update::poll(pool).await'
  check scripts/agent-self-update.sh 'chmod 0711 "$STATE_DIR"'
  check scripts/restore-snapshot.sh 'chmod 0711 "$STATE_DIR"'
  check scripts/agent-self-update.sh 'BASE="$DOCKPANEL_PLUS_URL/$TARGET"'
  check scripts/update.sh '[ "$GITHUB_REPO" = "ovexro/dockpanel" ]; then'
  check scripts/update.sh 'exec bash "$REPO_DIR/scripts/plus/release/install.sh"'
  check scripts/update.sh '[ -z "$PLUS_URL" ] || BASE_URL="$PLUS_URL/$RELEASE_TAG"'
  check scripts/setup.sh '[ -z "$PLUS_URL" ] || BASE_URL="$PLUS_URL/$RELEASE_TAG"'
  check scripts/setup.sh 'if [ -z "$PLUS_URL" ] && [ -z "${DOCKPANEL_GITHUB_REPO:-}" ]; then'
  check scripts/setup.sh '[ -z "$PLUS_URL" ] || { error'
  check scripts/install-agent.sh 'BASE_URL="$PLUS_URL/$PLUS_VERSION"'
  check scripts/install-agent.sh '--panel-pin) PANEL_PIN="$2"; shift 2 ;;'
  check scripts/install-agent.sh 'DOCKPANEL_PANEL_PIN=$PANEL_PIN'
  check panel/backend/src/routes/servers.rs 'crate::plus::join::address(&headers)'
  check panel/backend/src/routes/servers.rs 'crate::plus::join::finish(install_script, panel_url.as_deref())'
  count panel/agent/src/services/phone_home.rs 'crate::plus::panelpin::client()' 2
  count panel/agent/src/services/phone_home.rs 'crate::plus::token::current(&config.server_token)' 2
  check panel/agent/src/routes/mod.rs 'crate::plus::token::keep(&new_token)'
  check panel/backend/src/routes/agent_checkin.rs 'state.agents.invalidate(server_id).await;'
  check scripts/install-agent.sh 'systemctl restart dockpanel-agent || true'
  check panel/frontend/src/pages/Servers.tsx '<Rejoin id={s.id} />'
  count .github/workflows/release.yml "if: github.repository == 'ovexro/dockpanel'" 3
  check .github/workflows/live-surfaces.yml "if: github.repository == 'ovexro/dockpanel'"
  count scripts/install-agent.sh 'refusing to install."; exit 1' 2
  check scripts/update.sh 'git fetch --depth=1 origin "$SYNC_BRANCH"'
  check panel/frontend/src/pages/Telemetry.tsx '<UpdateNote />'
  check panel/frontend/vite.config.ts 'brand()'
  check scripts/setup.sh 'QuickPanel installed successfully'
  check panel/backend/src/routes/settings.rs '"QuickPanel".into()'
  check panel/frontend/src/api.ts 'getActiveServer()'
  check panel/frontend/src/context/AuthContext.tsx 'setActiveServer(null)'
  if grep -rn --include='*.ts' --include='*.tsx' '[a-z]Storage\.[a-z]*Item("dp-active-server"' panel/frontend/src >&2; then echo "当前节点要用 plus/activeServer.ts 读写，不能直接用 localStorage（见上面几处）" >&2; missing=1; fi
  check panel/agent/src/routes/wordpress.rs 'crate::plus::wp::check('
  check panel/agent/src/routes/wordpress.rs 'crate::plus::wp::harden('
  check panel/backend/Cargo.toml 'samael ='
  check panel/backend/Cargo.toml 'ldap3 ='
  check panel/backend/Cargo.toml 'tokio-tungstenite ='
  check panel/backend/Cargo.toml 'tokio-rustls ='
  check panel/backend/src/services/credential_reencrypt.rs '("plus_sso_providers", "id", "secret")'
  check panel/backend/src/services/credential_reencrypt.rs '("plus_monitor_opts", "monitor_id", "notify_url")'
  check panel/backend/src/services/credential_reencrypt.rs '("uptime", "plus_monitor_opts.notify_url")'
  check panel/backend/src/routes/auth.rs 'crate::plus::sso::forget_added('
  check panel/backend/src/routes/terminal.rs 'crate::plus::term_direct('
  check panel/backend/src/auth.rs "(SELECT role = 'admin' FROM users WHERE id = \$2)"
  check panel/agent/src/routes/terminal.rs 'let (mut session_deadline, mut plus_last_key)'
  check panel/agent/src/routes/terminal.rs 'crate::plus::TERM_ENDED'
  check panel/frontend/src/pages/Terminal.tsx 'plusTerminalRelay(qs)'
  check panel/frontend/src/pages/Terminal.tsx 'data.relay ? data.relay(cols, rows)'
  check panel/agent/src/routes/terminal.rs 'crate::plus::term_alive('
  check panel/backend/src/routes/oauth.rs 'crate::plus::sso::panel_url('
  check panel/backend/src/routes/oauth.rs 'crate::plus::sso::reauth('
  check panel/frontend/src/pages/Login.tsx '<SsoLogin '
  check panel/frontend/src/pages/Account.tsx '<SsoLinks '
  check panel/frontend/src/main.tsx 'import "./plus/i18n";'
  check panel/frontend/src/main.tsx '{plusRoutes}'
  check panel/frontend/src/main.tsx 'import LayoutShell from "./plus/bt/Shell";'
  check tests/site-disabled-stays-offline-pin-e2e.sh "-not -path '*/plus/*'"
  check tests/docs-claims-pin-e2e.sh "-not -path '*/plus/*'"
  check tests/published-docs-truth-pin-e2e.sh "grep -v '/plus/'"
  check tests/migration-analyze-async-pin-e2e.sh 'getActiveServer()'
  check tests/site-transfer-visibility-pin-e2e.sh 'setActiveServer(null)'
  check tests/unattended-host-scope-pin-e2e.sh "grep -v '/plus/term"
  check panel/frontend/src/data/navItems.ts 'plusNavGroup,'
  check panel/backend/src/services/uptime.rs 'crate::plus::uptime_check('
  check panel/backend/src/services/uptime.rs 'crate::plus::uptime_refine('
  check panel/backend/src/services/uptime.rs 'crate::plus::uptime_public_cause('
  check panel/backend/src/services/uptime.rs '.bind(public_cause)'
  check panel/backend/src/services/uptime.rs 'create_auto_incident(pool, monitor, public_cause)'
  check panel/backend/src/services/uptime.rs 'is experiencing issues: {public_cause}'
  check panel/backend/src/services/uptime.rs 'crate::plus::uptime_beat(pool, monitor.id, true)'
  check panel/backend/src/services/uptime.rs 'crate::plus::uptime_beat(pool, monitor.id, false)'
  check panel/backend/src/routes/monitors.rs 'crate::plus::monitor_type_ok(monitor_type)'
  check panel/backend/src/routes/monitors.rs 'crate::plus::monitor_type_ok(mt)'
  # 面板里的「使用手册」页用的是 docs/plus/manual.md 的一份拷贝，两份必须一样
  cmp -s docs/plus/manual.md panel/frontend/src/plus/manual.md || { echo "使用手册两份不一致：改 docs/plus/manual.md 后执行 cp docs/plus/manual.md panel/frontend/src/plus/manual.md" >&2; missing=1; }
  [ "$missing" = 0 ] || { echo "请按 docs/plus/UPSTREAM-SYNC.md 把钩子补回去。" >&2; exit 1; }
}

# --check：只检查钩子，不碰分支（CI 用）
if [ "${1:-}" = "--check" ]; then hooks; echo "钩子检查通过。"; exit 0; fi

git remote get-url upstream >/dev/null 2>&1 || git remote add upstream "$UPSTREAM_URL"
if [ -n "$(git status --porcelain --untracked-files=no)" ]; then
  echo "工作区有未提交的改动，请先提交或暂存。" >&2; exit 1
fi

git fetch upstream main --tags
before=$(git rev-parse plus)
git branch -f main upstream/main 2>/dev/null || git update-ref refs/heads/main upstream/main
git checkout plus
if git merge-base --is-ancestor upstream/main plus; then
  echo "plus 已包含原版最新提交，无需合并。"
else
  if ! git merge --no-ff --no-edit upstream/main; then
    cat >&2 <<'MSG'

合并有冲突。Plus 只在少数几个原版文件里留了一行钩子（见 docs/plus/UPSTREAM-SYNC.md
的“钩子清单”），冲突基本都在这些位置：保留原版的新内容，再把钩子那一行加回去即可。
处理完后：git add -A && git commit
MSG
    exit 1
  fi
  echo "已合并：$(git rev-list --count "$before"..plus) 个新提交。"
fi

hooks
echo "钩子检查通过。建议接着编译并跑一遍测试，再推送。"

if [ "${1:-}" = "--push" ]; then
  git push origin main plus --tags
fi
