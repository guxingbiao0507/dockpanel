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
    lib.delete_cron(f'{NAME}-heal')
    db(f"DELETE FROM maintenance_windows WHERE name = '{NAME}'")
    db(f"DELETE FROM managed_incidents WHERE title LIKE '%{NAME}%'")
    db(f"DELETE FROM system_logs WHERE source = 'uptime' AND message LIKE '%{NAME}%'")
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
    ck('保存后在汇总里读得到，首尾空格去掉', s == 200 and (o.get('retries'), o.get('json_path'), o.get('json_expect'), o.get('dns_expect')) == (2, 'data.status', 'ok', ''), (s, o))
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

    print('[2d] 更多设置：响应时间线、重复提醒、单独通知地址')
    ck('提醒间隔太短、时间线超范围、任务编号不合法：拒绝', call('PUT', f'/api/plus/uptime/{mid}/opts', {'remind_mins': 3})[0] == 400 and call('PUT', f'/api/plus/uptime/{mid}/opts', {'slow_ms': -1})[0] == 400 and call('PUT', f'/api/plus/uptime/{mid}/opts', {'task_cron': '../x'})[0] == 400, '')
    ck('通知地址：内网地址和 http 的拒绝', call('PUT', f'/api/plus/uptime/{mid}/opts', {'notify_url': 'https://127.0.0.1/hook'})[0] == 400 and call('PUT', f'/api/plus/uptime/{mid}/opts', {'notify_url': 'http://203.0.113.10/hook'})[0] == 400, '')
    ck('不存在的节点：拒绝', call('PUT', f'/api/plus/uptime/{mid}/opts', {'server_id': '00000000-0000-0000-0000-000000000001'})[0] == 400, '')
    s, j = call('PUT', f'/api/plus/uptime/{mid}/opts', {'slow_ms': 800, 'remind_mins': 10, 'notify_url': 'https://203.0.113.10/hook'})
    o = call('GET', '/api/plus/uptime/overview')[1]['monitors'][mid].get('opts', {})
    ck('保存后读得到；通知地址只说有没有，不回显', s == 200 and (o.get('slow_ms'), o.get('remind_mins'), o.get('notify_set')) == (800, 10, True) and '203.0.113' not in json.dumps(o), o)
    ck('通知地址在库里是加密的', db(f"SELECT notify_url LIKE '%203.0.113%' OR notify_url = '' FROM plus_monitor_opts WHERE monitor_id = '{mid}'") == 'f', '')
    call('PUT', f'/api/plus/uptime/{mid}/opts', {'slow_ms': 800, 'remind_mins': 10})
    ck('再保存时不带地址：原来的地址还在', db(f"SELECT notify_url <> '' FROM plus_monitor_opts WHERE monitor_id = '{mid}'") == 't', '')
    call('PUT', f'/api/plus/uptime/{mid}/opts', {'remind_mins': 10, 'notify_url': ''})
    ck('地址给空：去掉', db(f"SELECT notify_url = '' FROM plus_monitor_opts WHERE monitor_id = '{mid}'") == 't', '')
    # 持续异常的提醒：造一个已经异常 25 分钟的监控，等后台循环走一轮（一分钟一轮）
    db(f"UPDATE monitors SET status = 'down', enabled = true, last_checked_at = NOW(), check_interval = 3600 WHERE id = '{mid}'")
    db(f"INSERT INTO incidents (monitor_id, started_at, cause) VALUES ('{mid}', NOW() - INTERVAL '25 minutes', 'test')")
    end = time.time() + 100
    while time.time() < end and db(f"SELECT count(*) FROM panel_notifications WHERE title = '[仍然异常] {NAME}-a'") == '0': time.sleep(4)
    ck('异常持续超过提醒间隔：再提醒一次，说明已经多久', db(f"SELECT count(*) FROM panel_notifications WHERE title = '[仍然异常] {NAME}-a' AND message LIKE '%2_ 分钟%'") == '1', db(f"SELECT message FROM panel_notifications WHERE title LIKE '%{NAME}-a'"))
    time.sleep(65)
    ck('间隔没到不重复发', db(f"SELECT count(*) FROM panel_notifications WHERE title = '[仍然异常] {NAME}-a'") == '1', '')
    # 维护窗口里不提醒：把上次提醒改成很久以前，开一个维护窗口，等一轮
    win = db(f"INSERT INTO maintenance_windows (user_id, name, starts_at, ends_at) VALUES ('{me}', '{NAME}', NOW() - INTERVAL '1 minute', NOW() + INTERVAL '10 minutes') RETURNING id")
    db(f"UPDATE plus_monitor_opts SET reminded_at = NOW() - INTERVAL '20 minutes' WHERE monitor_id = '{mid}'"); time.sleep(70)
    ck('维护窗口期间不发重复提醒', bool(win) and db(f"SELECT count(*) FROM panel_notifications WHERE title = '[仍然异常] {NAME}-a'") == '1', win)
    db(f"DELETE FROM maintenance_windows WHERE name = '{NAME}'")
    db(f"UPDATE monitors SET enabled = false WHERE id = '{mid}'")

    print('[2e] 进程和脚本检测、异常时执行计划任务（等检查引擎跑一轮）')
    s, j = call('POST', '/api/plus/cron', {'name': f'{NAME}-heal', 'schedule': '0 5 1 1 *', 'script': 'echo healed', 'enabled': False}); heal = j.get('job', {}).get('id', '') if isinstance(j, dict) else ''
    ck('建一个只用来触发的计划任务', s == 200 and heal, (s, j))
    made = {}
    for key, kind, target, opt in [('ok', 'script', 'ok', {'script': 'echo fine'}), ('bad', 'script', 'bad', {'script': 'echo 队列里积压了 900 条; exit 3', 'task_cron': heal}),
                                   ('proc', 'process', 'p15_notify', {}), ('gone', 'process', 'dpplus-no-such-process', {})]:
        # 先停用着建好、存好设置，再一起启用：不让检查引擎在设置存进去之前先查一次
        made[key] = db(f"INSERT INTO monitors (user_id, url, name, check_interval, monitor_type, enabled) VALUES ('{me}', '{target}', '{NAME}-{key}', 30, '{kind}', false) RETURNING id").split()[0]
        if opt: call('PUT', f"/api/plus/uptime/{made[key]}/opts", opt)
    ids = "', '".join(made.values())
    db(f"UPDATE monitors SET enabled = true WHERE id IN ('{ids}')")
    end = time.time() + 120
    while time.time() < end and db(f"SELECT count(DISTINCT monitor_id) FROM monitor_checks WHERE monitor_id IN ('{ids}')") != '4': time.sleep(3)
    def got(key): return db(f"SELECT m.status || '|' || COALESCE((SELECT c.error FROM monitor_checks c WHERE c.monitor_id = m.id ORDER BY c.checked_at DESC LIMIT 1), '') FROM monitors m WHERE m.id = '{made[key]}'")
    ck('脚本退出码是 0：正常', got('ok') == 'up|', got('ok'))
    ck('脚本退出码不是 0：异常，输出写进原因', got('bad').startswith('down|') and '以 3 结束' in got('bad') and '积压了 900 条' in got('bad'), got('bad'))
    cause = db(f"SELECT cause FROM incidents WHERE monitor_id = '{made['bad']}' AND resolved_at IS NULL")
    ck('公开状态页会用到的故障原因里没有脚本输出', cause == '检查没有通过', cause)
    ck('自动建的公开事件里也没有', db(f"SELECT count(*) FROM managed_incidents WHERE description LIKE '%积压了 900%'") == '0', '')
    ck('进程在运行：正常', got('proc') == 'up|', got('proc'))
    ck('进程不在：异常并说明', got('gone').startswith('down|') and 'dpplus-no-such-process' in got('gone'), got('gone'))
    time.sleep(5)
    hist = call('GET', f'/api/plus/cron/{heal}/history')[1] if heal else {}
    ck('异常时启动了指定的计划任务，并记进系统日志', len(hist.get('runs', [])) == 1 and db(f"SELECT count(*) FROM system_logs WHERE source = 'uptime' AND message LIKE '%{NAME}-bad%已启动%'") == '1', hist)
    ck('写脚本和指定任务都记进操作记录', db(f"SELECT count(*) FROM activity_logs WHERE action IN ('plus.uptime.script', 'plus.uptime.task') AND target_name LIKE '{NAME}-%'") not in ('0', '1', '2'), '')
    # 心跳监控走的是原版另一条路：没按时上报时也要启动任务
    beat = db(f"INSERT INTO monitors (user_id, url, name, check_interval, monitor_type, enabled, status, last_checked_at, heartbeat_token) VALUES ('{me}', 'beat', '{NAME}-beat', 60, 'heartbeat', false, 'up', NOW() - INTERVAL '1 hour', 'dpplus-p15-beat') RETURNING id").split()[0]
    call('PUT', f'/api/plus/uptime/{beat}/opts', {'task_cron': heal}); db(f"UPDATE monitors SET enabled = true WHERE id = '{beat}'")
    end = time.time() + 100
    while time.time() < end and db(f"SELECT count(*) FROM system_logs WHERE source = 'uptime' AND message LIKE '%{NAME}-beat%已启动%'") == '0': time.sleep(3)
    ck('心跳没有按时上报：异常，也启动了计划任务', db(f"SELECT status FROM monitors WHERE id = '{beat}'") == 'down' and db(f"SELECT count(*) FROM system_logs WHERE source = 'uptime' AND message LIKE '%{NAME}-beat%已启动%'") == '1', '')
    # 普通账号的监控不能看机器内部
    other = db("SELECT id FROM users WHERE role <> 'admin' LIMIT 1")
    if other:
        low = db(f"INSERT INTO monitors (user_id, url, name, check_interval, monitor_type, enabled) VALUES ('{other}', 'postgres', '{NAME}-low', 30, 'process', true) RETURNING id").split()[0]
        end = time.time() + 100
        while time.time() < end and db(f"SELECT count(*) FROM monitor_checks WHERE monitor_id = '{low}'") == '0': time.sleep(3)
        ck('普通账号建的进程监控不检查，只说明原因', '只有管理员' in db(f"SELECT COALESCE(error, '') FROM monitor_checks WHERE monitor_id = '{low}' LIMIT 1"), '')
    db(f"UPDATE monitors SET enabled = false WHERE name LIKE '{NAME}%'")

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
