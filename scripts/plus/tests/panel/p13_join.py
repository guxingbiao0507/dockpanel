"""用 IP 访问、证书自签名的面板怎么加节点：命令里有能用的地址，和 curl、节点程序都认的证书指纹。"""
import base64, hashlib, os, re, subprocess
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
finally:
    if made: os.remove(CRT)
    db(f"DELETE FROM servers WHERE name = '{NAME}'")
summary()
