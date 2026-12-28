"""通过宝塔 API 拉取并导入的整链路，对着本机起的仿真宝塔（btmock.py，数据全部虚构）。"""
import json, os, secrets, time
from lib import call, login, ck, sh, node, steps, undo_import, delete_cron, no_site, raise_site_limit, serve, stop, summary, HERE, WORK, BASE
TAG = 'pt'; SHOP, OLD = f'apishop-{TAG}.dockpanel.test', f'apiold-{TAG}.dockpanel.test'; DB1, DB2 = f'api_shop_{TAG}', f'api_old_{TAG}'
R = WORK + '/panel-btmock'
login(); no_site(SHOP, OLD); raise_site_limit()
os.makedirs(R + '/a', exist_ok=True); os.makedirs(R + '/b', exist_ok=True)
KEY = secrets.token_hex(24)                    # 仿真宝塔的测试密钥：每次随机生成，不打印
fd = os.open(R + '/key', os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600); os.write(fd, KEY.encode()); os.close(fd)
mocks = [serve('python3', HERE + '/btmock.py', '18888', R + '/a', R + '/key', TAG, ready='http://127.0.0.1:18888/system'),
         serve('python3', HERE + '/btmock.py', '18889', R + '/b', R + '/key', TAG, 'deny-ip', ready='http://127.0.0.1:18889/system')]
up = WORK + '/panel-upstream'; os.makedirs(up, exist_ok=True); open(up + '/hello.txt', 'w').write('backend-says-hi')
A = {'url': 'http://127.0.0.1:18888/some-entrance', 'key': KEY}
def pull(body):
    s, j = call('POST', '/api/plus/bt/api/pull', body)
    if s != 200: return s, j
    job = j['job']
    for _ in range(160):
        time.sleep(1.5)
        s, st = call('GET', f'/api/plus/bt/api/pull/{job}')
        if s != 200 or st['state'] != 'running': return s, st
    return 0, {'state': 'timeout'}
d1 = d2 = d3 = ''
try:
    s, j = call('POST', '/api/plus/bt/api/test', {'url': A['url'], 'key': 'wrong-key-0123456789'}); ck('错误的密钥被指出', s == 422 and '密钥' in j.get('error', ''), (s, j))
    s, j = call('POST', '/api/plus/bt/api/test', {'url': 'http://127.0.0.1:18889', 'key': KEY}); ck('IP 不在白名单：给出 IP 和做法', '203.0.113.7' in j.get('error', '') and '白名单' in j.get('error', ''), (s, j))
    s, j = call('POST', '/api/plus/bt/api/test', {'url': 'http://127.0.0.1:18887', 'key': KEY}); ck('连不上：提示检查地址', '连不上' in j.get('error', ''), (s, j))
    s, j = call('POST', '/api/plus/bt/api/test', {'url': BASE, 'key': KEY}); ck('不是宝塔：提示开启 API', s != 200 and ('API' in j.get('error', '') or '连不上' in j.get('error', '')), (s, j))
    s, j = call('POST', '/api/plus/bt/api/test', {'url': 'file:///etc/passwd', 'key': KEY}); ck('非 http 地址被拒', s == 400, (s, j))
    s, j = call('POST', '/api/plus/bt/api/test', {'url': A['url']}); ck('没填密钥 400', s == 400, (s, j))
    s, j = call('POST', '/api/plus/bt/api/test', A); ck('连接成功，列出站点', s == 200 and j.get('panel_version') == '11.8.1' and SHOP in j.get('sites', []) and len(j['sites']) == 3 and j['databases'] == 3, (s, j))
    ck('返回里没有密钥', KEY not in json.dumps(j))

    open(R + '/a/requests.log', 'w').close()
    s, st = pull({**A, 'with_files': True, 'with_db': True}); print('   ', *st.get('log', [])[-4:], sep='\n    ')
    ck('拉取完成（不新建备份）', st.get('state') == 'done', st)
    d1 = st.get('dir', '')
    reqs = open(R + '/a/requests.log', encoding='utf-8', errors='replace').read()
    ck('对宝塔没有任何写操作', 'ToBackup' not in reqs and 'Del' not in reqs and 'Set' not in reqs and 'GetProxyList' not in reqs, reqs[-400:])
    ck('日志里没有密钥', KEY not in json.dumps(st))
    s, j = call('POST', '/api/plus/bt/inspect', {'dir': d1}); ck('拉取结果能被导入预览读懂', s == 200, (s, j))
    m = j['manifest']; names = [x['name'] for x in m['sites']]
    ck('不安全的站点名被跳过并提醒', '中文站' not in names and '中文站' in json.dumps(m['warnings'], ensure_ascii=False), (names, m['warnings']))
    shop = [x for x in m['sites'] if x['name'] == SHOP][0]; p = shop['_plan']
    ck('站点一：PHP 7.4、别名、伪静态、反代、证书、文件', p['legacy_php'] == '7.4' and p['aliases'] == ['www.' + SHOP] and p['rewrite'] and len(p['proxies']) == 1 and p['ssl'] and p['files'], p)
    ck('只带了本站的反代规则', p['proxies'][0]['target'] == 'http://127.0.0.1:18990' and p['proxies'][0]['host'] == '', p['proxies'])
    old = [x for x in m['sites'] if x['name'] == OLD][0]
    ck('站点二：没有备份时如实说明', old['_plan']['files'] is False and '没有现成的本地备份' in json.dumps(old['_plan']['notes'], ensure_ascii=False) and old['status'] == 'stopped', old)
    ck('备份很旧时写明日期', any('2026-01-05 03:00 的备份' in n and '重新拉取' in n for n in p['notes']), p['notes'])
    ck('数据库备份没有日期时也提醒', any(DB1 in w and '没有注明日期' in w for w in m['warnings']), m['warnings'])
    s, j = call('POST', '/api/plus/bt/import-site', {'dir': d1, 'site': OLD, 'databases': [DB2]}, 900)
    why = json.dumps([x['detail'] for x in j.get('steps', []) if not x['ok']], ensure_ascii=False)
    ck('导入没拉到的站点：说的是拉取时的原因，不提导出脚本的参数', s == 200 and why.count('没有现成的本地备份') == 2 and '--with-files' not in why, why)
    ck('撤销这次导入', undo_import(OLD))
    ck('只有注释的伪静态不算规则', old['_plan']['rewrite'] is False)
    dbs = {x['name']: x for x in m['databases']}
    ck('数据库：有备份的带导出文件，没有的不带', dbs[DB1]['_has']['dump'] and not dbs[DB2]['_has']['dump'] and dbs[DB1]['site_id'] == 1, dbs)
    disk = sh('sh', '-c', f'grep -rl mock-secret-must-not-be-kept {d1} | wc -l; stat -c %a {d1} {d1}/manifest.json {d1}/sites/{SHOP}/privkey.pem | tr "\\n" " "')
    ck('数据库密码没有落盘，目录和私钥权限收紧', disk.split() == ['0', '700', '600', '600'], disk)
    cr = {c['id']: c for c in m['crons']}
    ck('计划任务周期已换算', cr[21]['cron_expr'] == '15 3 * * *' and cr[22]['cron_expr'] == '*/5 * * * *' and cr[22]['status'] == 'disabled' and cr[23]['type'] == 'site', cr)

    s, st = pull({**A, 'with_files': True, 'with_db': True, 'make_backups': True, 'sites': [OLD]}); print('   ', *st.get('log', [])[-3:], sep='\n    ')
    ck('拉取完成（允许新建备份，只选站点二）', st.get('state') == 'done', st)
    d2 = st.get('dir', '')
    reqs = open(R + '/a/requests.log', encoding='utf-8', errors='replace').read()
    ck('只为缺备份的站点和库各建了一次备份', reqs.count('ToBackup') == 2, reqs[-300:])
    s, j = call('POST', '/api/plus/bt/inspect', {'dir': d2}); m = j.get('manifest', {})
    ck('只包含选中的站点和它的数据库', [x['name'] for x in m.get('sites', [])] == [OLD] and [x['name'] for x in m.get('databases', [])] == [DB2], m.get('databases'))
    ck('zip 备份已转换可用', m['sites'][0]['_plan']['files'] and m['databases'][0]['_has']['dump'], m['sites'][0]['_has'])
    s, st = pull({**A, 'with_files': True, 'with_db': True, 'make_backups': True, 'sites': [SHOP, OLD]}); d3 = st.get('dir', '')
    tries = open(R + '/a/requests.log', encoding='utf-8', errors='replace').read().count('ToBackup')
    ck('备份太旧的会要求新建，刚备份过的不会', st.get('state') == 'done' and tries == 4, (tries, st))
    s, j = call('POST', '/api/plus/bt/inspect', {'dir': d3}); sh3 = next(x for x in j['manifest']['sites'] if x['name'] == SHOP)['_plan']
    ck('新建不成就退回旧的那份，并写明', sh3['files'] and any('新建备份失败' in n and '2026-01-05' in n for n in sh3['notes']), sh3['notes'])
    s, j = call('POST', '/api/plus/bt/api/pull', {**A, 'sites': ['../etc']}); ck('非法站点名被拒', s == 400, (s, j))
    s, j = call('GET', '/api/plus/bt/api/pull/nosuchjob'); ck('不存在的任务 404', s == 404, (s, j))
    s, j = call('POST', '/api/plus/bt/import-site', {'dir': d1, 'site': SHOP, 'databases': [DB1]}, 1900)
    print(json.dumps(j, ensure_ascii=False)[:1400])
    ck('导入站点一', s == 200 and j.get('ok'), (s, j))
    ck('证书已安装', steps(j, '证书') and steps(j, '证书')[0]['ok'], steps(j, '证书'))
    ck('数据库（宝塔 11 的 zip 备份）已导入', any(x['ok'] for x in steps(j, '数据库')), steps(j, '数据库'))
    s, j = call('POST', '/api/plus/bt/import-site', {'dir': d2, 'site': OLD, 'databases': [DB2]}, 900)
    print(json.dumps(j, ensure_ascii=False)[:900])
    ck('导入站点二（来自新建的 zip 备份）', s == 200 and j.get('ok'), (s, j))
    ck('说明去掉了旧服务器的 open_basedir', 'open_basedir' in json.dumps(steps(j, '站点文件')), steps(j, '站点文件'))
    s, j = call('POST', '/api/plus/bt/import-cron', {'dir': d1, 'id': 21}); ck('导入计划任务', s == 200 and j.get('ok'), (s, j))
    s, j = call('POST', '/api/plus/bt/import-cron', {'dir': d1, 'id': 21}); ck('再导入一次不会多出一个', s == 200 and j.get('ok') and '没有重复创建' in j['detail'], (s, j))
    node('check_btapi.sh', TAG)
finally:
    # 收尾：只清这次测试自己建的东西
    ck('撤销站点一的导入', undo_import(SHOP)); ck('撤销站点二的导入', undo_import(OLD))
    ck('删除导入的计划任务', delete_cron('清理缓存') == 1)
    for d in (d1, d2, d3):
        if d: s, j = call('POST', '/api/plus/bt/bundles/remove', {'name': os.path.basename(d)}); ck('删掉拉取的迁移包 ' + os.path.basename(d), s == 200, (s, j))
    stop(*mocks); os.remove(R + '/key'); os.remove(up + '/hello.txt')
summary()
