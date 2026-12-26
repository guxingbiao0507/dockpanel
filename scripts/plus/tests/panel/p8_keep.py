"""该清理的清理、不该动的不动：部署前备份只留最近几份，保留份数不删手动备份、暂停时不清理，
改解析不冲掉已有记录（对着仿真 PowerDNS），WordPress 上传目录真的运行不了 PHP。
清理任务在面板启动 90 秒后跑第一次，所以先重启面板，等它的时候做别的检查。"""
import glob, http.server, json, os, re, threading, time, urllib.error, urllib.request
from lib import call, ck, db, login, no_site, raise_site_limit, sh, summary
A, B, C, M = 'dpplus-keep-a.test', 'dpplus-keep-b.test', 'dpplus-keep-c.test', 'dpplus-keep-m.test'
POLICY = 'dpplus-keep'
BK = '/var/backups/dockpanel/'


def web_ip():
    """站点可能只监听某一个地址（和 lib.sh 里的 IP 同一个意思）。"""
    for f in glob.glob('/etc/nginx/sites-enabled/*'):
        m = re.search(r'listen ([0-9.]+):80;', open(f, errors='replace').read())
        if m: return m[1]
    return '127.0.0.1'


def wait(fn, seconds=60):
    for _ in range(seconds * 2):
        v = fn()
        if v: return v
        time.sleep(0.5)
    return None


def fetch(host, path):
    r = urllib.request.Request(f'http://{web_ip()}{path}', headers={'Host': host})
    try:
        with urllib.request.build_opener(urllib.request.ProxyHandler({})).open(r, timeout=20) as x: return x.status, x.read().decode('utf-8', 'replace')
    except urllib.error.HTTPError as e: return e.code, ''
    except OSError as e: return 0, str(e)


def rows(sid): return {x for x in db(f"SELECT string_agg(filename, ' ') FROM backups WHERE site_id = '{sid}'").split() if x}


def seed(domain, sid, day, origin):
    """登记一份旧备份（文件也真的放上去）。origin: None=手动，'schedule' 或计划编号=自动。"""
    f = f'{domain}-202001{day:02d}-000000.tar.gz'
    os.makedirs(BK + domain, exist_ok=True); open(BK + domain + '/' + f, 'w').close()
    bid = db(f"INSERT INTO backups (site_id, filename, created_at) VALUES ('{sid}', '{f}', '2020-01-{day:02d}') RETURNING id").split()[0]
    if origin: db(f"INSERT INTO plus_backup_origin (backup_id, policy_id) VALUES ('{bid}', {'NULL' if origin == 'schedule' else chr(39) + origin + chr(39)})")
    return f


def schedule(sid, cron, keep, enabled):
    db(f"INSERT INTO backup_schedules (site_id, schedule, retention_count, enabled) VALUES ('{sid}', '{cron}', {keep}, {enabled}) "
       f"ON CONFLICT (site_id) DO UPDATE SET schedule = '{cron}', retention_count = {keep}, enabled = {enabled}, last_run = NULL")


login(); no_site(A, B, C); raise_site_limit()
sh('systemctl', 'restart', 'dockpanel-api'); started = time.time()
wait(lambda: call('GET', '/api/auth/setup-status')[0] == 200); login()
ids, pol, srv, zone_id, mid = {}, None, None, None, None
have = db("SELECT count(*) FROM settings WHERE key IN ('pdns_api_url','pdns_api_key')").strip()
try:
    for d, rt in ((A, 'static'), (B, 'static'), (C, 'php')):
        s, j = call('POST', '/api/sites', {'domain': d, 'runtime': rt, **({'php_version': '8.3'} if rt == 'php' else {})}, 300)
        ck(f'建测试站点 {d}', s in (200, 201) and j.get('id'), (s, j))
        if not j.get('id'): raise SystemExit(1)
        ids[d] = j['id']
        wait(lambda: os.path.isdir(f'/var/www/{d}/public'))

    # A：定时备份留 2 份，备份计划留 1 份，混着手动备份。B：同样超出，但暂停了。C：真的跑一次定时备份。
    s, j = call('POST', '/api/backup-orchestrator/policies', {'name': POLICY, 'schedule': '0 0 1 1 *', 'backup_sites': True, 'backup_databases': False, 'backup_volumes': False, 'retention_count': 1})
    pol = j.get('id') if isinstance(j, dict) else None; ck('建备份计划', pol, (s, j))
    manual = {seed(A, ids[A], 1, None), seed(A, ids[A], 9, None)}
    auto = [seed(A, ids[A], d, 'schedule') for d in (2, 3, 4, 5)]
    plan = [seed(A, ids[A], d, pol) for d in (6, 7, 8)] if pol else []
    paused = {seed(B, ids[B], d, 'schedule') for d in (2, 3, 4)}
    schedule(ids[A], '0 0 1 1 *', 2, True); schedule(ids[B], '0 0 1 1 *', 1, False); schedule(ids[C], '* * * * *', 7, True)
    ck('测试数据赶在第一次清理之前准备好', time.time() - started < 85, time.time() - started)

    print('[1] 部署前的备份只留 3 份')
    s, j = call('POST', f'/api/sites/{ids[B]}/backups'); ck('手动备份一次', s in (200, 201, 202), (s, j))
    hand = wait(lambda: rows(ids[B]) - paused)
    ck('手动备份已登记', hand, rows(ids[B]))
    s, j = call('PUT', f'/api/sites/{ids[B]}/deploy', {'repo_url': 'https://github.com/dpplus-none/dpplus-no-such-repo.git', 'branch': 'main'}); ck('保存部署设置', s == 200, (s, j))
    logs = lambda: len(call('GET', f'/api/sites/{ids[B]}/deploy/logs?limit=50')[1] or [])
    archives = lambda: {f for f in os.listdir(BK + B) if f.endswith('.tar.gz')}
    before = archives()       # 以前几轮测试留下的不算
    unlisted = lambda: sorted(archives() - before - rows(ids[B]))
    seen = []
    for n in range(1, 6):
        time.sleep(1.1)       # 备份文件名精确到秒
        call('POST', f'/api/sites/{ids[B]}/deploy/trigger'); wait(lambda: logs() >= n)
        seen += [f for f in unlisted() if f not in seen]
    ck('部署了 5 次，每次都先做了备份', logs() == 5 and len(seen) == 5, (logs(), seen))
    ck('只留下最近 3 份', unlisted() == sorted(seen)[-3:], (unlisted(), seen))
    ck('手动备份和定时备份的文件都没动', all(os.path.exists(f'{BK}{B}/{f}') for f in paused | (hand or set())), os.listdir(BK + B))

    print('[2] WordPress 上传目录')
    pub = f'/var/www/{C}/public'; up = pub + '/wp-content/uploads'
    os.makedirs(up + '/2026')
    for p, t in ((pub + '/wp-config.php', '<?php\n'), (up + '/2026/x.php', '<?php echo 6*7;'), (up + '/2026/x.txt', 'photo'), (pub + '/ok.php', '<?php echo 6*7;')):
        with open(p, 'w') as f: f.write(t)
    status = lambda: next((c['status'] for c in call('GET', f'/api/sites/{ids[C]}/wordpress/security-check')[1] if c['name'] == 'block-php-uploads'), None)
    ck('修复前：上传目录里的 PHP 能运行，检查不通过', fetch(C, '/wp-content/uploads/2026/x.php') == (200, '42') and status() == 'fail', (fetch(C, '/wp-content/uploads/2026/x.php'), status()))
    with open(up + '/.htaccess', 'w') as f: f.write('php_flag engine off')
    ck('只有 .htaccess 不算通过', status() == 'fail', status())
    s, j = call('POST', f'/api/sites/{ids[C]}/wordpress/harden', {'fixes': ['block-php-uploads']}); ck('点修复', s == 200 and j[0]['applied'], (s, j))
    ck('修复后：PHP 被拒绝，检查通过', wait(lambda: fetch(C, '/wp-content/uploads/2026/x.php')[0] == 403, 10) and status() == 'pass', (fetch(C, '/wp-content/uploads/2026/x.php'), status()))
    ck('换后缀和带路径也绕不过去', [fetch(C, '/wp-content/uploads/2026/' + x)[0] for x in ('x.PHP', 'x.php/a', 'x.phtml')] == [403] * 3, '')
    ck('图片等文件和网站其他 PHP 正常', fetch(C, '/wp-content/uploads/2026/x.txt') == (200, 'photo') and fetch(C, '/ok.php') == (200, '42'), '')
    s, v = call('GET', f'/api/plus/sites/{ids[C]}/vhost'); cfg = v.get('config', {})
    ck('网站设置里能看到这个开关，防火墙没有被顺带打开', cfg.get('uploads_no_php') is True and cfg['waf']['enabled'] is False, cfg)
    s, j = call('PUT', f'/api/plus/sites/{ids[C]}/vhost', {**cfg, 'uploads_no_php': False}); ck('可以关掉', s == 200 and wait(lambda: fetch(C, '/wp-content/uploads/2026/x.php')[0] == 200, 10) and status() == 'fail', (s, j))

    print('[3] 改解析')
    R = lambda n, k, *c, ttl=77: {'name': n, 'type': k, 'ttl': ttl, 'records': [{'content': x, 'disabled': False} for x in c]}
    zone = {'name': M + '.', 'rrsets': [R(M + '.', 'A', '192.0.2.7'), R(M + '.', 'MX', '1 mx.other.test.'),
                                        R(M + '.', 'TXT', '"site-verification=keep"'), R('www.' + M + '.', 'A', '192.0.2.7', '192.0.2.8')]}
    patches, broken = [], [False]

    class Pdns(http.server.BaseHTTPRequestHandler):
        def log_message(self, *a): pass
        def answer(self, code, body=b''):
            self.send_response(code); self.send_header('Content-Type', 'application/json'); self.send_header('Content-Length', str(len(body))); self.end_headers(); self.wfile.write(body)
        def do_GET(self): self.answer(500, b'{"error":"down"}') if broken[0] else self.answer(200, json.dumps(zone).encode())
        def do_PATCH(self):
            patches.append(json.loads(self.rfile.read(int(self.headers['Content-Length'])))['rrsets']); self.answer(204)

    if have != '0':
        ck('测试节点没有配置过 PowerDNS（配置过就不覆盖）', False, have)
    else:
        srv = http.server.ThreadingHTTPServer(('127.0.0.1', 0), Pdns); threading.Thread(target=srv.serve_forever, daemon=True).start()
        db(f"INSERT INTO settings (key, value) VALUES ('pdns_api_url','http://127.0.0.1:{srv.server_port}'),('pdns_api_key','test')")
        zone_id = db(f"INSERT INTO dns_zones (user_id, domain, provider, server_id) SELECT user_id, '{M}', 'powerdns', server_id FROM sites WHERE id = '{ids[A]}' RETURNING id").split()[0]
        url = f'/api/dns/zones/{zone_id}/records'
        body = {'type': 'A', 'name': 'www', 'content': '192.0.2.9', 'ttl': 60}
        rid = '\0'.join(('www.' + M + '.', 'A', '192.0.2.8')).encode().hex()
        broken[0] = True
        got = [call(*x)[0] for x in (('POST', url, body), ('PUT', f'{url}/{rid}', body), ('DELETE', f'{url}/{rid}'))]
        ck('读不到现有记录时，增、改、删都报错且不写入', got == [502] * 3 and not patches, (got, patches))
        broken[0] = False
        s, j = call('POST', url, body); ck('正常时新增会带上同名的旧记录', s in (200, 201) and [r['content'] for r in patches[-1][0]['records']] == ['192.0.2.7', '192.0.2.8', '192.0.2.9'], (s, j, patches))
        patches.clear()
        s, j = call('POST', '/api/mail/domains', {'domain': M}); mid = j.get('id') if isinstance(j, dict) else None; ck('添加邮件域名', mid, (s, j))
        sent = {(x['name'], x['type']): [r['content'] for r in x['records']] for x in (wait(lambda: patches and patches[0], 30) or [])}
        ck('已有的 A 和 MX 没有被覆盖', sent and not [k for k in sent if k[1] in ('A', 'MX')], sent)
        txt = sent.get((M + '.', 'TXT'), [])
        ck('加上了 SPF，同名的其他 TXT 还在', len(txt) == 2 and txt[0] == '"site-verification=keep"' and txt[1].startswith('"v=spf1 '), sent)
        ck('DMARC 发布了；生成了 DKIM 密钥时也一起发布', ('_dmarc.' + M + '.', 'TXT') in sent and (('dockpanel._domainkey.' + M + '.', 'TXT') in sent) == bool(j.get('dkim_public_key')), (sorted(sent), bool(j.get('dkim_public_key'))))

    print('[4] 定时清理')
    ck('第一次清理跑过了', wait(lambda: not os.path.exists(f'{BK}{A}/{auto[0]}'), 150), sh('journalctl', '-u', 'dockpanel-api', '--since', '-5min', '--no-pager', '-o', 'cat')[-500:])
    time.sleep(2); want = manual | set(auto[-2:]) | set(plan[-1:])
    ck('定时留 2 份、计划留 1 份，手动备份一份不少', rows(ids[A]) == want and {f for f in manual | set(auto) | set(plan) if os.path.exists(f'{BK}{A}/{f}')} == want, (rows(ids[A]), want))
    ck('暂停的定时备份不清理', paused <= rows(ids[B]) and all(os.path.exists(f'{BK}{B}/{f}') for f in paused), rows(ids[B]))
    made = lambda: db(f"SELECT count(*) FROM backups b JOIN plus_backup_origin o ON o.backup_id = b.id WHERE b.site_id = '{ids[C]}' AND o.policy_id IS NULL").strip()
    ck('真的定时备份会记下来源', wait(lambda: made() not in ('0', ''), 130), db(f"SELECT last_status FROM backup_schedules WHERE site_id = '{ids[C]}'"))
finally:
    print('[5] 清理')
    if mid: call('DELETE', f'/api/mail/domains/{mid}'); time.sleep(1)
    if zone_id: db(f"DELETE FROM dns_zones WHERE id = '{zone_id}'")
    if srv: db("DELETE FROM settings WHERE key IN ('pdns_api_url','pdns_api_key')"); srv.shutdown()
    if pol: call('DELETE', f'/api/backup-orchestrator/policies/{pol}')
    for d, i in ids.items(): s, j = call('DELETE', f'/api/sites/{i}', None, 300); ck(f'删除测试站点 {d}', s == 200, (s, j))
summary()
