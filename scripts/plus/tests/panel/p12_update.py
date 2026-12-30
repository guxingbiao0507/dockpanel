"""一键升级：检查新版本、谁能升、先节点后面板、没升成时说清原因并且可以重来。
下载网站是本机仿真的；/opt/dockpanel/scripts 里的升级脚本测试期间换成假的（只写结论，不动程序），结束时换回。"""
import http.server, json, os, shutil, threading, time
from lib import call, ck, db, login, session, summary
DIR = '/opt/dockpanel/scripts'; URL = DIR + '/plus/download-url'; UP = DIR + '/update.sh'; RES = '/var/lib/dockpanel/last-panel-update.json'
MARK = '/var/lib/dockpanel/dpplus-p12-called'; NODE = 'dpplus-p12-node'
page = {'code': 200, 'body': ''}


class Site(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        self.send_response(page['code'] if self.path == '/dl/latest.json' else 404); self.end_headers(); self.wfile.write(page['body'].encode())
    def log_message(self, *a): pass


def release(v): page.update(code=200, body=json.dumps({'version': v, 'date': '2026-12-30', 'files': []}))
def look(): return call('GET', '/api/plus/update')[1]
def check(): return call('POST', '/api/plus/update/check', {})[1]
def start(target, panel=True, nodes=False): return call('POST', '/api/plus/update/start', {'target': target, 'panel': panel, 'nodes': nodes})
def snaps(): return {s['id'] for s in call('GET', '/api/snapshots')[1]}


def settle(seconds=120):
    seen = []
    for _ in range(seconds):
        r = look().get('run') or {}
        if r.get('stage') not in seen: seen.append(r.get('stage'))
        if r.get('stage') not in ('nodes', 'panel', 'checking'): return r, seen
        time.sleep(1)
    return r, seen


def script(detail):
    """假的升级脚本：留下被调用的参数，再写一份“没开始就停下”的结论。"""
    open(UP, 'w').write(f'''#!/bin/bash
echo "$DOCKPANEL_VERSION $INSTALL_FROM_RELEASE" >> {MARK}
sleep 2
printf '{{"target_version":"%s","ok":false,"stage":"download","detail":"{detail}","finished_at":"%s"}}' "$DOCKPANEL_VERSION" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > {RES}
''')


web = http.server.ThreadingHTTPServer(('127.0.0.1', 0), Site); threading.Thread(target=web.serve_forever, daemon=True).start()
login()
KEYS = "('plus_update_seen','plus_update_asked')"
kept = {p: (open(p, 'rb').read() if os.path.exists(p) else None) for p in (URL, UP, RES)}
rows = {k: (db(f"SELECT value FROM settings WHERE key = '{k}'") or '').strip() for k in ('plus_update_seen', 'plus_update_asked')}
modes = {p: os.stat(p).st_mode for p in kept if kept[p] is not None}
made = [d for d in ('/opt/dockpanel', DIR, DIR + '/plus') if not os.path.isdir(d)]
os.makedirs(DIR + '/plus', exist_ok=True)
if os.path.exists(MARK): os.remove(MARK)
before = snaps()
try:
    db(f'DELETE FROM settings WHERE key IN {KEYS}')
    if os.path.exists(URL): os.remove(URL)
    print('[1] 能不能升')
    d = look(); ck('从源码编译的：不提供升级', d['can'] is False and d['fresh'] is False, d)
    s, j = start('99.0.0-plus.1'); ck('硬要开始也拒绝，并说明', s == 400 and '源码' in str(j), (s, j))
    open(URL, 'w').write(f'http://127.0.0.1:{web.server_port}/dl\n')
    release('v99.0.0-plus.1'); d = check()
    ck('查到新版本', d['can'] and d['fresh'] and d['latest'] == '99.0.0-plus.1' and d['checked_at'] and not d['check_error'], d)
    ck('原版的新版本不再提示', not call('GET', '/api/telemetry/config')[1].get('update_available'))
    page.update(code=503); d = check(); ck('网站出错：说明原因，上次的结果还在', '503' in d['check_error'] and d['latest'] == '99.0.0-plus.1', d)
    for name, body in (('原版的版本号', '{"version":"v99.9.9"}'), ('不是版本信息', '<html></html>')):
        page.update(code=200, body=body); d = check(); ck(name + '：不当成新版本', d['latest'] == '99.0.0-plus.1' and d['check_error'], d)
    release('v0.0.1-plus.1'); d = check(); ck('比现在旧的不算新版本', d['fresh'] is False and not d['check_error'], d)
    s, j = start('0.0.1-plus.1'); ck('不能降级', s == 400 and '已经是最新' in str(j), (s, j))
    release('v99.0.0-plus.1'); check()
    s, j = start('99.0.0-plus.2'); ck('和看到的版本不一样就不开始', s == 400 and '刷新' in str(j), (s, j))
    s, _ = session()('POST', '/api/plus/update/start', {'target': '99.0.0-plus.1', 'panel': True}); ck('没登录不能升级', s == 401, s)
    s, _ = call('POST', '/api/update/apply', {'target_version': '99.0.0'}); ck('原版的升级接口仍然拒绝', s == 409, s)
    ck('到这里升级脚本一次都没有运行', not os.path.exists(MARK))

    print('[2] 节点没升上去，面板不动')
    script('不该运行')
    db(f"INSERT INTO servers (user_id, name, ip_address, agent_token, status, last_seen_at, agent_version, agent_url) SELECT id, '{NODE}', '127.0.0.1', 'dpplus-p12-token', 'online', NOW(), '0.0.1-plus.1', 'https://127.0.0.1:1' FROM users WHERE role = 'admin' ORDER BY created_at LIMIT 1")
    n = next((x for x in look()['nodes'] if x['name'] == NODE), {}); ck('列出节点和它的版本', n.get('online') and n.get('behind') and n.get('version') == '0.0.1-plus.1', look()['nodes'])
    s, j = start('v99.0.0-plus.1', nodes=True); ck('开始', s == 200, (s, j))
    r, seen = settle(); ck('连不上的节点：停下', r.get('stage') == 'stopped' and '没有升级成功' in r.get('why', ''), r)
    p = [x for x in (r.get('nodes') or {}).get('progress', []) if x['status'] == 'failed']; ck('写明是哪个节点、什么原因', len(p) == 1 and p[0]['error'], r)
    ck('面板的升级脚本没有运行', not os.path.exists(MARK)); ck('也没有做快照', snaps() == before)
    db(f"UPDATE servers SET last_seen_at = NOW() - INTERVAL '1 hour' WHERE name = '{NODE}'")
    ck('离线的节点标出来', next(x for x in look()['nodes'] if x['name'] == NODE)['online'] is False)

    print('[3] 面板没升成')
    script('升级包和校验表对不上，测试')
    s, j = start('v99.0.0-plus.1', nodes=True); ck('离线的节点不挡着面板', s == 200, (s, j))
    s, j = start('v99.0.0-plus.1'); ck('同时只能有一次', s == 409, (s, j))
    r, seen = settle(); ck('经过升级面板这一步', 'panel' in seen, seen)
    ck('失败，原因照实写出', r.get('stage') == 'failed' and r.get('why') == '升级包和校验表对不上，测试' and r.get('nodes') is None, r)
    ck('脚本拿到的是要升的版本，走下载方式', open(MARK).read().split() == ['v99.0.0-plus.1', '1'], open(MARK).read())
    ck('升级前做了一份快照', len(snaps() - before) == 1)
    st = {}
    for _ in range(30):
        st = call('GET', '/api/update/status')[1]
        if st['state'] != 'in_flight': break
        time.sleep(1)
    ck('没有卡在“升级中”', st['state'] != 'in_flight', st)
    script('第二次'); s, j = start('v99.0.0-plus.1'); r, _ = settle(); ck('可以重来，显示的是这一次的原因', s == 200 and r.get('why') == '第二次', (s, j, r))
    n = (db(f"SELECT COUNT(*) FROM activity_logs WHERE action = 'plus.update.start' AND created_at > NOW() - INTERVAL '10 minutes'") or '').strip(); ck('记入操作日志', n.isdigit() and int(n) >= 3, n)
finally:
    for _ in range(60):   # 等后台收尾，免得换回真的升级脚本后还有一次在途
        if call('GET', '/api/update/status')[1].get('state') != 'in_flight': break
        time.sleep(1)
    for p, b in kept.items():
        if b is None:
            if os.path.exists(p): os.remove(p)
        else:
            open(p, 'wb').write(b); os.chmod(p, modes[p])
    for d in reversed(made): shutil.rmtree(d, ignore_errors=True)
    for i in snaps() - before: call('DELETE', '/api/snapshots/' + i)
    db(f"DELETE FROM servers WHERE name = '{NODE}'"); db(f'DELETE FROM settings WHERE key IN {KEYS}')
    for k, v in rows.items():
        if v: db("INSERT INTO settings (key, value) VALUES ('%s', '%s')" % (k, v.replace("'", "''")))
    if os.path.exists(MARK): os.remove(MARK)
summary()
