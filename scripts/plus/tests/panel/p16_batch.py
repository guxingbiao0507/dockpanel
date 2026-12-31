"""批量执行、文件分发，和把一个版本发到多台节点的应用发布。"""
import base64, json, os, shutil, stat, subprocess, threading, time, urllib.error, urllib.request
from lib import call, ck, db, login, summary, session
import lib
NAME = 'dpplus-p16'
DEAD = f'{NAME}-dead'
DIR = lib.WORK + '/p16'
GONE = f'{NAME}-gone'
login()
anon = session()
local = db("SELECT id FROM servers WHERE is_local LIMIT 1")


def hook(token, body):
    """像代码仓库那样调用：不带 cookie，不带浏览器的请求头。"""
    r = urllib.request.Request(lib.BASE + '/api/plus/release/hook/' + token, method='POST', data=json.dumps(body).encode(), headers={'Content-Type': 'application/json'})
    op = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    try:
        with op.open(r, timeout=30) as x: return x.status, json.loads(x.read())
    except urllib.error.HTTPError as e:
        raw = e.read()
        try: return e.code, json.loads(raw)
        except Exception: return e.code, {'raw': raw[:200].decode('utf-8', 'replace')}


def clean():
    for a in (call('GET', '/api/plus/release/apps')[1] or {}).get('apps', []):
        if a['name'].startswith(NAME): call('DELETE', f"/api/plus/release/apps/{a['id']}")
    db(f"DELETE FROM plus_releases WHERE app_id IN (SELECT id FROM plus_release_apps WHERE name LIKE '{NAME}%')")
    db(f"DELETE FROM plus_release_apps WHERE name LIKE '{NAME}%'")
    db(f"DELETE FROM plus_batch_runs WHERE title LIKE '%{NAME}%'")
    db(f"DELETE FROM plus_batch_templates WHERE name LIKE '{NAME}%'")
    db(f"DELETE FROM panel_notifications WHERE title LIKE '%{NAME}%'")
    db(f"DELETE FROM servers WHERE name IN ('{DEAD}', '{GONE}')")
    shutil.rmtree(DIR, ignore_errors=True)


def run(body, limit=90):
    """发一批，等它结束，返回（提交时的状态码，这一批的详情）。"""
    s, j = call('POST', '/api/plus/batch/runs', body)
    if s != 200: return s, j
    return s, wait_run(j['id'], limit)


def wait_run(rid, limit=90):
    end = time.time() + limit
    while True:
        s, j = call('GET', f'/api/plus/batch/runs/{rid}')
        if s != 200 or j.get('finished_at') or time.time() > end: return j
        time.sleep(1)


def by_node(j): return {r['name']: r for r in j.get('results', [])} if isinstance(j, dict) else {}


def releases(app): return call('GET', f'/api/plus/release/apps/{app}/releases')[1].get('releases', [])


def wait_release(app, rid, limit=90):
    end = time.time() + limit
    while True:
        r = next((x for x in releases(app) if x['id'] == rid), {})
        if r.get('status') not in ('running', None) or time.time() > end: return r
        time.sleep(1)


clean()
try:
    os.makedirs(DIR, exist_ok=True)
    # 一台连不上的节点：地址指向本机一个没人听的端口
    db(f"INSERT INTO servers (user_id, name, ip_address, agent_token, status, last_seen_at, agent_version, agent_url) SELECT id, '{DEAD}', '127.0.0.1', 'dpplus-p16-token', 'online', NOW(), '0.0.1-plus.1', 'https://127.0.0.1:1' FROM users WHERE role = 'admin' ORDER BY created_at LIMIT 1")
    dead = db(f"SELECT id FROM servers WHERE name = '{DEAD}'")
    lname = db("SELECT name FROM servers WHERE is_local LIMIT 1")

    print('[1] 批量命令')
    s, j = call('GET', '/api/plus/batch/nodes'); ids = [n['id'] for n in j.get('nodes', [])]
    ck('节点列表里有本机和别的节点', s == 200 and local in ids and dead in ids and j['nodes'][0]['is_local'], j)
    s, j = run({'kind': 'command', 'title': f'{NAME} hello', 'script': 'echo "hi from $BATCH_NODE"; id -u', 'servers': [local]})
    r = by_node(j).get(lname, {})
    ck('在本机上执行：成功，输出里有节点名，身份是 root', s == 200 and j.get('status') == 'ok' and r.get('status') == 'ok' and r.get('exit_code') == 0 and r.get('output') == f'hi from {lname}\n0', j)
    ck('记录里有谁发的、发的什么', j.get('by') == lib.EMAIL and j.get('script', '').startswith('echo') and j.get('kind') == 'command', j)
    bad = [call('POST', '/api/plus/batch/runs', b)[0] for b in (
        {'kind': 'command', 'script': 'id', 'servers': []}, {'kind': 'command', 'script': 'id', 'servers': ['00000000-0000-0000-0000-000000000001']},
        {'kind': 'command', 'script': '  ', 'servers': [local]}, {'kind': 'command', 'script': 'id', 'servers': [local], 'timeout_secs': 2},
        {'kind': 'shell', 'script': 'id', 'servers': [local]}, {'kind': 'file', 'servers': [local]})]
    ck('没选节点、节点不存在、命令是空的、超时太短、类型不对、没有文件：都拒绝', bad == [400] * 6, bad)
    s, j = run({'kind': 'command', 'title': f'{NAME} fails', 'script': 'echo 磁盘不够 >&2; exit 3', 'servers': [local]}); failed = j.get('id')
    r = by_node(j).get(lname, {})
    ck('命令失败：记下退出码和输出', j.get('status') == 'fail' and r.get('status') == 'fail' and r.get('exit_code') == 3 and '磁盘不够' in r.get('output', ''), j)
    s, j = run({'kind': 'command', 'title': f'{NAME} slow', 'script': 'echo 走到第二步; sleep 40', 'servers': [local], 'timeout_secs': 5})
    r = by_node(j).get(lname, {})
    ck('超过时间：被终止，记为超时', r.get('status') == 'timeout' and r.get('exit_code') == 124 and 4000 <= r.get('ms', 0) < 15000, j)
    ck('超时的也留着已经打印的输出', '走到第二步' in r.get('output', '') and '已被终止' in r.get('output', ''), r)
    s, part = call('GET', f"/api/plus/batch/runs/{j['id']}?have=0")
    ck('已经取过的输出不再重复传', s == 200 and part['results'][0]['output'] is None and part['results'][0]['status'] == 'timeout', part)

    print('[2] 多台节点：同时、逐台、失败就停')
    s, j = run({'kind': 'command', 'title': f'{NAME} parallel', 'script': 'true', 'servers': [dead, local]}); n = by_node(j)
    ck('同时执行：连不上的一台记为连不上，另一台照常，整批是部分失败', j.get('status') == 'partial' and n.get(DEAD, {}).get('status') == 'unreachable' and n.get(lname, {}).get('status') == 'ok', j)
    s, j = run({'kind': 'command', 'title': f'{NAME} serial stop', 'script': 'true', 'servers': [dead, local], 'mode': 'serial'}); n = by_node(j)
    ck('逐台执行、失败就停：第一台失败后第二台没有执行', j.get('status') == 'fail' and n.get(DEAD, {}).get('status') == 'unreachable' and n.get(lname, {}).get('status') == 'skipped', j)
    s, j = run({'kind': 'command', 'title': f'{NAME} serial go on', 'script': 'true', 'servers': [dead, local], 'mode': 'serial', 'stop_on_fail': False}); n = by_node(j); part = j.get('id')
    ck('逐台执行、不停：第二台照常执行', j.get('status') == 'partial' and n.get(lname, {}).get('status') == 'ok', j)
    s, j = call('POST', f'/api/plus/batch/runs/{part}/retry', {}); again = wait_run(j['id']) if s == 200 else {}
    ck('重试：只在没成功的那台上再来一遍', s == 200 and list(by_node(again)) == [DEAD] and again.get('title') == f'重试：{NAME} serial go on', again)
    s, j = call('GET', '/api/plus/batch/runs'); mine = [x for x in j.get('runs', []) if NAME in x['title']]
    ck('列表里有这些记录，带成功台数', s == 200 and len(mine) >= 6 and any(x['title'] == f'{NAME} parallel' and (x['ok'], x['nodes']) == (1, 2) for x in mine), mine[:3])

    print('[2b] 停止')
    mark = 'dpplus-p16-sleeper'
    s, j = call('POST', '/api/plus/batch/runs', {'kind': 'command', 'title': f'{NAME} stop me', 'script': f'echo 开始了; bash -c "exec -a {mark} sleep 300" {mark} 300', 'servers': [local, dead], 'mode': 'serial', 'timeout_secs': 200}); rid = j['id']
    end = time.time() + 20
    while time.time() < end and subprocess.run(['pgrep', '-f', mark], capture_output=True).returncode: time.sleep(0.3)
    began = time.time(); s, _ = call('POST', f'/api/plus/batch/runs/{rid}/stop', {}); j = wait_run(rid, 40); n = by_node(j)
    ck('停止：整批很快结束，正在执行的记为已停止，留着输出', s == 200 and time.time() - began < 25 and j.get('status') == 'stopped' and n[lname]['status'] == 'stopped' and '开始了' in n[lname]['output'], j)
    ck('还没轮到的节点没有执行', n[DEAD]['status'] == 'skipped' and '已停止' in n[DEAD]['output'], n)
    time.sleep(6)
    ck('命令启动的进程也没有了', subprocess.run(['pgrep', '-f', mark], capture_output=True).returncode == 1, '')
    ck('已经结束的不能再停；没有的批次 404', call('POST', f'/api/plus/batch/runs/{rid}/stop', {})[0] == 409 and call('POST', '/api/plus/batch/runs/00000000-0000-0000-0000-000000000001/stop', {})[0] == 404, '')

    print('[3] 分发文件')
    target = DIR + '/conf/app.conf'
    b64 = lambda t: base64.b64encode(t.encode()).decode()
    s, j = run({'kind': 'file', 'title': f'{NAME} file', 'servers': [local], 'file': {'path': target, 'content': b64('listen 8080;\n'), 'mode': '600'}}); frun = j.get('id')
    ck('文件放到了节点上，目录自动建好，权限对', j.get('status') == 'ok' and open(target).read() == 'listen 8080;\n' and stat.S_IMODE(os.stat(target).st_mode) == 0o600 and '已新建' in by_node(j)[lname]['output'], j)
    ck('记录里只有路径、大小和摘要', (j.get('file_path'), j.get('file_size')) == (target, 13) and len(j.get('file_sha256', '')) == 64 and j.get('script') == '', j)
    s, j = run({'kind': 'file', 'title': f'{NAME} file again', 'servers': [local], 'file': {'path': target, 'content': b64('listen 9090;\n')}})
    ck('再发一次：整个替换，旁边不留临时文件', '已覆盖' in by_node(j)[lname]['output'] and open(target).read() == 'listen 9090;\n' and os.listdir(DIR + '/conf') == ['app.conf'], j)
    s, j = run({'kind': 'file', 'title': f'{NAME} file refused', 'servers': [local], 'file': {'path': '/etc/sudoers.d/dpplus-p16', 'content': b64('x')}})
    ck('提权相关的文件不让这样写', j.get('status') == 'fail' and '手工' in by_node(j)[lname]['output'] and not os.path.exists('/etc/sudoers.d/dpplus-p16'), j)
    os.makedirs(DIR, exist_ok=True); os.symlink('/etc/sudoers.d', DIR + '/link')
    got = [by_node(run({'kind': 'file', 'title': f'{NAME} file sneaky', 'servers': [local], 'file': {'path': x, 'content': b64('x')}})[1])[lname] for x in ('/etc//sudoers.d/dpplus-p16', DIR + '/link/dpplus-p16')]
    ck('多写一个斜杠、经过软链接：一样不让写', all(g['status'] == 'fail' and '手工' in g['output'] for g in got) and not os.path.exists('/etc/sudoers.d/dpplus-p16'), got)
    ck('相对路径、超过 1 MB：拒绝', call('POST', '/api/plus/batch/runs', {'kind': 'file', 'servers': [local], 'file': {'path': 'x.conf', 'content': b64('x')}})[0] == 400
       and call('POST', '/api/plus/batch/runs', {'kind': 'file', 'servers': [local], 'file': {'path': target, 'content': base64.b64encode(b'x' * (1024 * 1024 + 1)).decode()}})[0] == 400, '')
    ck('文件的批次不能重试（内容没留在面板里）；全部成功的批次没有可重试的', call('POST', f'/api/plus/batch/runs/{frun}/retry', {})[0] == 400, '')

    print('[4] 模板和操作记录')
    ck('存模板，同名的替换', call('POST', '/api/plus/batch/templates', {'name': f'{NAME}-t', 'script': 'uptime'})[0] == 200 and call('POST', '/api/plus/batch/templates', {'name': f'{NAME}-t', 'script': 'uptime -p'})[0] == 200, '')
    t = [x for x in call('GET', '/api/plus/batch/templates')[1].get('templates', []) if x['name'] == f'{NAME}-t']
    ck('列表里只有一份，是后一次的内容', len(t) == 1 and t[0]['script'] == 'uptime -p', t)
    ck('删除模板', t and call('DELETE', f"/api/plus/batch/templates/{t[0]['id']}")[0] == 200 and call('DELETE', f"/api/plus/batch/templates/{t[0]['id']}")[0] == 404, '')
    ck('每一批都记进操作记录', int(db(f"SELECT count(*) FROM activity_logs WHERE action IN ('plus.batch.run', 'plus.batch.file') AND target_name LIKE '%{NAME}%'")) >= 9, '')
    ck('没登录不能发、不能看', anon('POST', '/api/plus/batch/runs', {'kind': 'command', 'script': 'id', 'servers': [local]})[0] == 401 and anon('GET', f'/api/plus/batch/runs/{failed}')[0] == 401, '')

    print('[5] 应用发布：发布、失败、补发、回滚')
    log = DIR + '/released'
    steps = f'echo "$RELEASE_APP $RELEASE_ENV $RELEASE_VERSION $RELEASE_ROLLBACK" >> {log}\ntest "$RELEASE_VERSION" != broken\n'
    s, j = call('POST', '/api/plus/release/apps', {'name': f'{NAME}-app', 'env': 'test', 'servers': [local], 'script': steps}); app = j.get('id')
    ck('建应用', s == 200 and app, (s, j))
    ck('同名的、没有节点的、没有步骤的：拒绝', call('POST', '/api/plus/release/apps', {'name': f'{NAME}-app', 'servers': [local], 'script': 'true'})[0] == 409
       and call('POST', '/api/plus/release/apps', {'name': f'{NAME}-x', 'servers': [], 'script': 'true'})[0] == 400 and call('POST', '/api/plus/release/apps', {'name': f'{NAME}-x', 'servers': [local], 'script': ' '})[0] == 400, '')
    ck('版本里有空格或分号、节点不在应用里：拒绝', call('POST', f'/api/plus/release/apps/{app}/publish', {'version': 'v1; id'})[0] == 400 and call('POST', f'/api/plus/release/apps/{app}/publish', {'version': 'v1', 'servers': [dead]})[0] == 400, '')
    s, j = call('POST', f'/api/plus/release/apps/{app}/publish', {'version': 'v1.0', 'note': '第一版'}); r1 = j.get('id'); r = wait_release(app, r1)
    ck('发布 v1.0：到了全部节点，步骤拿到了应用名、环境、版本', s == 200 and r.get('status') == 'ok' and (r.get('done'), r.get('nodes')) == (1, 1) and open(log).read() == f'{NAME}-app test v1.0 0\n', r)
    a = next(x for x in call('GET', '/api/plus/release/apps')[1]['apps'] if x['id'] == app)
    ck('应用列表里显示现在的版本', a.get('live') == 'v1.0' and a['last']['status'] == 'ok', a)
    s, j = call('POST', f'/api/plus/release/apps/{app}/publish', {'version': 'broken'}); r2 = j.get('id'); r = wait_release(app, r2)
    ck('步骤出错：这次发布记为失败，现在的版本不变', r.get('status') == 'fail' and r.get('done') == 0 and next(x for x in call('GET', '/api/plus/release/apps')[1]['apps'] if x['id'] == app).get('live') == 'v1.0', r)
    s, j = call('POST', f'/api/plus/release/{r2}/retry', {}); r = wait_release(app, r2)
    ck('补发失败的节点：再执行一次，同一次发布下多一批记录', s == 200 and r.get('status') == 'fail' and len(call('GET', f'/api/plus/batch/runs?release={r2}')[1].get('runs', [])) == 2, (s, j, r))
    ck('已经到全部节点的发布没有可补发、可继续的', call('POST', f'/api/plus/release/{r1}/retry', {})[0] == 409 and call('POST', f'/api/plus/release/{r1}/continue', {})[0] == 409, '')
    s, j = call('POST', f'/api/plus/release/apps/{app}/rollback', {'release': r1}); r = wait_release(app, j.get('id'))
    ck('回滚到 v1.0：新的一条记录，步骤知道这是回滚', s == 200 and (r.get('kind'), r.get('version'), r.get('status')) == ('rollback', 'v1.0', 'ok') and open(log).read().splitlines()[-1] == f'{NAME}-app test v1.0 1', r)
    ck('发布的批次不出现在批量执行的列表里', not [x for x in call('GET', '/api/plus/batch/runs')[1].get('runs', []) if f'{NAME}-app' in x['title']], '')
    ck('发布结束有通知', int(db(f"SELECT count(*) FROM panel_notifications WHERE title = '[发布成功] {NAME}-app v1.0'")) == 1 and int(db(f"SELECT count(*) FROM panel_notifications WHERE title = '[发布失败] {NAME}-app broken'")) == 2
       and int(db(f"SELECT count(*) FROM panel_notifications WHERE title = '[回滚成功] {NAME}-app v1.0'")) == 1, db(f"SELECT string_agg(title, ' | ') FROM panel_notifications WHERE title LIKE '%{NAME}%'"))

    print('[6] 先发几台（灰度），再发其余的')
    s, j = call('POST', '/api/plus/release/apps', {'name': f'{NAME}-two', 'servers': [local, dead], 'script': 'sleep 3; true', 'notify': False}); two = j.get('id')
    s, j = call('POST', f'/api/plus/release/apps/{two}/publish', {'version': 'v2', 'servers': [local]}); g = j.get('id')
    ck('正在发布时再发：拒绝', call('POST', f'/api/plus/release/apps/{two}/publish', {'version': 'v3'})[0] == 409 and call('DELETE', f'/api/plus/release/apps/{two}')[0] == 409, '')
    r = wait_release(two, g)
    ck('只发了一台：灰度中，1 / 2', r.get('status') == 'gray' and (r.get('done'), r.get('nodes')) == (1, 2), r)
    s, j = call('POST', f'/api/plus/release/{g}/continue', {}); r = wait_release(two, g)
    ck('发其余节点：只去了剩下的那台；它连不上，所以是部分失败', s == 200 and j.get('nodes') == 1 and r.get('status') == 'partial' and r.get('done') == 1, (s, j, r))
    ck('关了通知的应用不发通知', db(f"SELECT count(*) FROM panel_notifications WHERE title LIKE '%{NAME}-two%'") == '0', '')

    print('[6b] 同时点两次、停止发布、节点被删')
    codes = []
    ts = [threading.Thread(target=lambda: codes.append(call('POST', f'/api/plus/release/apps/{two}/publish', {'version': 'v4', 'servers': [local]})[0])) for _ in range(4)]
    [t.start() for t in ts]; [t.join() for t in ts]
    ck('同一时刻发四次：只有一次成功，其余被拒绝', sorted(codes) == [200, 409, 409, 409], codes)
    wait_release(two, releases(two)[0]['id'])
    call('PUT', f'/api/plus/release/apps/{two}', {'name': f'{NAME}-two', 'servers': [local, dead], 'script': 'echo 第一步; sleep 120', 'notify': False})
    s, j = call('POST', f'/api/plus/release/apps/{two}/publish', {'version': 'v5'}); h = j.get('id'); time.sleep(3)
    s, j = call('POST', f'/api/plus/release/{h}/stop', {}); r = wait_release(two, h, 40)
    ck('停止发布：状态是已停止，可以之后再发其余的', s == 200 and r.get('status') == 'stopped' and r.get('done') == 0 and call('POST', f'/api/plus/release/{h}/stop', {})[0] == 409, (s, j, r))
    db(f"INSERT INTO servers (user_id, name, ip_address, agent_token, status, agent_url) SELECT id, '{GONE}', '127.0.0.1', 'dpplus-p16-gone', 'offline', 'https://127.0.0.1:1' FROM users WHERE role = 'admin' ORDER BY created_at LIMIT 1")
    gone = db(f"SELECT id FROM servers WHERE name = '{GONE}'")
    call('PUT', f'/api/plus/release/apps/{two}', {'name': f'{NAME}-two', 'servers': [local, gone], 'script': 'true', 'notify': False})
    db(f"DELETE FROM servers WHERE name = '{GONE}'")
    a = next(x for x in call('GET', '/api/plus/release/apps')[1]['apps'] if x['id'] == two)
    s, j = call('POST', f'/api/plus/release/apps/{two}/publish', {'version': 'v6'}); r = wait_release(two, j.get('id'))
    ck('节点从面板删除后：应用照样能发，跳过那台，算作全部完成', a['gone'] == 1 and a['servers'] == [local] and s == 200 and r.get('status') == 'ok' and (r.get('done'), r.get('nodes')) == (1, 1), (a, s, j, r))

    print('[7] 代码仓库推送触发')
    call('PUT', f'/api/plus/release/apps/{app}', {'name': f'{NAME}-app', 'env': 'test', 'servers': [local], 'script': steps, 'hook_ref': 'main'})
    s, j = call('POST', f'/api/plus/release/apps/{app}/hook', {}); token = j.get('token', '')
    ck('生成地址：只这一次给出，库里只有摘要', s == 200 and len(token) == 64 and db(f"SELECT hook_hash <> '' AND hook_hash <> '{token}' FROM plus_release_apps WHERE id = '{app}'") == 't'
       and token not in json.dumps(call('GET', '/api/plus/release/apps')[1]), j)
    ck('地址不对：404，和没有这个地址一个样', hook('0' * 64, {'version': 'v9'})[0] == 404 and hook('nope', {'version': 'v9'})[0] == 404, '')
    s, j = hook(token, {'ref': 'refs/heads/dev', 'after': 'a' * 40})
    ck('别的分支的推送：收下但不发布', s == 200 and j.get('released') is False, (s, j))
    ck('新建钩子时的测试请求、删除分支的推送：不发布', hook(token, {'zen': 'x', 'hook': {}})[1].get('released') is False and hook(token, {'ref': 'refs/heads/main', 'after': '0' * 40})[1].get('released') is False, '')
    ck('看不懂的请求：400', hook(token, {'hello': 1})[0] == 400 and hook(token, {'version': 'v1 | id'})[0] == 400, '')
    s, j = hook(token, {'ref': 'refs/heads/main', 'after': '3f9c2ab71d04' + 'e' * 28}); r = wait_release(app, j.get('id'))
    ck('main 分支的推送：发布，版本是提交号的前 12 位', s == 200 and j.get('released') is True and j.get('version') == '3f9c2ab71d04' and (r.get('status'), r.get('source')) == ('ok', 'webhook'), (s, j, r))
    call('PUT', f'/api/plus/release/apps/{app}', {'name': f'{NAME}-app', 'env': 'test', 'servers': [local], 'script': steps + 'sleep 5\n', 'hook_ref': 'main'})
    q = [hook(token, {'version': v})[1] for v in ('q1', 'q2', 'q3')]
    ck('发布期间又来推送：收下排队，不丢', q[0].get('released') is True and [x.get('queued') for x in q] == [False, True, True], q)
    end = time.time() + 60
    while time.time() < end and next(x for x in releases(app) if x['id'] == q[2]['id'])['status'] != 'ok': time.sleep(1)
    st = {x['id']: x['status'] for x in releases(app)}
    ck('前一次结束后自动发最后一次推送，中间那次被取代', [st[x['id']] for x in q] == ['ok', 'superseded', 'ok'] and open(log).read().splitlines()[-2:] == [f'{NAME}-app test q1 0', f'{NAME}-app test q3 0'], (st, open(log).read()))
    q = [hook(token, {'version': v})[1] for v in ('q4', 'q5')]
    s, j = call('POST', f"/api/plus/release/{q[1]['id']}/stop", {}); wait_release(app, q[0]['id']); time.sleep(2)
    ck('排队的可以取消', s == 200 and next(x for x in releases(app) if x['id'] == q[1]['id'])['status'] == 'stopped' and 'q5' not in open(log).read(), (s, j))
    q = [hook(token, {'version': v})[1] for v in ('q6', 'q7')]
    call('POST', f"/api/plus/release/{q[0]['id']}/stop", {}); wait_release(app, q[0]['id'], 40); time.sleep(2)
    ck('手动停止发布后，排队的推送不会接着发', next(x for x in releases(app) if x['id'] == q[1]['id'])['status'] == 'superseded' and 'q7' not in open(log).read(), '')
    call('PUT', f'/api/plus/release/apps/{app}', {'name': f'{NAME}-app', 'env': 'test', 'servers': [local], 'script': steps, 'hook_ref': 'tags', 'hook_review': True})
    s, j = hook(token, {'ref': 'refs/tags/v3.0', 'after': 'b' * 40}); w1 = j.get('id')
    lines = len(open(log).read().splitlines())
    ck('要审核的应用：推送来了先等着，不执行', s == 200 and j.get('waiting') is True and next(x for x in releases(app) if x['id'] == w1)['status'] == 'pending_review' and len(open(log).read().splitlines()) == lines, (s, j))
    s, j = call('POST', f'/api/plus/release/{w1}/approve', {}); r = wait_release(app, w1)
    ck('通过：开始发布，记下谁通过的', s == 200 and r.get('status') == 'ok' and r.get('reviewer') == lib.EMAIL and open(log).read().splitlines()[-1] == f'{NAME}-app test v3.0 0', r)
    w2 = hook(token, {'ref': 'refs/tags/v3.1'})[1].get('id')
    s, j = call('POST', f'/api/plus/release/{w2}/reject', {'reason': '周五不发版'}); r = next(x for x in releases(app) if x['id'] == w2)
    ck('驳回：不执行，记下原因；驳回过的不能再通过', s == 200 and (r['status'], r['reason']) == ('rejected', '周五不发版') and call('POST', f'/api/plus/release/{w2}/approve', {})[0] == 409, r)
    ck('去掉地址后推送失效', call('DELETE', f'/api/plus/release/apps/{app}/hook')[0] == 200 and hook(token, {'version': 'v9'})[0] == 404, '')

    print('[8] 删除应用')
    ck('删除应用：发布记录和各批次的结果一起删', call('DELETE', f'/api/plus/release/apps/{app}')[0] == 200 and db(f"SELECT count(*) FROM plus_releases WHERE app_id = '{app}'") == '0'
       and db(f"SELECT count(*) FROM plus_batch_runs WHERE title LIKE '{NAME}-app %'") == '0', '')
    ck('操作记录里有建应用、发布、回滚、补发、通过、驳回', int(db(f"SELECT count(DISTINCT action) FROM activity_logs WHERE action LIKE 'plus.release.%' AND target_name LIKE '{NAME}-%'")) >= 8, db(f"SELECT string_agg(DISTINCT action, ' ') FROM activity_logs WHERE action LIKE 'plus.release.%' AND target_name LIKE '{NAME}-%'"))
finally:
    clean()
summary()
