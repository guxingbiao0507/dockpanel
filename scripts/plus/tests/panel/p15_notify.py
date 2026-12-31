"""网站监控的汇总（状态条、可用率、证书）和推送服务。"""
import json, time, urllib.request, urllib.parse
from lib import call, ck, db, login, summary, session
import lib
NAME = 'dpplus-p15'
login()
me = db(f"SELECT id FROM users WHERE email = '{lib.EMAIL}'")
anon = session()


def push(token, body=None, query=None):
    """像脚本那样调用：不带 cookie，不带浏览器的请求头。"""
    url = lib.BASE + '/api/plus/push/send/' + token + ('?' + urllib.parse.urlencode(query) if query else '')
    r = urllib.request.Request(url, method='GET' if query else 'POST', data=None if body is None else json.dumps(body).encode(), headers={'Content-Type': 'application/json'} if body is not None else {})
    op = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    try:
        with op.open(r, timeout=30) as x: return x.status, json.loads(x.read())
    except urllib.error.HTTPError as e:
        raw = e.read()
        try: return e.code, json.loads(raw)
        except Exception: return e.code, {'raw': raw[:200].decode('utf-8', 'replace')}


def clean():
    db(f"DELETE FROM monitors WHERE name LIKE '{NAME}%'")
    db(f"DELETE FROM plus_push_keys WHERE name LIKE '{NAME}%'")
    db(f"DELETE FROM panel_notifications WHERE title LIKE '%{NAME}%'")
    db(f"DELETE FROM alerts WHERE alert_type = 'monitor_cert' AND title LIKE '%{NAME}%'")


clean()
try:
    print('[1] 监控汇总：状态条、可用率')
    # 监控直接写进库：面板不让监控内网地址，测试环境又不一定能上外网
    mid = db(f"INSERT INTO monitors (user_id, url, name, check_interval, monitor_type, enabled) VALUES ('{me}', 'https://127.0.0.1', '{NAME}-a', 60, 'http', false) RETURNING id").split()[0]
    quiet = db(f"INSERT INTO monitors (user_id, url, name, check_interval, monitor_type, enabled) VALUES ('{me}', 'http://127.0.0.1', '{NAME}-b', 60, 'http', false) RETURNING id").split()[0]
    # 50 次检查，一分钟一次：最早的 10 次里有 5 次失败，之后都正常；另有一条 10 天前的失败
    db(f"INSERT INTO monitor_checks (monitor_id, status_code, response_time, error, checked_at) SELECT '{mid}', CASE WHEN g > 45 THEN NULL ELSE 200 END, 120, CASE WHEN g > 45 THEN 'timeout' END, NOW() - make_interval(mins => g) FROM generate_series(1, 50) g")
    db(f"INSERT INTO monitor_checks (monitor_id, status_code, response_time, error, checked_at) VALUES ('{mid}', NULL, NULL, 'refused', NOW() - INTERVAL '10 days')")
    s, j = call('GET', '/api/plus/uptime/overview'); o = j.get('monitors', {}).get(mid, {}) if s == 200 else {}
    ck('状态条是最近 40 次，旧的在前，都是正常', s == 200 and o.get('bar') == [1] * 40, (s, o.get('bar')))
    ck('24 小时可用率 45/50 = 90%', o.get('uptime_24h') == 90, o.get('uptime_24h'))
    ck('30 天可用率把 10 天前那次也算上：45/51', o.get('uptime_30d') == 88.24, o.get('uptime_30d'))
    ck('没有检查记录的监控不出现在汇总里，页面按空处理', quiet not in j.get('monitors', {}), '')
    ck('汇总带着证书提醒线', j.get('cert_warn_days') == 14, j.get('cert_warn_days'))
    db(f"INSERT INTO monitor_checks (monitor_id, status_code, response_time, error) VALUES ('{mid}', NULL, NULL, 'down now')")
    ck('刚失败的一次排在状态条最右边', call('GET', '/api/plus/uptime/overview')[1]['monitors'][mid]['bar'][-1] == 0, '')

    print('[2] 证书到期')
    s, j = call('POST', f'/api/plus/uptime/{mid}/cert', {})
    ck('内网地址的证书不去读，说明原因并记下来', s == 200 and j.get('error') and '内网' in j['error'] and db(f"SELECT count(*) FROM plus_uptime_cert WHERE monitor_id = '{mid}' AND error <> '' AND not_after IS NULL") == '1', (s, j))
    ck('不是 https 的监控没有证书可查', call('POST', f'/api/plus/uptime/{quiet}/cert', {})[0] == 400, '')
    ck('没有的监控返回 404', call('POST', '/api/plus/uptime/00000000-0000-0000-0000-000000000001/cert', {})[0] == 404, '')
    db(f"UPDATE plus_uptime_cert SET not_after = NOW() + INTERVAL '9 days 1 hour', error = '' WHERE monitor_id = '{mid}'")
    c = call('GET', '/api/plus/uptime/overview')[1]['monitors'][mid].get('cert', {})
    ck('汇总里有证书剩余天数', c.get('days') == 9 and c.get('not_after'), c)

    print('[2b] 附加设置：连续失败次数、JSON 规则、期望的解析地址')
    s, j = call('PUT', f'/api/plus/uptime/{mid}/opts', {'retries': 2, 'json_path': ' data.status ', 'json_expect': 'ok'})
    o = call('GET', '/api/plus/uptime/overview')[1]['monitors'][mid].get('opts', {})
    ck('保存后在汇总里读得到，首尾空格去掉', s == 200 and o == {'retries': 2, 'json_path': 'data.status', 'json_expect': 'ok', 'dns_expect': ''}, (s, o))
    ck('次数超出范围、期望地址不是 IP：拒绝', call('PUT', f'/api/plus/uptime/{mid}/opts', {'retries': 11})[0] == 400 and call('PUT', f'/api/plus/uptime/{mid}/opts', {'dns_expect': 'not-an-ip'})[0] == 400, '')
    ck('没有的监控：404', call('PUT', '/api/plus/uptime/00000000-0000-0000-0000-000000000001/opts', {'retries': 1})[0] == 404, '')
    ck('不认识的监控类型原版照样拒绝', call('POST', '/api/monitors', {'name': f'{NAME}-x', 'url': 'localhost', 'monitor_type': 'smtp'})[0] == 400, '')

    print('[2c] 域名解析监控，和连续失败才算异常（等检查引擎跑三轮，约三分钟）')
    s, j = call('POST', '/api/monitors', {'name': f'{NAME}-dns', 'url': 'localhost', 'monitor_type': 'dns', 'check_interval': 30}); did = j.get('id') if isinstance(j, dict) else None
    ck('可以创建 dns 类型的监控', s == 201 and did, (s, j))
    def wait_checks(n, limit=100):
        end = time.time() + limit
        while time.time() < end:
            if db(f"SELECT count(*) FROM monitor_checks WHERE monitor_id = '{did}'") == str(n): return True
            time.sleep(3)
        return False
    def state(): return db(f"SELECT m.status || '|' || COALESCE((SELECT c.error FROM monitor_checks c WHERE c.monitor_id = m.id ORDER BY c.checked_at DESC LIMIT 1), '') FROM monitors m WHERE m.id = '{did}'")
    if did:
        ck('能解析出地址：正常', wait_checks(1) and state() == 'up|', state())
        call('PUT', f'/api/plus/uptime/{did}/opts', {'retries': 1, 'dns_expect': '192.0.2.1'}); call('POST', f'/api/monitors/{did}/check', {})
        ok = wait_checks(2); st = state()
        ck('解析结果里没有期望的地址：这次检查记为失败并说明，但设了多等一次，状态先不变', ok and st.startswith('up|') and '192.0.2.1' in st, st)
        call('POST', f'/api/monitors/{did}/check', {})
        ok = wait_checks(3); st = state()
        ck('连续第二次失败：算异常', ok and st.startswith('down|'), st)
        ck('异常时开了故障记录', db(f"SELECT count(*) FROM incidents WHERE monitor_id = '{did}' AND resolved_at IS NULL") == '1', '')

    print('[3] 推送服务：地址只显示一次，面板只存摘要')
    s, j = call('POST', '/api/plus/push/keys', {'name': f'{NAME}-backup'}); token = j.get('token', ''); kid = j.get('id')
    ck('创建后拿到一次性的密钥', s == 200 and len(token) == 64 and j.get('hint') == token[-4:], (s, {k: v for k, v in j.items() if k != 'token'}))
    ck('库里没有密钥原文', db(f"SELECT count(*) FROM plus_push_keys WHERE token_hash = '{token}' OR hint = '{token}'") == '0' and db(f"SELECT length(token_hash) FROM plus_push_keys WHERE id = '{kid}'") == '64', '')
    s, j = call('GET', '/api/plus/push/keys'); mine = [k for k in j.get('keys', []) if k['id'] == kid]
    ck('列表里只有名称和密钥结尾，没有密钥', s == 200 and mine and 'token' not in mine[0] and token not in json.dumps(j) and isinstance(j.get('channels'), list), (s, mine))
    ck('名称不能为空', call('POST', '/api/plus/push/keys', {'name': '  '})[0] == 400, '')
    ck('创建地址记进操作日志', db(f"SELECT count(*) FROM activity_logs WHERE action = 'plus.push.key.create' AND target_name = '{NAME}-backup'") not in ('', '0'), '')

    print('[4] 推送：不用登录，凭地址发消息')
    s, j = push(token, {'title': f'{NAME} 备份完成', 'content': '用时 3 分钟', 'level': 'warn'})
    ck('JSON 推送成功，级别认得别名', s == 200 and j.get('ok') is True and j.get('level') == 'warning' and isinstance(j.get('channels'), int), (s, j))
    row = db(f"SELECT severity || '|' || category || '|' || (message LIKE '%用时 3 分钟%') || '|' || (message LIKE '%{NAME}-backup%') FROM panel_notifications WHERE user_id = '{me}' AND title LIKE '%{NAME} 备份完成%'")
    ck('消息出现在面板通知里，带着级别、正文和来自哪个地址', row == 'warning|push|true|true', row)
    s, j = push(token, query={'title': f'{NAME} 磁盘告警', 'content': '/data 已用 95%', 'level': 'critical'})
    ck('直接请求网址也能推送', s == 200 and j.get('level') == 'critical' and db(f"SELECT count(*) FROM panel_notifications WHERE title LIKE '%[严重] {NAME} 磁盘告警%'") == '1', (s, j))
    s, j = push(token, {'text': f'{NAME} 只有正文的一条\n第二行'})
    ck('只有正文时拿第一行当标题', s == 200 and db(f"SELECT count(*) FROM panel_notifications WHERE title = '{NAME} 只有正文的一条'") == '1', (s, j))
    ck('标题和正文都没有：拒绝', push(token, {})[0] == 400 and push(token, {'title': '  '})[0] == 400, '')
    ck('不存在的地址：404，不说有没有这个地址', push('0' * 64, {'title': 'x'})[0] == 404, '')
    s, j = call('GET', '/api/plus/push/log'); mine = [x for x in j.get('log', []) if x['key'] == f'{NAME}-backup']
    ck('推送记录有三条，最新的在前', s == 200 and len(mine) == 3 and mine[0]['title'].startswith(f'{NAME} 只有正文') and mine[-1]['level'] == 'warning', (s, mine))
    ck('地址上记着用了几次', db(f"SELECT used_count || '|' || (last_used_at IS NOT NULL) FROM plus_push_keys WHERE id = '{kid}'") == '3|true', '')

    print('[5] 限速、停用、删除')
    codes = [push(token, {'title': f'{NAME} 连发 {i}'})[0] for i in range(20)]
    ck('一分钟 20 条：前 17 条成功，之后 429', codes[:17] == [200] * 17 and codes[17:] == [429] * 3, codes)
    ck('被限速的没有进通知', db(f"SELECT count(*) FROM panel_notifications WHERE title LIKE '{NAME} 连发%'") == '17', '')
    s2, j2 = call('POST', '/api/plus/push/keys', {'name': f'{NAME}-other'}); other = j2.get('token', '')
    ck('别的地址不受这个地址的限速影响', push(other, {'title': f'{NAME} 另一个地址'})[0] == 200, '')
    ck('停用后推送被拒绝', call('PUT', f'/api/plus/push/keys/{kid}', {'enabled': False})[0] == 200 and push(token, {'title': 'x'})[0] == 404, '')
    ck('删除别人的或不存在的地址：404', call('DELETE', '/api/plus/push/keys/00000000-0000-0000-0000-000000000001')[0] == 404, '')
    ck('删除后地址失效，记录一起删', call('DELETE', f"/api/plus/push/keys/{j2.get('id')}")[0] == 200 and push(other, {'title': 'x'})[0] == 404 and db(f"SELECT count(*) FROM plus_push_log l JOIN plus_push_keys k ON k.id = l.key_id WHERE k.name = '{NAME}-other'") == '0', '')
    ck('管理接口要登录：没登录看不到地址列表', anon('GET', '/api/plus/push/keys')[0] == 401 and anon('GET', '/api/plus/push/log')[0] == 401, '')
finally:
    clean()
summary()
