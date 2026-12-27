"""异地备份经面板接口的检查，并确认启用后不用手动触发、后台会自己同步。"""
import os, shutil, time
from lib import call, login, ck, summary
SRC = '/var/backups/dockpanel/dpplus-panel-test'; DST = '/var/lib/dockpanel/nas/dpplus-panel-test'
for p in (SRC, DST):
    if os.path.exists(p): raise SystemExit(p + ' 已存在，不覆盖')
login()
os.makedirs(SRC); os.makedirs(DST)
open(SRC + '/site.tar.gz', 'wb').write(os.urandom(20000)); old = time.time() - 600; os.utime(SRC + '/site.tar.gz', (old, old))
did = None
try:
    s, j = call('GET', '/api/plus/offsite'); ck('列表', s == 200 and j['nas_root'] == '/var/lib/dockpanel/nas', (s, j))
    s, j = call('PUT', '/api/plus/offsite/new', {'name': 'x', 'kind': 'smb'}); ck('未知类型 400 + 中文原因', s == 400 and '类型' in j.get('error', ''), (s, j))
    s, j = call('PUT', '/api/plus/offsite/new', {'name': '面板级测试', 'kind': 'dir', 'path': 'dpplus-panel-test', 'enabled': True, 'every_minutes': 10, 'require_mount': False})
    ck('保存', s == 200 and j.get('ok'), (s, j)); did = j['destination']['id']
    s, j = call('POST', f'/api/plus/offsite/{did}/test'); ck('测试连接', s == 200 and j.get('ok'), (s, j))
    ran = None
    for _ in range(90):               # 后台每 5 分钟看一次有没有到点的目的地，所以最多要等 5 分钟多一点
        time.sleep(4)
        s, j = call('GET', '/api/plus/offsite'); d = [x for x in j['destinations'] if x['id'] == did][0]
        if d['state']['last_run'] and not d['state']['running']: ran = d; break
    ck('没有手动触发也自动同步了', ran is not None and ran['state']['files'] > 0 and ran['state']['last_error'] == '', ran and ran['state'])
    ck('文件真的到了目的地', os.path.isfile(DST + '/dpplus-panel-test/site.tar.gz') and os.path.getsize(DST + '/dpplus-panel-test/site.tar.gz') == 20000, os.listdir(DST))
    s, j = call('GET', f'/api/plus/offsite/{did}/files'); ck('已上传文件列表', s == 200 and j['total'] > 0 and all(f['local'] for f in j['files']), (s, str(j)[:200]))
    os.remove(SRC + '/site.tar.gz')
    s, j = call('POST', f'/api/plus/offsite/{did}/fetch', {'path': 'dpplus-panel-test/site.tar.gz'}); ck('取回丢失的本机备份', s == 200 and j.get('ok') and os.path.getsize(SRC + '/site.tar.gz') == 20000, (s, j))
    s, j = call('POST', f'/api/plus/offsite/{did}/fetch', {'path': 'dpplus-panel-test/site.tar.gz'}); ck('本机已有时说明不覆盖', s == 409 and '不会覆盖' in j.get('error', ''), (s, j))
finally:
    # 收尾：只清这次测试自己建的东西
    if did: s, j = call('DELETE', f'/api/plus/offsite/{did}'); ck('删除目的地', s == 200, (s, j))
    s, j = call('GET', '/api/plus/offsite'); ck('列表里没有了', s == 200 and all(x['id'] != did for x in j['destinations']), j)
    shutil.rmtree(SRC); shutil.rmtree(DST)
summary()
