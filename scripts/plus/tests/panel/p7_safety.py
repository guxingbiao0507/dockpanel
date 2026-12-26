"""三条会误伤数据的后台路径：写入密钥不能清掉手写的 .env，部署失败不能拿旧备份覆盖网站，
删除邮件域名不能删掉网站自己的解析记录（对着本机的仿真 PowerDNS）。"""
import http.server, json, os, secrets, threading, time
from lib import call, ck, db, login, no_site, raise_site_limit, sh, summary
D = 'dpplus-safe.test'
ROOT = '/var/www/' + D
login(); no_site(D); raise_site_limit()


def read(p):
    try: return open(p, encoding='utf-8').read()
    except OSError as e: return f'<{e}>'


def write(p, text):
    """按原属主改写已有文件；没有的新建。"""
    with open(p, 'w', encoding='utf-8') as f: f.write(text)


def wait(fn, seconds=60):
    for _ in range(seconds * 2):
        v = fn()
        if v: return v
        time.sleep(0.5)
    return None


s, site = call('POST', '/api/sites', {'domain': D, 'runtime': 'static'}, 300)
ck('建测试站点', s in (200, 201) and site.get('id'), (s, site))
if not site.get('id'): summary()
sid = site['id']; vault = None
wait(lambda: os.path.isdir(ROOT + '/public'))
try:
    print('[1] 密钥写入 .env')
    hand = '# 手写的说明\nAPP_NAME=shop\nDB_PASS=old\n\nexport MODE=prod\n'
    write(ROOT + '/.env', hand)
    s, vaults = call('GET', '/api/secrets/vaults')
    vault = next((v['id'] for v in vaults if v.get('site_id') == sid), None) if s == 200 else None
    if not vault:
        s, j = call('POST', '/api/secrets/vaults', {'name': 'dpplus-safe', 'site_id': sid}); vault = j.get('id')
    ck('站点有密钥库', vault, (s, vaults))
    new, extra = secrets.token_hex(8), 'a b$c#' + secrets.token_hex(4)
    for k, v, auto in (('DB_PASS', new, True), ('API_KEY', extra, True), ('NOT_INJECTED', 'x', False)):
        s, j = call('POST', f'/api/secrets/vaults/{vault}/secrets', {'key': k, 'value': v, 'auto_inject': auto}); ck(f'添加密钥 {k}', s in (200, 201), (s, j))
    s, j = call('POST', f'/api/secrets/vaults/{vault}/inject/{sid}'); ck('写入网站', s == 200 and j.get('injected') == 2, (s, j))
    want = hand.replace('DB_PASS=old', 'DB_PASS=' + new) + f"API_KEY='{extra}'\n"
    ck('只改了密钥对应的变量，其余一字不动', read(ROOT + '/.env') == want, read(ROOT + '/.env'))
    s, j = call('POST', f'/api/secrets/vaults/{vault}/inject/{sid}'); ck('再写一次结果不变', s == 200 and read(ROOT + '/.env') == want, (s, j))
    s, j = call('GET', f'/api/sites/{sid}/env'); got = {v['key']: v['value'] for v in j.get('vars', [])} if s == 200 else {}
    ck('面板读回来的值是对的', got.get('API_KEY') == extra and got.get('DB_PASS') == new and got.get('APP_NAME') == 'shop', sorted(got))

    print('[2] 部署失败')
    page = ROOT + '/public/index.html'
    write(page, 'version 1\n')
    s, j = call('POST', f'/api/sites/{sid}/backups'); ck('做一份旧备份', s in (200, 201, 202), (s, j))
    ck('旧备份已登记', wait(lambda: call('GET', f'/api/sites/{sid}/backups')[1]), '')
    archives = lambda: {f for f in os.listdir('/var/backups/dockpanel/' + D) if f.endswith('.tar.gz')}
    old = archives()      # 以前几轮测试留下的也算旧的
    time.sleep(1.2)       # 备份文件名精确到秒
    write(page, 'version 2\n')
    s, j = call('PUT', f'/api/sites/{sid}/deploy', {'repo_url': 'https://github.com/dpplus-none/dpplus-no-such-repo.git', 'branch': 'main'}); ck('保存部署设置', s == 200, (s, j))
    s, j = call('POST', f'/api/sites/{sid}/deploy/trigger'); ck('触发部署', s in (200, 201, 202), (s, j))
    log = wait(lambda: next(iter(call('GET', f'/api/sites/{sid}/deploy/logs?limit=1')[1] or []), None), 120)
    ck('部署如预期失败', isinstance(log, dict) and log.get('status') == 'failed', log)
    ck('网站还是部署前的内容，没有退回旧备份', read(page) == 'version 2\n', read(page))
    made = archives() - old
    jl = sh('journalctl', '-u', 'dockpanel-api', '--since', '-5min', '--no-pager', '-o', 'cat')
    ck('恢复用的是这次部署前做的那一份', len(made) == 1 and f'restored {next(iter(made))} for {D}' in jl, (made, old, [l for l in jl.splitlines() if 'ollback' in l][-3:]))

    print('[3] 删除邮件域名')
    A = lambda n, k, *c, ttl=60: {'name': n, 'type': k, 'ttl': ttl, 'records': [{'content': x, 'disabled': False} for x in c]}
    zone = {'name': D + '.', 'rrsets': [
        A(D + '.', 'A', '192.0.2.7'), A('www.' + D + '.', 'CNAME', D + '.'), A(D + '.', 'MX', '10 ' + D + '.'),
        A(D + '.', 'TXT', '"v=spf1 a mx ip4:192.0.2.7 ~all"', '"site-verification=keep"', ttl=77),
        A('_dmarc.' + D + '.', 'TXT', f'"v=DMARC1; p=quarantine; rua=mailto:postmaster@{D}"'),
        A('dockpanel._domainkey.' + D + '.', 'TXT', '"v=DKIM1; k=rsa; p=AAAA"')]}
    patches, broken = [], [False]

    class Pdns(http.server.BaseHTTPRequestHandler):
        def log_message(self, *a): pass
        def answer(self, code, body=b''):
            self.send_response(code); self.send_header('Content-Type', 'application/json'); self.send_header('Content-Length', str(len(body))); self.end_headers(); self.wfile.write(body)
        def do_GET(self): self.answer(500, b'{}') if broken[0] else self.answer(200, json.dumps(zone).encode())
        def do_PATCH(self):
            patches.append(json.loads(self.rfile.read(int(self.headers['Content-Length'])))); self.answer(204)

    srv = http.server.ThreadingHTTPServer(('127.0.0.1', 0), Pdns); threading.Thread(target=srv.serve_forever, daemon=True).start()
    have = db("SELECT count(*) FROM settings WHERE key IN ('pdns_api_url','pdns_api_key')")
    if have != '0':
        ck('测试节点没有配置过 PowerDNS（配置过就不覆盖）', False, have)
    else:
        def mail_row(): return db(f"INSERT INTO mail_domains (domain, server_id) SELECT '{D}', server_id FROM sites WHERE id = '{sid}' RETURNING id")
        try:
            db(f"INSERT INTO settings (key, value) VALUES ('pdns_api_url','http://127.0.0.1:{srv.server_port}'),('pdns_api_key','test')")
            db(f"INSERT INTO dns_zones (user_id, domain, provider, server_id) SELECT user_id, '{D}', 'powerdns', server_id FROM sites WHERE id = '{sid}'")
            mid = mail_row(); ck('登记一个邮件域名', mid, mid)
            s, j = call('DELETE', f'/api/mail/domains/{mid}'); ck('删除邮件域名', s == 200, (s, j))
            got = wait(lambda: patches and patches[0], 20) or {}
            sets = {(r['name'], r['type']): r for r in got.get('rrsets', [])}
            ck('网站的 A 和 CNAME 记录没有动', sets and not [k for k in sets if k[1] in ('A', 'CNAME')], sorted(sets))
            ck('MX、DMARC、DKIM 删掉了', all(sets.get(k, {}).get('changetype') == 'DELETE' for k in ((D + '.', 'MX'), ('_dmarc.' + D + '.', 'TXT'), ('dockpanel._domainkey.' + D + '.', 'TXT'))), sets)
            txt = sets.get((D + '.', 'TXT'), {})
            ck('同名的其他 TXT 记录留着', txt.get('changetype') == 'REPLACE' and txt.get('ttl') == 77 and [r['content'] for r in txt['records']] == ['"site-verification=keep"'], txt)
            patches.clear(); broken[0] = True
            mid = mail_row(); s, j = call('DELETE', f'/api/mail/domains/{mid}'); time.sleep(3)
            ck('读不到现有记录时什么都不删', s == 200 and not patches, (s, j, patches))
        finally:
            db(f"DELETE FROM mail_domains WHERE domain = '{D}'"); db(f"DELETE FROM dns_zones WHERE domain = '{D}'")
            db("DELETE FROM settings WHERE key IN ('pdns_api_url','pdns_api_key')"); srv.shutdown()
finally:
    print('[4] 清理')
    if vault: call('DELETE', f'/api/secrets/vaults/{vault}')
    s, j = call('DELETE', f'/api/sites/{sid}', None, 300); ck('删除测试站点', s == 200, (s, j))
summary()
