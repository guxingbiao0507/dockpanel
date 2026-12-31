"""权限与审计：没登录、普通用户、分销商都进不了 Plus 的任何接口；管理员的操作留下审计记录，被拒绝的不留。"""
import glob, os, re, secrets, time
from lib import call, login, ck, session, summary, HERE
import lib
U = {'user': 'dpplus-user@dockpanel.test', 'reseller': 'dpplus-reseller@dockpanel.test'}
ZERO = '00000000-0000-0000-0000-000000000000'
# 占位符全部换成不存在的对象：万一某个接口没拦住，也不会动到任何东西
FILL = {'{id}': ZERO, '{job}': 'nosuchjob', '{ver}': '0.0', '{action}': 'nosuch', '{name}': 'dpplus-nosuch', '{n}': '1', '{domain}': 'nosuch.invalid', '{slug}': 'nosuch', '{file}': 'nosuch.cast'}
def fill(p):
    for k, v in FILL.items(): p = p.replace(k, v)
    return p
ROUTES = [l.split() for l in open(HERE + '/routes.txt', encoding='utf-8') if l.strip() and not l.startswith('#')]
OPEN = [l.split() for l in open(HERE + '/routes-open.txt', encoding='utf-8') if l.strip() and not l.startswith('#')]
SELF = [(m, p) for k, m, p in OPEN if k == 'self']
login()

print('[1] 接口清单和源码一致')
src = os.path.normpath(HERE + '/../../../../panel/backend/src/plus')
if os.path.isdir(src):
    found = set()
    for f in glob.glob(src + '/**/*.rs', recursive=True):
        for path, rest in re.findall(r'\.route\(\s*"([^"]+)",\s*([^;]+?)\)\s*(?=\.route|\n\s*\.|\n\s*\}|$)', open(f, encoding='utf-8').read(), re.S):
            for m in re.findall(r'\b(get|post|put|delete)\(', rest): found.add((m.upper(), path))
    listed = {(m, p) for m, p in ROUTES} | {(m, p) for _, m, p in OPEN}
    ck('源码里的接口都在清单里', not (found - listed), sorted(found - listed))
    ck('清单里没有已经不存在的接口', not (listed - found), sorted(listed - found))
else:
    print('  （这里没有源码，跳过）')
ck('清单不是空的', len(ROUTES) >= 60, len(ROUTES))

print('[2] 没登录')
anon = session(); bad = []
for m, p in [*ROUTES, *SELF]:
    s, j = anon(m, fill(p), None if m in ('GET', 'DELETE') else {})
    if s != 401: bad.append((m, p, s))
ck(f'{len(ROUTES) + len(SELF)} 个接口全部返回 401', not bad, bad)

c, users = call('GET', '/api/users')
left = [u['email'] for u in users if u['email'] in U.values()] if c == 200 else ['?']
if left: raise SystemExit(f'测试账号已存在，不覆盖：{left}')
c, before = call('GET', '/api/plus/cron'); jobs_before = len(before.get('jobs', []))
made = {}
try:
    for role, email in U.items():
        print(f'[3] 角色 {role}')
        pw = secrets.token_urlsafe(18) + '!9a'          # 随机生成的测试密码，不打印、不保存
        c, j = call('POST', '/api/users', {'email': email, 'password': pw, 'role': role})
        ck('建测试账号', c in (200, 201), (c, j))
        c, users = call('GET', '/api/users'); made[role] = next((u['id'] for u in users if u['email'] == email), None)
        me = session(); c, j = me('POST', '/api/auth/login', {'email': email, 'password': pw})
        ck('测试账号能登录', c == 200, (c, j))
        c, j = me('GET', '/api/auth/me'); ck('登录的确实是这个角色', c == 200 and role in str(j), (c, j))
        bad = []
        for m, p in ROUTES:
            s, j = me(m, fill(p), None if m in ('GET', 'DELETE') else {})
            if s != 403: bad.append((m, p, s))
        ck(f'{len(ROUTES)} 个接口全部返回 403', not bad, bad)
        s, j = me('POST', '/api/plus/cron', {'name': 'dpplus-denied', 'schedule': '0 5 * * *', 'script': 'echo no'})
        ck('带着合法内容创建计划任务也被拒', s == 403, (s, j))
    c, after = call('GET', '/api/plus/cron'); ck('被拒绝的请求没有建出任何东西', len(after.get('jobs', [])) == jobs_before, after)

    print('[4] 管理员少了防跨站请求的头')
    s, j = call('POST', '/api/plus/cron/check', {'schedule': '* * * * *'}, csrf=False); ck('改动类请求被拒', s == 403 and 'CSRF' in str(j), (s, j))
    s, j = call('GET', '/api/plus/info', csrf=False); ck('只读请求不受影响', s == 200, (s, j))

    print('[5] 审计记录')
    name = 'dpplus-audit-' + secrets.token_hex(4); t0 = time.time()
    s, j = call('POST', '/api/plus/cron', {'name': name, 'schedule': '0 5 * * *', 'script': 'echo audit'}); ck('管理员创建计划任务', s == 200 and j.get('ok'), (s, j))
    jid = j['job']['id']
    s, j = call('POST', f'/api/plus/cron/{jid}/run'); ck('立即执行', s == 200, (s, j))
    s, j = call('PUT', '/api/plus/cron/' + jid, {'name': name, 'schedule': 'not a schedule', 'script': 'x'}); ck('一次不合法的修改被拒', s in (400, 422), (s, j))
    s, j = call('DELETE', f'/api/plus/cron/{jid}'); ck('删除', s == 200, (s, j))
    s, logs = call('GET', '/api/activity?action=plus.cron&limit=50'); ck('读审计记录', s == 200 and isinstance(logs, list), (s, logs))
    mine = [l for l in logs if l['target_name'] in (name, jid)] if isinstance(logs, list) else []
    acts = sorted(l['action'] for l in mine)
    ck('创建、执行、删除各有一条，被拒的修改没有', acts == ['plus.cron.remove', 'plus.cron.run', 'plus.cron.save'], acts)
    ck('记下了是谁做的', mine and all(l['user_email'] == lib.EMAIL and l['user_id'] for l in mine), mine[:1])
    ck('记下了对象类型和所在节点', mine and all(l['target_type'] == 'cron' and l['server_id'] for l in mine), mine[:1])
    s, logs = call('GET', '/api/activity?action=plus.&limit=200')
    ck('被拒绝的账号没有留下任何 Plus 操作记录', isinstance(logs, list) and not [l for l in logs if l['user_email'] in U.values()], logs if not isinstance(logs, list) else '')
    s, j = session()('GET', '/api/activity?action=plus.'); ck('审计记录本身也要登录才能看', s == 401, (s, j))
finally:
    # 收尾：只删这次测试建的两个账号
    for role, uid in made.items():
        if uid: s, j = call('DELETE', f'/api/users/{uid}'); ck(f'删除测试账号（{role}）', s in (200, 204), (s, j))
summary()
