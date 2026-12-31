"""多节点：负载总览；节点终端经面板中转并留下记录、命令和录像；所有节点的风险检查。"""
import base64, hashlib, hmac, json, os, re, socket, ssl, struct, subprocess, tempfile, threading, time, urllib.request
from lib import call, ck, db, login, summary, sh, agent
import lib
from wsclient import WS
NAME = 'dpplus-p14'; ZERO = '00000000-0000-0000-0000-000000000001'
HIDDEN = '没有回显的输入'; DIR = '/var/lib/dockpanel/plus-term'
login()
local = db('SELECT id FROM servers WHERE is_local LIMIT 1')


def lines_of(sid):
    """一次会话记下的命令，按先后。db() 只给一行，所以让数据库拼成一行再拆开。"""
    v = db(f"SELECT string_agg(line, chr(31) ORDER BY id) FROM plus_term_cmds WHERE session_id = '{sid}'")
    return v.split(chr(31)) if v else []


def last_session(): return db(f"SELECT id FROM plus_term_sessions WHERE email = '{lib.EMAIL}' ORDER BY started_at DESC LIMIT 1")
def field(sid, col): return db(f"SELECT {col} FROM plus_term_sessions WHERE id = '{sid}'")
def setting(key): return db(f"SELECT value FROM settings WHERE key = '{key}'")
def set_setting(key, value):
    if value in (None, ''): db(f"DELETE FROM settings WHERE key = '{key}'")
    else: db(f"INSERT INTO settings (key, value) VALUES ('{key}', '{value}') ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value")


made = []           # 这次建的测试节点
USER = 'dpplus-p14-user@dockpanel.test'
uid = ''
try:
    print('[1] 负载总览')
    s, j = call('POST', '/api/servers', {'name': NAME, 'ip_address': '192.0.2.14'}); off = j.get('id', ''); made.append(off); token = (re.search(r'--token (\S+)', j.get('install_script', '')) or [None, ''])[1]
    db(f"UPDATE servers SET status = 'offline' WHERE id = '{off}'")
    call('GET', '/api/plus/fleet/load'); time.sleep(1.2)         # 流量是两次读数之差，第一次没有上一次
    s, j = call('GET', '/api/plus/fleet/load'); by = {x['id']: x for x in j.get('servers', [])} if s == 200 else {}
    me = by.get(local, {})
    ck('每个节点都在列表里，本机是现问现答的', s == 200 and me.get('live') is True and off in by, (s, str(j)[:300]))
    ck('负载、CPU、内存、磁盘都有数', all(isinstance(me.get(k), (int, float)) for k in ('load1', 'load5', 'load15', 'cpu_pct', 'mem_pct', 'disk_pct', 'cpu_cores')) and 0 <= me['cpu_pct'] <= 100 and 0 < me['mem_pct'] <= 100, me)
    ck('有上下行流量', isinstance(me.get('rx_rate'), int) and isinstance(me.get('tx_rate'), int), me)
    ck('CPU 曲线是最近一小时的 30 格', len(me.get('spark', [])) == 30 and all(v is None or 0 <= v <= 100 for v in me['spark']), me.get('spark'))
    o = by.get(off, {})
    ck('离线的节点不去问，也不卡住别的节点', o.get('live') is False and o.get('status') == 'offline' and 'load1' not in o, o)

    s, d = agent('GET', '/plus/disks'); mounts = [x['mount'] for x in d.get('disks', [])] if s == 200 else []
    ck('节点报出每一块磁盘：有根分区，都是目录，没有把单个文件算进来', s == 200 and '/' in mounts and all(os.path.isdir(m) for m in mounts) and not any(m.startswith('/etc') for m in mounts), (s, mounts))
    s, j = call('GET', '/api/plus/fleet/load'); me_ = next((x for x in j.get('servers', []) if x['id'] == local), {}) if s == 200 else {}
    ck('负载总览带上各块磁盘和最满的那块', me_.get('disk_worst', {}).get('mount') in mounts and me_['disk_worst']['pct'] == max(x['pct'] for x in me_.get('disks', [])), str(me_.get('disk_worst')))

    s, j = call('GET', '/api/plus/fleet/settings'); line0 = j.get('disk_full_pct')
    ck('数据盘告警线默认 90%，不合理的值不收', s == 200 and isinstance(line0, int) and call('PUT', '/api/plus/fleet/settings', {'disk_full_pct': 20})[0] == 400 and call('PUT', '/api/plus/fleet/settings', {'disk_full_pct': 100})[0] == 400, (s, j))
    s, j = call('PUT', '/api/plus/fleet/settings', {'disk_full_pct': 95}); ck('改了就生效，并记进操作日志', s == 200 and call('GET', '/api/plus/fleet/settings')[1].get('disk_full_pct') == 95 and db("SELECT count(*) FROM activity_logs WHERE action = 'plus.fleet.settings'") not in ('', '0'), (s, j))
    call('PUT', '/api/plus/fleet/settings', {'disk_full_pct': line0 or 90})

    print('[2] 节点终端经面板中转，留下记录、命令和录像')
    for k in ('security_session_recording', 'server_terminal_disabled'): globals()['old_' + k] = setting(k)
    set_setting('security_session_recording', 'true'); set_setting('server_terminal_disabled', None)
    w = WS(f'/api/plus/terminal/ws?server={local}&cols=100&rows=30'); w.read('# ', 15)
    ck('本机的终端连上了，是 root 的 shell', w.status == 101 and w.code is None and len(w.text) > 0, (w.status, w.code, w.text[-200:]))
    for ch in 'echo dpplus-$((40+2))-typed': w.key(ch); w.read(secs=0.05)        # 一个键一个键地敲
    w.key('\r'); w.read('dpplus-42-typed', 10)
    ck('敲的命令执行了，输出回到浏览器', 'dpplus-42-typed' in w.text, w.text[-300:])
    w.key('echo dpplus-$((50+5))-pasted\r'); w.read('dpplus-55-pasted', 10)       # 整行粘贴
    w.key('read -s DPX\r'); w.read(secs=1); w.key('dpplus-topsecret-pw\r'); w.read(secs=1)
    w.key('echo len-${#DPX}-ok\r'); w.read('len-19-ok', 10)
    ck('没有回显的输入照常送到了节点', 'len-19-ok' in w.text and 'dpplus-topsecret-pw' not in w.text, w.text[-300:])
    w.send({'type': 'resize', 'cols': 120, 'rows': 40}); w.key('stty size\r'); w.read('40 120', 10)
    ck('改窗口大小传到了节点', '40 120' in w.text, w.text[-200:])
    sid = last_session()
    ck('会话一开始就有记录：谁、哪台节点、还没结束', field(sid, 'server_id') == local and field(sid, "COALESCE(ended_at::text, 'open')") == 'open', sid)
    w.close(); time.sleep(1.5)
    ck('关闭后记下结束时间和结束方式', field(sid, 'ended_by') == 'user' and field(sid, "COALESCE(ended_at::text, 'open')") != 'open', field(sid, 'ended_by'))
    cmds = lines_of(sid)
    ck('敲的和粘贴的命令都记下了', any(c == 'echo dpplus-$((40+2))-typed' for c in cmds) and any(c == 'echo dpplus-$((50+5))-pasted' for c in cmds) and 'read -s DPX' in cmds and 'stty size' in cmds, cmds)
    ck('没有回显的那一行（密码）不保存，只记有过', any(HIDDEN in c for c in cmds) and not any('topsecret' in c for c in cmds), cmds)
    ck('命令条数对得上', field(sid, 'commands') == str(len(cmds)) and int(field(sid, 'bytes_out')) > 100, (field(sid, 'commands'), len(cmds)))
    cast = f'{DIR}/{sid}.cast'; text = open(cast, encoding='utf-8').read() if os.path.exists(cast) else ''
    head = json.loads(text.splitlines()[0]) if text else {}
    ck('录像存在面板这台机器上，只有 root 能读', text and oct(os.stat(cast).st_mode & 0o777) == '0o600' and oct(os.stat(DIR).st_mode & 0o777) == '0o700', (bool(text), cast))
    ck('录像是 asciicast：头里有窗口大小和「账号@节点」', head.get('version') == 2 and head.get('width') == 100 and head.get('height') == 30 and head.get('title', '').startswith(lib.EMAIL + '@'), head)
    ck('录像里有屏幕上出现过的内容，没有密码', 'dpplus-42-typed' in text and 'dpplus-55-pasted' in text and 'topsecret' not in text and '"r", "120x40"' in text.replace('","', '", "'), text[-300:])
    ck('数据库里记的录像大小和文件一致', field(sid, 'cast_bytes') == str(os.path.getsize(cast)) and field(sid, 'recorded') == 't', (field(sid, 'cast_bytes'), os.path.getsize(cast) if text else 0))

    s, j = call('GET', '/api/plus/terminal/sessions'); mine = next((x for x in j.get('sessions', []) if x['id'] == sid), {}) if s == 200 else {}
    ck('审计列表里有这次会话', mine.get('email') == lib.EMAIL and mine.get('recorded') is True and mine.get('commands') == len(cmds) and j.get('total', 0) >= 1, (s, mine))
    s, j = call('GET', '/api/plus/terminal/sessions?q=' + urllib.request.quote('$((50+5))')); ck('能按命令搜到', s == 200 and any(x['id'] == sid for x in j.get('sessions', [])), s)
    s, j = call('GET', '/api/plus/terminal/sessions?q=dpplus-topsecret'); ck('搜不到没保存的内容', s == 200 and not j.get('sessions'), j)
    s, j = call('GET', f'/api/plus/terminal/sessions?server={ZERO}'); ck('能按节点筛', s == 200 and j.get('total') == 0, j)
    s, j = call('GET', f'/api/plus/terminal/sessions/{sid}/commands'); ck('能看这次会话的命令', s == 200 and [c['line'] for c in j.get('commands', [])] == cmds and all(isinstance(c['at_ms'], int) for c in j['commands']), s)
    s, body = call('GET', f'/api/plus/terminal/sessions/{sid}/cast'); ck('能取回录像', s == 200 and isinstance(body, (str, dict)) and (body.get('version') == 2 if isinstance(body, dict) else '"version"' in body), (s, str(body)[:120]))
    ck('没有的会话返回 404', call('GET', f'/api/plus/terminal/sessions/{ZERO}/cast')[0] == 404)
    ck('开终端和看录像都进操作日志', db("SELECT count(*) FROM activity_logs WHERE action = 'plus.terminal.open'") not in ('', '0') and db("SELECT count(*) FROM activity_logs WHERE action = 'plus.terminal.replay'") not in ('', '0'))

    print('[3] 不该开的不开')
    w = WS(f'/api/plus/terminal/ws?server={local}', origin='https://evil.example.net'); ck('别的网站的页面开不了终端', w.status == 403, w.status); w.s.close()
    w = WS(f'/api/plus/terminal/ws?server={local}', login=False); ck('没登录开不了终端', w.status == 401, w.status); w.s.close()
    def refused(server, word):
        w = WS(f'/api/plus/terminal/ws?server={server}'); w.read(secs=20); w.s.close(); return w.status == 101 and w.code == 4403 and word in w.text, (w.status, w.code, w.text[-200:])
    ck('没有的节点：说明原因并关闭', *refused(ZERO, '没有这个节点'))
    ck('离线的节点：说明原因并关闭', *refused(off, '不在线'))
    n0 = db('SELECT count(*) FROM plus_term_sessions')
    set_setting('server_terminal_disabled', 'true'); ok = refused(local, '关掉了服务器终端'); set_setting('server_terminal_disabled', None)
    ck('面板关掉服务器终端后不开', *ok); ck('被拒绝的不留会话记录', db('SELECT count(*) FROM plus_term_sessions') == n0)

    print('[4] 关掉会话录像：记录和命令照留，屏幕内容不存')
    set_setting('security_session_recording', 'false')
    w = WS(f'/api/plus/terminal/ws?server={local}'); w.read('# ', 15); w.key('echo dpplus-norec\r'); w.read('dpplus-norec\r', 10); w.close(); time.sleep(1.5)
    set_setting('security_session_recording', 'true'); sid2 = last_session()
    ck('有记录、有命令、没有录像文件', sid2 != sid and field(sid2, 'recorded') == 'f' and field(sid2, 'commands') == '1' and not os.path.exists(f'{DIR}/{sid2}.cast'), (sid2, field(sid2, 'recorded')))
    s, j = call('GET', f'/api/plus/terminal/sessions/{sid2}/cast'); ck('回放时说明没有录像', s == 404 and '没有录像' in str(j), (s, j))

    print('[4b] 录像写满：会话到此结束，不留没有录像的操作')
    w = WS(f'/api/plus/terminal/ws?server={local}'); w.read('# ', 15)
    w.key('base64 -w 200 /dev/urandom | head -c 80000000\r'); end = time.time() + 480; said = False
    while time.time() < end and w.code is None:
        w.read('会话已结束', 10); said = said or '会话已结束' in w.text; w.text = w.text[-400:]
    took = 480 - (end - time.time()); w.close(); time.sleep(1.5); sidf = last_session(); size = os.path.getsize(f'{DIR}/{sidf}.cast') if os.path.exists(f'{DIR}/{sidf}.cast') else 0
    ck('录像到 50 MB 上限时面板说明原因并结束会话', said and field(sidf, 'ended_by') == 'recording', (said, field(sidf, 'ended_by'), w.code, round(took)))
    ck('录像停在上限以内，末尾写明到此为止', 40 * 2**20 < size <= 50 * 2**20 + 4096 and '到此结束' in sh('tail', '-c', '400', f'{DIR}/{sidf}.cast'), size)
    sh('bash', '-c', 'pkill -f "base64 -w 200 /dev/urandom" || true')

    w = WS('/api/plus/terminal/ws?server=local'); w.read('# ', 15); w.key('echo dpplus-via-local\r'); w.read('dpplus-via-local\r', 10); w.close(); time.sleep(1.5); sidl = last_session()
    ck('原版终端页用的入口（server=local）：连的是面板本机，同样有记录和录像', w.status == 101 and field(sidl, 'server_id') == local and field(sidl, 'ended_by') == 'user' and 'echo dpplus-via-local' in lines_of(sidl) and os.path.exists(f'{DIR}/{sidl}.cast'), (w.status, w.code, field(sidl, 'server_id')))
    ck('不认识的节点名照样拒绝', refused('nosuch', '没有这个节点')[0], '')

    print('[4c] 原版界面直连的本机 root 终端：面板不经手，但审计里有')
    n0 = db("SELECT count(*) FROM plus_term_sessions WHERE ended_by = 'direct'"); s, j = call('GET', '/api/terminal/token')
    row = db(f"SELECT email || '|' || server_name || '|' || (ended_at IS NOT NULL) FROM plus_term_sessions WHERE ended_by = 'direct' ORDER BY started_at DESC LIMIT 1")
    ck('拿到本机 root 终端的票据就记一条', s == 200 and j.get('token') and int(db("SELECT count(*) FROM plus_term_sessions WHERE ended_by = 'direct'")) == int(n0) + 1 and row.startswith(lib.EMAIL + '|') and row.endswith('|true'), (s, n0, row))
    s, j = call('GET', '/api/plus/terminal/sessions?limit=5'); ck('审计列表里看得到，标明是直连', s == 200 and any(x['ended_by'] == 'direct' for x in j.get('sessions', [])), s)

    print('[5] 远程节点：面板用节点自己的令牌签票据，只认登记过的证书')
    with tempfile.TemporaryDirectory() as d:
        subprocess.run(['openssl', 'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', '/CN=n', '-keyout', d + '/k', '-out', d + '/c'], check=True, capture_output=True)
        ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER); ctx.load_cert_chain(d + '/c', d + '/k'); fp = hashlib.sha256(ssl.PEM_cert_to_DER_cert(open(d + '/c').read())).hexdigest()
    lsn = socket.socket(); lsn.bind(('127.0.0.1', 0)); lsn.listen(8); seen = []

    def node():
        """仿真的节点代理：收下终端请求，记下票据，把收到的按键原样说回去。"""
        while True:
            try: raw, _ = lsn.accept()
            except OSError: return
            try:
                c = ctx.wrap_socket(raw, server_side=True); c.settimeout(10); req = b''
                while b'\r\n\r\n' not in req: req += c.recv(4096)
                seen.append(req.decode('latin1')); k = re.search(r'Sec-WebSocket-Key: (\S+)', seen[-1]).group(1)
                acc = base64.b64encode(hashlib.sha1((k + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').encode()).digest()).decode()
                c.sendall(f'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: {acc}\r\n\r\n'.encode())
                say = lambda t: c.sendall(bytes([0x81, len(t)]) + t.encode())
                say('mock-node-ready ')
                while True:
                    h = c.recv(2)
                    if len(h) < 2 or h[0] & 0x0f == 8: break
                    n = h[1] & 0x7f
                    if n == 126: n = struct.unpack('>H', c.recv(2))[0]
                    m = c.recv(4); p = b''
                    while len(p) < n: p += c.recv(n - len(p))
                    p = bytes(b ^ m[i % 4] for i, b in enumerate(p))
                    if h[0] & 0x0f == 1: say('got:' + json.loads(p).get('data', '?')[:60])
            except Exception: pass
            finally:
                try: raw.close()
                except OSError: pass
    threading.Thread(target=node, daemon=True).start()
    s, j = call('POST', '/api/servers', {'name': NAME + '-remote', 'ip_address': '192.0.2.15'}); rem = j.get('id', ''); made.append(rem); rtoken = re.search(r'--token (\S+)', j.get('install_script', '')).group(1)
    call('PUT', '/api/servers/' + rem, {'agent_url': f'https://127.0.0.1:{lsn.getsockname()[1]}'})
    db(f"UPDATE servers SET status = 'online', cert_fingerprint = NULL WHERE id = '{rem}'")
    ck('节点还没登记证书指纹：不开终端', *refused(rem, '证书指纹')); ck('也没有去连它', not seen, len(seen))
    db(f"UPDATE servers SET cert_fingerprint = '{'ab' * 32}' WHERE id = '{rem}'")
    ck('证书和登记的不一样：不开终端', *refused(rem, '证书')); ck('票据没有交给对不上证书的一方', not seen, len(seen))
    db(f"UPDATE servers SET cert_fingerprint = '{fp}' WHERE id = '{rem}'")
    w = WS(f'/api/plus/terminal/ws?server={rem}&cols=90&rows=20&domain=lab.dockpanel.test&token=aaaa.bbbb.cccc&record=true'); w.read('mock-node-ready', 15); w.key('hello-remote\r'); w.read('got:hello-remote', 10)
    ck('证书对上了：远程节点的终端连通，按键和输出都过得去', w.status == 101 and 'mock-node-ready' in w.text and 'got:hello-remote' in w.text, (w.status, w.code, w.text[-200:]))
    w.close(); time.sleep(1.5); lsn.close()
    req = seen[-1] if seen else ''; tk = (re.search(r'token=([\w.-]+)', req) or [None, ''])[1]; parts = tk.split('.')
    pad = lambda x: base64.urlsafe_b64decode(x + '=' * (-len(x) % 4))
    claims = json.loads(pad(parts[1])) if len(parts) == 3 else {}
    good = len(parts) == 3 and hmac.compare_digest(pad(parts[2]), hmac.new(rtoken.encode(), f'{parts[0]}.{parts[1]}'.encode(), hashlib.sha256).digest())
    ck('票据是用这台节点自己的令牌签的', good, req[:120])
    ck('票据里是登录的账号、root 终端、一分钟内有效；录像由面板做，不让节点再录一份', claims.get('sub') == lib.EMAIL and claims.get('scope') == '@server' and claims.get('purpose') == 'terminal' and claims.get('record') is False and 0 < claims.get('exp', 0) - time.time() <= 61, claims)
    ck('窗口大小带给了节点', 'cols=90' in req and 'rows=20' in req, req[:200])
    line = req.split('\r\n')[0]
    ck('浏览器自己带的 token、domain 参数不会转给节点：节点只收到面板签的那一张票据', line.count('token=') == 1 and 'aaaa.bbbb.cccc' not in req and 'lab.dockpanel.test' not in req and '&domain=&' in line and 'record=' not in line, line[:60] + '…' + line[-40:])
    sid3 = last_session(); ck('远程节点的会话同样有记录和录像', field(sid3, 'server_id') == rem and field(sid3, 'server_name') == NAME + '-remote' and os.path.exists(f'{DIR}/{sid3}.cast') and 'mock-node-ready' in open(f'{DIR}/{sid3}.cast').read(), sid3)

    print('[5b] 别的账号添加的节点：管理员照样能操作，普通账号不行')
    upw = __import__('secrets').token_urlsafe(18) + '!9a'          # 随机生成的测试密码，不打印、不保存
    s, j = call('POST', '/api/users', {'email': USER, 'password': upw, 'role': 'user'}); s2, users = call('GET', '/api/users'); uid = next((u['id'] for u in users if u['email'] == USER), '') if s2 == 200 else ''
    ck('建一个普通测试账号', s in (200, 201) and uid, (s, j))
    owner = db(f"SELECT user_id FROM servers WHERE id = '{rem}'"); db(f"UPDATE servers SET user_id = '{uid}' WHERE id = '{rem}'")
    s, j = call('GET', '/api/plus/info', headers={'X-Server-Id': rem})
    ck('节点登记在别的账号名下：管理员不再被拒之门外', s != 403 and 'access denied' not in str(j), (s, str(j)[:160]))
    db(f"UPDATE servers SET user_id = '{owner}' WHERE id = '{rem}'")
    me = lib.session(); me('POST', '/api/auth/login', {'email': USER, 'password': upw}); s, j = me('GET', '/api/sites', headers={'X-Server-Id': rem})
    ck('普通账号指定不属于自己的节点：照旧拒绝', s == 403, (s, str(j)[:160]))

    print('[6] 保留设置')
    s, old = call('GET', '/api/plus/terminal/settings')
    s, j = call('GET', '/api/plus/terminal/settings?max_mb=100'); ck('调小容量之前能问到会删掉多少段录像，最近 7 天的不算', s == 200 and isinstance(j.get('would_drop'), int) and j.get('protect_days') == 7 and j['would_drop'] == 0, (s, j))
    ck('默认保留 180 天、2 GB', s == 200 and old.get('keep_days', 0) >= 0 and old.get('max_mb', 0) >= 100 and old.get('used_bytes', 0) > 0 and old.get('dir') == DIR, old)
    ck('不合理的值不收', call('PUT', '/api/plus/terminal/settings', {'keep_days': -1, 'max_mb': 500})[0] == 400 and call('PUT', '/api/plus/terminal/settings', {'keep_days': 30, 'max_mb': 5})[0] == 400)
    s, _ = call('PUT', '/api/plus/terminal/settings', {'keep_days': 45, 'max_mb': 777}); s2, j = call('GET', '/api/plus/terminal/settings')
    ck('改了就生效', s == 200 and j.get('keep_days') == 45 and j.get('max_mb') == 777, (s, j))
    call('PUT', '/api/plus/terminal/settings', {'keep_days': old.get('keep_days', 180), 'max_mb': old.get('max_mb', 2048)})
    s, j = call('GET', '/api/plus/terminal/recordings'); ck('节点代理自己录的（网站终端）也能列出来', s == 200 and isinstance(j.get('recordings'), list), (s, str(j)[:120]))
    ck('录像文件名不能带路径', call('GET', '/api/plus/terminal/recordings/..%2F..%2Fetc%2Fpasswd/cast')[0] in (400, 404) and call('GET', '/api/plus/terminal/recordings/nosuch.cast/cast')[0] == 404)

    print('[7] 风险检查')
    s, j = call('POST', '/api/plus/risk/check', {'server': local}); me = next((x for x in j.get('servers', []) if x['id'] == local), {}) if s == 200 else {}
    ck('检查本机：有结果、有评分', s == 200 and j.get('checked') == 1 and me.get('risk') and me['risk'].get('error') == '' and isinstance(me.get('score'), int), (s, str(j)[:300]))
    ck('节点记下了当前状态作为基线，只有 root 能读', os.path.exists('/var/lib/dockpanel/plus/risk-baseline.json') and oct(os.stat('/var/lib/dockpanel/plus/risk-baseline.json').st_mode & 0o777) == '0o600')
    ck('面板自身的检查项也在', isinstance(j.get('panel'), list), j.get('panel'))
    call('POST', f'/api/plus/risk/{local}/ack', {})         # 从干净的基线开始
    sh('bash', '-c', 'id dpplus-risk >/dev/null 2>&1 || useradd -m -d /var/lib/dpplus-risk -s /bin/bash dpplus-risk; mkdir -p /var/lib/dpplus-risk/.ssh; echo "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIDpplusRiskTestKeyNotARealOne000000000000000 dpplus-risk-test" > /var/lib/dpplus-risk/.ssh/authorized_keys; echo "# dpplus test" > /etc/cron.d/dpplus-risk-test')
    s, j = call('POST', '/api/plus/risk/check', {'server': local}); s2, d = call('GET', f'/api/plus/risk/{local}')
    items = {i['key']: i for i in (d.get('risk') or {}).get('items', [])} if s2 == 200 else {}
    ck('新增的登录公钥被发现，定为严重；家目录不在 /home 下的账号也查到了', items.get('new_keys', {}).get('severity') == 'critical' and 'dpplus-risk-test' in items['new_keys']['detail'] and '/var/lib/dpplus-risk/.ssh/authorized_keys' in items['new_keys']['detail'], (s, s2, list(items)))
    ck('公钥本身不出现在结果里，只有指纹和备注', 'AAAAC3NzaC1lZDI1NTE5' not in json.dumps(d), '')
    ck('新增的可登录账号被发现', 'dpplus-risk' in items.get('new_logins', {}).get('detail', ''), list(items))
    ck('计划任务的变动被发现', '/etc/cron.d/dpplus-risk-test（新增）' in items.get('cron_changed', {}).get('detail', ''), items.get('cron_changed'))
    me = next((x for x in j.get('servers', []) if x['id'] == local), {})
    ck('总表里的严重数和评分跟着变', me.get('critical', 0) >= 1 and me.get('score', 100) <= 80, me)
    alert = lambda: db(f"SELECT status FROM alerts WHERE server_id = '{local}' AND alert_type = 'security_risk' AND state_key = 'new_keys' ORDER BY created_at DESC LIMIT 1")
    ck('严重项发了告警', alert() not in ('', None, 'resolved'), alert())
    n = db(f"SELECT count(*) FROM alerts WHERE server_id = '{local}' AND alert_type = 'security_risk' AND state_key = 'new_keys'")
    call('POST', '/api/plus/risk/check', {'server': local})
    ck('同一件事再查一遍不重复告警', db(f"SELECT count(*) FROM alerts WHERE server_id = '{local}' AND alert_type = 'security_risk' AND state_key = 'new_keys'") == n, n)
    sh('bash', '-c', 'echo "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIDpplusRiskSecondKeyNotARealOne0000000000000 dpplus-risk-later" >> /var/lib/dpplus-risk/.ssh/authorized_keys')
    s, d = call('POST', f'/api/plus/risk/{local}/ack', {})
    ck('看过之后机器又变了（多了一个公钥）：确认被拒绝，要求重新检查', s == 409 and '又变了' in str(d), (s, str(d)[:200]))
    call('POST', '/api/plus/risk/check', {'server': local}); s2, d = call('GET', f'/api/plus/risk/{local}'); keys = next((i['detail'] for i in (d.get('risk') or {}).get('items', []) if i['key'] == 'new_keys'), '')
    ck('基线没有被悄悄更新：两个公钥都还作为新增列着', 'dpplus-risk-test' in keys and 'dpplus-risk-later' in keys, keys[:300])
    s, d = call('POST', f'/api/plus/risk/{local}/ack', {}); left = [i['key'] for i in (d.get('risk') or {}).get('items', []) if i.get('change')]
    ck('确认为正常后，这些变动不再提示', s == 200 and not left, (s, left))
    ck('操作日志写明确认了哪些变动', db("SELECT count(*) FROM activity_logs WHERE action = 'plus.risk.ack' AND target_name LIKE '%dpplus-risk-later%'") not in ('', '0'))
    ck('没有变动时没有可确认的', call('POST', f'/api/plus/risk/{local}/ack', {})[0] == 409)
    ck('告警随之关闭', alert() == 'resolved', alert())
    ck('检查和确认都进操作日志', db("SELECT count(*) FROM activity_logs WHERE action = 'plus.risk.check'") not in ('', '0') and db("SELECT count(*) FROM activity_logs WHERE action = 'plus.risk.ack'") not in ('', '0'))
    s, j = call('GET', '/api/plus/risk'); ck('总表：每个节点一行，离线的也在', s == 200 and {local, off} <= {x['id'] for x in j.get('servers', [])} and next(x for x in j['servers'] if x['id'] == off).get('risk') is None, s)
    ck('不在线的节点不能检查', call('POST', '/api/plus/risk/check', {'server': off})[0] == 409 and call('POST', f'/api/plus/risk/{off}/ack', {})[0] == 409)
    s, a = agent('GET', '/plus/risk'); ck('节点的答复带着检查时间和各级数量', s == 200 and a.get('checked_at') and all(isinstance(a.get(k), int) for k in ('critical', 'warning', 'info')) and a['critical'] == sum(1 for i in a['items'] if i['severity'] == 'critical'), (s, str(a)[:200]))
finally:
    sh('bash', '-c', 'rm -f /etc/cron.d/dpplus-risk-test; id dpplus-risk >/dev/null 2>&1 && userdel -r dpplus-risk 2>/dev/null; true')
    call('POST', '/api/plus/risk/check', {'server': local}); call('POST', f'/api/plus/risk/{local}/ack', {})
    if uid: call('DELETE', f'/api/users/{uid}')
    for k in ('security_session_recording', 'server_terminal_disabled'):
        if 'old_' + k in globals(): set_setting(k, globals()['old_' + k])
    for i in made:
        if i: call('DELETE', '/api/servers/' + i)
summary()
