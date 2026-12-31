"""用 IP 访问、证书自签名的面板怎么加节点：命令里有能用的地址，和 curl、节点程序都认的证书指纹；已有的节点能重新获取命令。"""
import base64, hashlib, http.server, json, os, re, ssl, subprocess, tempfile, threading
from lib import call, ck, db, login, summary
CRT = '/etc/dockpanel/ssl/panel.crt'; NAME = 'dpplus-p13'
login()
if any(l.startswith('BASE_URL=') and l.strip() != 'BASE_URL=' for l in open('/etc/dockpanel/api.env')):
    print('  这个面板设了域名（BASE_URL），跳过'); ck('有域名的面板不在这里测', True); summary()
made = not os.path.exists(CRT)
if made:
    os.makedirs('/etc/dockpanel/ssl', exist_ok=True)
    subprocess.run(['openssl', 'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', '/CN=t', '-keyout', '/dev/null', '-out', CRT], check=True, capture_output=True)
pem = subprocess.run(['openssl', 'x509', '-in', CRT, '-noout', '-pubkey'], check=True, capture_output=True, text=True).stdout
der = base64.b64decode(''.join(l for l in pem.splitlines() if '-----' not in l))
want = 'sha256//' + base64.b64encode(hashlib.sha256(der).digest()).decode()


def add(origin):
    s, j = call('POST', '/api/servers', {'name': NAME, 'ip_address': '192.0.2.9'}, headers={'Origin': origin} if origin else None)
    if j.get('id'): call('DELETE', '/api/servers/' + j['id'])
    return s, j.get('install_script', '')


try:
    s, c = add('https://192.0.2.1:8443')
    ck('命令里是正在用的地址', s == 201 and 'https://192.0.2.1:8443/install-agent.sh' in c and '--panel-url https://192.0.2.1:8443 ' in c and 'PANEL-ADDRESS' not in c, (s, c[:200]))
    ck('下载脚本和节点程序都用面板证书的指纹', c.count(want) == 2 and f"--pinnedpubkey '{want}'" in c and f"--panel-pin '{want}'" in c)
    ck('整条命令的语法没有问题', subprocess.run(['bash', '-n'], input=c, text=True).returncode == 0)
    s, c = add('https://panel.example.com'); ck('用域名访问：照常检查证书', 'https://panel.example.com/install-agent.sh' in c and 'pin' not in c, c[:200])
    for o in ('https://127.0.0.1:18443', 'http://192.0.2.1', "https://a.example';id;'", ''):
        s, c = add(o); ck(f'节点用不了的地址不写进命令 {o or "（没有）"}', s == 201 and 'https://PANEL-ADDRESS/' in c and want in c and 'id;' not in c, (s, c[:200]))

    # 已有的节点重新接入：不删除节点，命令和添加时的一样
    O = {'Origin': 'https://192.0.2.1:8443'}; again = lambda i: call('POST', f'/api/plus/servers/{i}/rejoin', {}, headers=O)
    s, j = call('POST', '/api/servers', {'name': NAME, 'ip_address': '192.0.2.9'}, headers=O); sid = j.get('id', ''); first = j.get('install_script', '')
    row = lambda: db(f"SELECT status, COALESCE(cert_fingerprint, '-'), agent_token_hash FROM servers WHERE id = '{sid}'").strip()
    set_ = lambda st: db(f"UPDATE servers SET status = '{st}', cert_fingerprint = 'aa' WHERE id = '{sid}'")
    before = row(); s, j = again(sid)
    ck('重新获取的命令和添加时给的一样', s == 200 and first and j.get('install_script') == first, (s, j.get('error')))
    ck('只是获取命令，节点的记录和令牌都不变', before and row() == before, row())
    set_('online'); again(sid); ck('在线的节点保留证书指纹，面板照常能连', '|aa|' in row(), row().split('|')[:2])
    set_('offline'); again(sid); ck('离线的节点清掉旧指纹，重装过的服务器也能接回来', '|-|' in row(), row().split('|')[:2])
    s, j = call('POST', f'/api/plus/servers/{sid}/rejoin', {}); ck('地址用不了时提示要换', s == 200 and j.get('placeholder') is True and 'PANEL-ADDRESS' in j.get('install_script', ''), s)
    local = db('SELECT id FROM servers WHERE is_local LIMIT 1').strip()
    ck('本机不给接入命令', again(local)[0] == 400); ck('没有的节点返回 404', again('00000000-0000-0000-0000-000000000001')[0] == 404)
    ck('操作日志里有记录', db(f"SELECT count(*) FROM activity_logs WHERE action = 'plus.server.rejoin' AND target_name = '{NAME}'").strip() not in ('', '0'))

    # 指纹清掉、节点重新登记以后，面板要能连上它：对着本机一个自签名的仿真节点
    with tempfile.TemporaryDirectory() as d:
        subprocess.run(['openssl', 'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', '/CN=n', '-keyout', d + '/k', '-out', d + '/c'], check=True, capture_output=True)
        class H(http.server.BaseHTTPRequestHandler):
            def do_GET(self): b = json.dumps({'status': 'ok', 'version': '9.9'}).encode(); self.send_response(200); self.send_header('Content-Type', 'application/json'); self.send_header('Content-Length', str(len(b))); self.end_headers(); self.wfile.write(b)
            def log_message(self, *a): pass
        web = http.server.ThreadingHTTPServer(('127.0.0.1', 0), H); c = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER); c.load_cert_chain(d + '/c', d + '/k'); web.socket = c.wrap_socket(web.socket, server_side=True)
        threading.Thread(target=web.serve_forever, daemon=True).start()
        fp = hashlib.sha256(ssl.PEM_cert_to_DER_cert(open(d + '/c').read())).hexdigest()
    call('PUT', '/api/servers/' + sid, {'agent_url': f'https://127.0.0.1:{web.server_port}'}); set_('online'); call('POST', f'/api/servers/{sid}/rotate-cert-pin', {})
    ck('还没有登记指纹：面板不连这个节点', call('POST', f'/api/servers/{sid}/test', {})[0] != 200)
    token = re.search(r'--token (\S+)', first).group(1)
    s, j = call('POST', '/api/agent/checkin', {'server_id': sid, 'cert_fingerprint': fp}, headers={'Authorization': 'Bearer ' + token})
    s2, j2 = call('POST', f'/api/servers/{sid}/test', {}); ck('节点报到登记指纹后，面板马上能连上', s == 200 and s2 == 200, (s, s2, j2)); web.shutdown()
finally:
    if made: os.remove(CRT)
    db(f"DELETE FROM servers WHERE name = '{NAME}'")
summary()
