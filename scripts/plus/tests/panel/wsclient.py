"""一个最小的 WebSocket 客户端（只用标准库），带着测试管理员登录后的 cookie 连面板。给终端中转的测试用。"""
import base64, http.cookiejar, json, os, re, socket, struct, time, urllib.request
import lib

host, port = re.match(r'https?://([^:/]+):?(\d*)', lib.BASE).groups(); port = int(port or 80)
_cookie = None


def cookie():
    """测试管理员的登录 cookie（登录一次，之后复用）。"""
    global _cookie
    if _cookie is None:
        jar = http.cookiejar.CookieJar(); op = urllib.request.build_opener(urllib.request.ProxyHandler({}), urllib.request.HTTPCookieProcessor(jar))
        e = dict(l.strip().split('=', 1) for l in open(lib.ADMIN) if '=' in l)
        op.open(urllib.request.Request(lib.BASE + '/api/auth/login', method='POST', data=json.dumps({'email': e['DP_EMAIL'], 'password': e['DP_PASSWORD']}).encode(), headers={'Content-Type': 'application/json', 'X-Requested-With': 'XMLHttpRequest'}), timeout=30)
        _cookie = next(c.value for c in jar if c.name == 'token')
    return _cookie


class WS:
    def __init__(self, path, origin=None, login=True):
        self.s = socket.create_connection((host, port), timeout=30); self.buf = b''; self.text = ''; self.code = None
        key = base64.b64encode(os.urandom(16)).decode()
        head = f'GET {path} HTTP/1.1\r\nHost: {host}:{port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: {key}\r\nSec-WebSocket-Version: 13\r\n'
        if login: head += f'Cookie: token={cookie()}\r\n'
        if origin: head += f'Origin: {origin}\r\n'
        self.s.sendall((head + '\r\n').encode())
        while b'\r\n\r\n' not in self.buf:
            d = self.s.recv(4096)
            if not d: break
            self.buf += d
        h, _, self.buf = self.buf.partition(b'\r\n\r\n'); self.status = int(h.split()[1]) if h else 0

    def send(self, obj, op=1):
        p = (json.dumps(obj) if not isinstance(obj, (str, bytes)) else obj); p = p.encode() if isinstance(p, str) else p
        mask = os.urandom(4); n = len(p)
        head = bytes([0x80 | op]) + (bytes([0x80 | n]) if n < 126 else bytes([0x80 | 126]) + struct.pack('>H', n) if n < 65536 else bytes([0x80 | 127]) + struct.pack('>Q', n))
        self.s.sendall(head + mask + bytes(b ^ mask[i % 4] for i, b in enumerate(p)))

    def key(self, text): self.send({'type': 'input', 'data': text})

    def _frame(self):
        def need(n):
            while len(self.buf) < n:
                d = self.s.recv(65536)
                if not d: raise EOFError
                self.buf += d
        need(2); op = self.buf[0] & 0x0f; n = self.buf[1] & 0x7f; at = 2
        if n == 126: need(4); n = struct.unpack('>H', self.buf[2:4])[0]; at = 4
        elif n == 127: need(10); n = struct.unpack('>Q', self.buf[2:10])[0]; at = 10
        need(at + n); p = self.buf[at:at + n]; self.buf = self.buf[at + n:]
        return op, p

    def read(self, until=None, secs=15):
        """读到出现 until，或者对方关闭，或者超时。"""
        end = time.time() + secs
        while time.time() < end and self.code is None and not (until and until in self.text):
            self.s.settimeout(max(0.1, end - time.time()))
            try: op, p = self._frame()
            except (socket.timeout, TimeoutError): break
            except (EOFError, OSError): self.code = self.code or 1006; break
            if op in (1, 2): self.text += p.decode('utf-8', 'replace')
            elif op == 9: self.send(p, op=10)
            elif op == 8: self.code = struct.unpack('>H', p[:2])[0] if len(p) >= 2 else 1005
        return self.text

    def close(self):
        try: self.send(struct.pack('>H', 1000), op=8); self.read(secs=3)
        except OSError: pass
        self.s.close()
