"""面板级测试的公共部分：登录面板、发请求、在节点上跑核对脚本、记数。

这些测试走的是浏览器走的同一条路（面板接口 → 后端编排 → 代理程序），并且就在节点上运行。
只在测试节点上运行：没有 /etc/dockpanel/plus/test-node 这个标记就直接退出。"""
import http.cookiejar, json, os, secrets, subprocess, sys, time, urllib.error, urllib.request

if not os.path.exists('/etc/dockpanel/plus/test-node'):
    sys.exit('这不是测试节点（缺少 /etc/dockpanel/plus/test-node），不运行')
HERE = os.path.dirname(os.path.abspath(__file__))
WORK = os.environ.get('DPPLUS_WORK', '/root/.dpplus-tests')
BASE = os.environ.get('DPPLUS_PANEL', 'http://127.0.0.1:3080')
ADMIN = os.environ.get('DPPLUS_PANEL_ENV', WORK + '/panel-admin.env')
INBOX = '/var/backups/dockpanel/bt-import'
P = F = 0
EMAIL = ''          # 登录后是测试管理员的邮箱


def session():
    """一个独立的登录会话（自己的 cookie），返回它的 call 函数。csrf=False 时不带浏览器脚本请求才有的那个头。"""
    op = urllib.request.build_opener(urllib.request.ProxyHandler({}), urllib.request.HTTPCookieProcessor(http.cookiejar.CookieJar()))
    def go(method, path, body=None, timeout=150, csrf=True, headers=None, follow=True):
        code, j = _call(op, method, path, body, timeout, csrf, headers)
        # 做得久的操作先回一个任务编号，和页面一样跟到出结果为止
        while follow and code == 200 and isinstance(j, dict) and j.get('running') is True and j.get('job') and '/bt/api/pull' not in path:
            code, j = _call(op, 'GET', '/api/plus/jobs/' + j['job'])
        return code, j
    return go


def _call(op, method, path, body=None, timeout=150, csrf=True, headers=None):
    h = {'Content-Type': 'application/json', **(headers or {})}
    if csrf: h['X-Requested-With'] = 'XMLHttpRequest'
    r = urllib.request.Request(BASE + path, method=method, data=None if body is None else json.dumps(body).encode(), headers=h)
    try:
        with op.open(r, timeout=timeout) as x: code, data = x.status, x.read()
    except urllib.error.HTTPError as e: code, data = e.code, e.read()
    except Exception as e: return 0, {'error': f'请求失败：{e}'}
    try: data = json.loads(data)
    except Exception: data = data[:300].decode('utf-8', 'replace')
    return code, data


call = session()


def login():
    """登录测试管理员。全新的面板先用随机生成的测试密码完成初始化；密码只写进 ADMIN 文件，不打印。"""
    if not os.path.exists(ADMIN):
        os.makedirs(os.path.dirname(ADMIN), exist_ok=True)
        fd = os.open(ADMIN, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        os.write(fd, f'DP_EMAIL=admin@dockpanel.test\nDP_PASSWORD={secrets.token_urlsafe(18)}!9a\n'.encode()); os.close(fd)
    e = dict(l.strip().split('=', 1) for l in open(ADMIN) if '=' in l)
    global EMAIL
    EMAIL = e['DP_EMAIL']; cred = {'email': e['DP_EMAIL'], 'password': e['DP_PASSWORD']}
    c, st = call('GET', '/api/auth/setup-status')
    if c != 200: sys.exit(f'面板没有响应（{BASE}）：{c} {st}')
    if st.get('needs_setup'):
        c, d = call('POST', '/api/auth/setup', cred)
        if c >= 400: sys.exit(f'初始化管理员失败：{c} {d}')
    c, d = call('POST', '/api/auth/login', cred)
    if c >= 400: sys.exit(f'登录失败：{c} {d}')


def ck(name, cond, detail=''):
    global P, F
    if cond: P += 1; print('  PASS ', name, flush=True)
    else: F += 1; print('  FAIL ', name, '\n        ' + str(detail)[:700] if detail != '' else '', flush=True)


def sh(*cmd, timeout=600):
    """在节点上跑一条命令，返回输出。"""
    r = subprocess.run(list(cmd), capture_output=True, text=True, encoding='utf-8', errors='replace', timeout=timeout)
    return r.stdout + r.stderr


def node(script, *args):
    """跑一个节点侧的核对脚本（用 node 测试同一套 lib.sh），把它的通过/失败数并进来。"""
    global P, F
    out = sh('bash', os.path.join(HERE, script), *args); print(out.rstrip(), flush=True)
    last = [l for l in out.splitlines() if l.startswith('== ')]
    if last: a = last[-1].split(); P += int(a[1]); F += int(a[3])
    else: F += 1; print('  FAIL  核对脚本没有跑完:', script)


def agent(method, path, body=None):
    """直接问本机的代理程序（和 lib.sh 的 ag 同一条路），返回 (状态码, 内容)。"""
    out = sh('bash', '-c', '. "$0/../lib.sh"; ag "$@"', HERE, method, path, *([] if body is None else [json.dumps(body)])).rstrip()
    text, _, code = out.rpartition('\n')
    try: return int(code), json.loads(text)
    except ValueError: return 0, out


def steps(j, step): return [s for s in j.get('steps', []) if s.get('step') == step] if isinstance(j, dict) else []


def undo_import(domain):
    """用「撤销导入」清掉测试自己导入的站点。返回是否成功。"""
    c, j = call('GET', '/api/plus/bt/imports')
    for i in j.get('imports', []) if c == 200 else []:
        if i['domain'] == domain:
            c, r = call('POST', f"/api/plus/bt/imports/{i['id']}/undo", None, 600)
            return c == 200 and r.get('ok') is True
    return False


def delete_cron(name):
    c, j = call('GET', '/api/plus/cron'); n = 0
    for x in j.get('jobs', []) if c == 200 else []:
        if x['job']['name'] == name and call('DELETE', f"/api/plus/cron/{x['job']['id']}")[0] == 200: n += 1
    return n


def no_site(*domains):
    """测试要建的站点已经存在就不往下跑，免得动到别人的东西。"""
    c, sites = call('GET', '/api/sites')
    have = [x['domain'] for x in sites if x['domain'] in domains] if c == 200 else ['?']
    if have: sys.exit(f'站点已存在，不覆盖：{have}')


def summary():
    print(f'\n== {P} passed, {F} failed', flush=True); sys.exit(1 if F else 0)


def raise_site_limit(n=100):
    """面板默认每小时只让建 3 个站点，测试要建得更多：临时调高，退出时改回原值。"""
    import atexit
    c, cur = call('GET', '/api/settings')
    old = str(cur.get('security_site_rate_limit', '3')) if c == 200 and isinstance(cur, dict) else '3'
    if old.isdigit() and int(old) >= n: return
    c, j = call('PUT', '/api/settings', {'security_site_rate_limit': str(n)})
    if c != 200: sys.exit(f'调高建站限额失败：{c} {j}')
    atexit.register(lambda: call('PUT', '/api/settings', {'security_site_rate_limit': old}))


def serve(*argv, ready=None, cwd=None):
    """起一个测试用的本机服务，返回进程；用 stop() 按进程号停掉。"""
    p = subprocess.Popen(list(argv), cwd=cwd, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    for _ in range(40):
        time.sleep(0.25)
        if ready is None: break
        try:
            urllib.request.build_opener(urllib.request.ProxyHandler({})).open(ready, timeout=2); break
        except urllib.error.HTTPError: break
        except Exception: pass
    return p


def stop(*procs):
    for p in procs:
        p.terminate()
        try: p.wait(5)
        except Exception: p.kill()


def db(sql):
    """在面板自己的数据库里跑一条 SQL，返回第一个值（连不上返回 None）。只给少数没法经接口构造的情形用。"""
    import re
    try: url = next(l.split('=', 1)[1].strip() for l in open('/etc/dockpanel/api.env') if l.startswith('DATABASE_URL='))
    except Exception: return None
    m = re.match(r'postgres(?:ql)?://([^:]+):[^@]*@[^:/]+:(\d+)/(\w+)', url)
    if not m: return None
    user, port, name = m.groups()
    box = sh('docker', 'ps', '--filter', f'publish={port}', '--filter', 'ancestor=postgres:16-alpine', '--format', '{{.Names}}').split()
    if not box: return None
    r = subprocess.run(['docker', 'exec', box[0], 'psql', '-U', user, '-d', name, '-Atc', sql], capture_output=True, text=True, timeout=60)
    return r.stdout.strip().splitlines()[0] if r.returncode == 0 and r.stdout.strip() else ('' if r.returncode == 0 else None)
