"""日常操作里容易悄悄出错的地方：在线编辑不改文件属主和权限；只换证书也会生效，证书和私钥对不上时不保存；
节点离线期间错过的改动会自动补上；计划任务失败会发告警、恢复后自动解除；做得久的操作不会被请求超时打断；
删站前的备份没做成就不删。后台检查在面板启动 60 秒后跑第一次，所以用重启面板代替干等。"""
import json, os, re, signal, socket, ssl, threading, time
from lib import WORK, agent, call, ck, db, delete_cron, login, no_site, raise_site_limit, sh, summary
import lib
D = 'dpplus-ops.test'; E1, E2 = 'dpplus-ops-one.test', 'dpplus-ops-two.test'; TASK = 'dpplus-ops-task'
ROOT = '/var/www/' + D; BK = '/var/backups/dockpanel/' + D
login(); no_site(D); raise_site_limit()
ip = sh('hostname', '-I').split()[0]


def wait(fn, seconds=60):
    for _ in range(seconds * 2):
        v = fn()
        if v: return v
        time.sleep(0.5)
    return None


def pair(cn):
    k, c = f'{WORK}/{cn}.key', f'{WORK}/{cn}.crt'
    sh('openssl', 'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '30', '-subj', '/CN=' + cn, '-keyout', k, '-out', c)
    out = open(c).read(), open(k).read(); os.remove(k); os.remove(c); return out


def served():
    """真正拿给访客的那张证书。"""
    ip = next((m[1] for f in os.listdir('/etc/nginx/conf.d') if f.startswith('dpplus-edge-') for m in [re.search(r'listen ([0-9.]+):443', open('/etc/nginx/conf.d/' + f).read())] if m), '127.0.0.1')
    x = ssl.create_default_context(); x.check_hostname = False; x.verify_mode = ssl.CERT_NONE
    try:
        with socket.create_connection((ip, 443), 5) as s, x.wrap_socket(s, server_hostname=E1) as t: return ssl.DER_cert_to_PEM_cert(t.getpeercert(True)).strip()
    except OSError as e: return str(e)


def edge(domain, cert=('', '')):
    return {'name': domain, 'kind': 'lb', 'domains': [domain], 'backends': [{'addr': ip + ':18991', 'weight': 1, 'backup': False, 'enabled': True}], 'algorithm': 'round_robin',
            'scheme': 'http', 'host_header': '', 'ssl_cert': cert[0], 'ssl_key': cert[1], 'force_https': False, 'websocket': True, 'health': {'enabled': False}, 'cache': {'enabled': False}, 'extra': ''}


def edges(): return call('GET', '/api/plus/edge')[1]
def on_node(eid): return next((e for e in agent('GET', '/plus/edge')[1].get('edges', []) if e['id'] == eid), None)


def restart_panel():
    sh('systemctl', 'restart', 'dockpanel-api'); wait(lambda: call('GET', '/api/auth/setup-status')[0] == 200); login()


def alert():
    return (db(f"SELECT status FROM alerts WHERE alert_type = 'cron_failure' AND state_key = 'plus:{job}' ORDER BY created_at DESC LIMIT 1") or '').strip()


def attacked():
    return (db("SELECT status FROM alerts WHERE state_key = 'waf:attack' ORDER BY created_at DESC LIMIT 1") or '').strip()


sid = e1 = e2 = job = waf = None
try:
    s, j = call('POST', '/api/sites', {'domain': D, 'runtime': 'static'}, 300); sid = j.get('id') if isinstance(j, dict) else None
    ck('建测试站点', s in (200, 201) and sid, (s, j))
    if not sid: raise SystemExit(1)
    wait(lambda: os.path.isdir(ROOT + '/public'))
    server = db(f"SELECT server_id FROM sites WHERE id = '{sid}'").strip()

    print('[1] 在线编辑文件')
    f = ROOT + '/public/index.html'; own = os.stat(ROOT + '/public')
    os.chown(f, 30001, 30002); os.chmod(f, 0o640)
    s, j = call('PUT', f'/api/sites/{sid}/files/write', {'path': 'public/index.html', 'content': 'edited\n'}); st = os.stat(f)
    ck('保存后内容变了，属主和权限没变', s == 200 and open(f).read() == 'edited\n' and (st.st_uid, st.st_gid, st.st_mode & 0o7777) == (30001, 30002, 0o640), (s, j, st))
    s, j = call('PUT', f'/api/sites/{sid}/files/write', {'path': 'public/new.html', 'content': 'x'}); st = os.stat(ROOT + '/public/new.html')
    ck('新建的文件属于网站用户，不是 root', s == 200 and st.st_uid == own.st_uid != 0, (s, j, st))
    s, j = call('POST', f'/api/sites/{sid}/files/create?path=public/newdir&type=dir'); st = os.stat(ROOT + '/public/newdir')
    ck('新建的目录也是', s == 200 and st.st_uid == own.st_uid, (s, j, st))

    print('[2] 做得久的操作')
    s, v = call('GET', f'/api/plus/sites/{sid}/vhost'); pid = int(sh('systemctl', 'show', '-p', 'MainPID', '--value', 'dockpanel-agent'))
    os.kill(pid, signal.SIGSTOP); threading.Timer(26, lambda: os.kill(pid, signal.SIGCONT)).start()      # 让代理程序 26 秒不应答
    try: s, j = call('PUT', f'/api/plus/sites/{sid}/vhost', v['config'], follow=False)
    finally: time.sleep(0.1)
    ck('20 秒没做完就先给出任务编号', s == 200 and j.get('running') is True and j.get('job'), (s, j))
    if j.get('job'):
        s, r = lib.session()('GET', '/api/plus/jobs/' + j['job']); ck('没登录的看不到任务', s == 401, (s, r))
        s, j = call('GET', '/api/plus/jobs/' + j['job']); ck('随后拿到和平时一样的结果', s == 200 and 'job' not in j and 'error' not in j, (s, j))
    s, j = call('GET', '/api/plus/jobs/none'); ck('不存在的任务 404 并说明', s == 404 and '刷新' in j.get('error', ''), (s, j))
    wait(lambda: agent('GET', '/plus/edge')[0] == 200)

    print('[3] 只换证书')
    a, b = pair(E1), pair(E1)
    s, j = call('POST', '/api/plus/edge', {'config': edge(E1, a), 'server_ids': [server]}); e1 = j.get('id') if s == 200 else None
    ck('建一个 HTTPS 入口', e1 and wait(lambda: served() == a[0].strip(), 10), (s, j))
    s, j = call('PUT', f'/api/plus/edge/{e1}', {'config': edge(E1, b), 'server_ids': [server]})
    ck('只换证书，访客马上拿到新证书', s == 200 and wait(lambda: served() == b[0].strip(), 10), (s, j))
    s, j = call('PUT', f'/api/plus/edge/{e1}', {'config': edge(E1, (a[0], b[1])), 'server_ids': [server]})
    ck('证书和私钥对不上时拒绝保存', s >= 400 and j.get('error'), (s, j))
    s, j = call('POST', '/api/sites', {'domain': E1, 'runtime': 'static'}, 300)
    ck('入口已经用着的域名，不能再建网站，并说明被谁占着', s == 409 and '负载均衡 / CDN' in j.get('error', '') and not db(f"SELECT id FROM sites WHERE domain = '{E1}'").strip(), (s, j))
    sh('systemctl', 'reload', 'nginx'); time.sleep(1)
    ck('拒绝之后原来的证书还在用，nginx 正常', served() == b[0].strip() and 'successful' in sh('nginx', '-t'), served()[:80])

    print('[4] 节点错过的改动、失败的计划任务')
    s, j = call('POST', '/api/plus/edge', {'config': edge(E2), 'server_ids': [server]}); e2 = j.get('id') if s == 200 else None; ck('再建一个入口', e2, (s, j))
    sh('systemctl', 'stop', 'dockpanel-agent')
    s, j = call('DELETE', f'/api/plus/edge/{e2}'); ck('节点离线时删除：说明还没撤下', s == 200 and j.get('unreachable') == [server], (s, j))
    ck('列表里能看到待撤下的', [w['name'] for w in edges().get('withdrawing', [])] == [E2], edges())
    sh('systemctl', 'start', 'dockpanel-agent'); wait(lambda: agent('GET', '/plus/edge')[0] == 200)
    ck('节点恢复后旧入口还在', on_node(e2))
    old = {**edge(E1, b), 'backends': [{'addr': '127.0.0.1:18992', 'weight': 1}]}
    s, j = agent('PUT', f'/plus/edge/{e1}', old); ck('把节点上的配置换成旧的', s == 200, (s, j))
    n = next(x for x in edges()['edges'] if x['id'] == e1)['nodes'][0]; ck('页面不再说已生效', n['ok'] is False and '旧配置' in (n['error'] or ''), n)
    s, j = call('POST', '/api/plus/cron', {'name': TASK, 'schedule': '0 0 1 1 *', 'script': 'echo boom-ops; exit 3'}); job = j['job']['id'] if s == 200 else None; ck('建一个会失败的计划任务', job, (s, j))
    db(f"INSERT INTO plus_watch (server_id, cron_since) VALUES ('{server}', {int(time.time() * 1000)}) ON CONFLICT (server_id) DO UPDATE SET cron_since = EXCLUDED.cron_since")
    call('POST', f'/api/plus/cron/{job}/run'); time.sleep(3)
    waf = call('GET', '/api/plus/waf')[1]['global']; db("DELETE FROM alerts WHERE state_key = 'waf:attack'")
    s, j = call('PUT', '/api/plus/waf', {**waf, 'enabled': True, 'alert_hits': 20, 'uri_black': ['^/ops-attack']}); s2, j2 = call('PUT', f'/api/plus/waf/site/{D}', {'enabled': True}); ck('打开防护和攻击告警', (s, s2) == (200, 200), (j, j2)); time.sleep(1)
    codes = [sh('curl', '-s', '-o', '/dev/null', '-w', '%{http_code}', '-H', f'Host: {D}', f'http://{ip}/ops-attack') for _ in range(25)]; ck('测试攻击被拦下', '403' in str(codes[-1]), codes[-1])
    restart_panel()
    ck('失败的任务发了告警', wait(lambda: alert() == 'firing', 100), alert())
    msg = db(f"SELECT message FROM alerts WHERE state_key = 'plus:{job}' LIMIT 5") or ''; ck('告警里有原因', '退出码 3' in msg, msg)
    ck('被攻击时发了告警', wait(lambda: attacked() == 'firing', 20), attacked()); msg = db("SELECT translate(message, chr(10), ' ') FROM alerts WHERE state_key = 'waf:attack' LIMIT 1") or ''; ck('写明网站和类型', D in msg and 'URL 规则' in msg, msg)
    db("UPDATE alerts SET status = 'acknowledged' WHERE state_key = 'waf:attack'"); call('PUT', '/api/plus/waf', {**waf, 'alert_hits': 20000})
    ck('错过的改动自动补上', wait(lambda: '18991' in json.dumps(on_node(e1)) or ':18991' in open(f'/etc/nginx/conf.d/dpplus-edge-{e1}.conf').read(), 20), on_node(e1))
    ck('旧入口自动撤下，待办清空', wait(lambda: on_node(e2) is None and not edges().get('withdrawing'), 20), edges().get('withdrawing'))
    n = next(x for x in edges()['edges'] if x['id'] == e1)['nodes'][0]; ck('页面恢复为已生效', n['ok'] is True, n); e2 = None
    db(f"UPDATE plus_edge_sites SET config = jsonb_set(config, '{{backends,0,addr}}', '\"never-there.invalid:1\"') WHERE id = '{e1}'")
    said = lambda: next(x for x in edges()['edges'] if x['id'] == e1)['nodes'][0].get('error') or ''
    ck('节点不接受的配置：页面说出原因', wait(lambda: '不接受' in said() and 'never-there.invalid' in said(), 75), said())
    s, j = call('PUT', f'/api/plus/edge/{e1}', {'config': edge(E1, b), 'server_ids': [server]}); ck('改好后保存即生效', s == 200 and said() == '', (s, j, said()))
    trusted = lambda: agent('GET', '/plus/realip')[1].get('trusted')
    ck('入口所在节点的地址自动告诉了源站节点', wait(lambda: ip in (trusted() or []), 70), agent('GET', '/plus/realip'))
    s, j = call('PUT', f'/api/plus/cron/{job}', {'name': TASK, 'schedule': '0 0 1 1 *', 'script': 'echo fine'}); call('POST', f'/api/plus/cron/{job}/run'); time.sleep(3)
    db(f"INSERT INTO alerts (user_id, server_id, alert_type, state_key, severity, title, message, status) SELECT user_id, server_id, alert_type, 'plus:goneopstask', severity, title, message, 'firing' FROM alerts WHERE state_key = 'plus:{job}' LIMIT 1")
    restart_panel(); ck('任务恢复后告警自动解除', s == 200 and wait(lambda: alert() == 'resolved', 100), (s, j, alert()))
    ck('攻击平息后告警关闭，确认过的也关', wait(lambda: attacked() == 'resolved', 20), attacked())
    gone = lambda: (db("SELECT status FROM alerts WHERE state_key = 'plus:goneopstask' LIMIT 1") or '').strip()
    ck('早已删除的任务，遗留的告警也会关闭', wait(lambda: gone() == 'resolved', 20), gone())
    db(f"UPDATE alerts SET status = 'firing', resolved_at = NULL WHERE state_key = 'plus:{job}'")

    print('[5] 删站前的备份')
    had = os.path.exists(BK)
    if had: os.rename(BK, BK + '.held')
    open(BK, 'w').close()                # 备份目录的位置被一个普通文件占着，备份一定失败
    s, j = call('DELETE', f'/api/sites/{sid}', None, 300, headers={'X-Require-Backup': '1'})
    os.remove(BK)
    if had: os.rename(BK + '.held', BK)
    ck('备份失败就不删，并说明原因', s == 409 and j.get('code') == 'backup_failed' and '没有删除' in j.get('error', ''), (s, j))
    ck('网站原样还在', os.path.isfile(f) and call('GET', f'/api/sites/{sid}')[0] == 200, '')
    before = set(os.listdir(BK)) if os.path.isdir(BK) else set()
    s, j = call('DELETE', f'/api/sites/{sid}', None, 300, headers={'X-Require-Backup': '1'})
    ck('备份正常时先备份再删除', s == 200 and os.path.isdir(BK) and set(os.listdir(BK)) - before and not os.path.exists(ROOT), (s, j))
    if s == 200: sid = None
finally:
    print('[6] 清理')
    if job: ck('删除测试任务', delete_cron(TASK) == 1); ck('删除任务时告警随之关闭', alert() == 'resolved', alert()); db(f"DELETE FROM alerts WHERE state_key IN ('plus:{job}', 'plus:goneopstask')")
    if waf: call('PUT', '/api/plus/waf', waf); db("DELETE FROM alerts WHERE state_key = 'waf:attack'")
    for e in (e1, e2):
        if e: s, j = call('DELETE', f'/api/plus/edge/{e}'); ck('删除测试入口', s == 200, (s, j))
    if e1 and not edges()['edges']: ck('入口都删掉后不再信任任何地址', wait(lambda: agent('GET', '/plus/realip')[1].get('trusted') == [], 70), agent('GET', '/plus/realip'))
    if sid: s, j = call('DELETE', f'/api/sites/{sid}', None, 300); ck('删除测试站点', s == 200, (s, j))
summary()
