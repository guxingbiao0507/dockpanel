#!/bin/bash
# 添加节点的脚本怎么确认面板：对着本机一个自签名的仿真面板跑，到识别处理器那一步就停，不改动本机。
# 需要 openssl、curl、python3，不需要 root。
set -uo pipefail
S=$(cd "$(dirname "$0")/../.." && pwd)/install-agent.sh; T=$(mktemp -d); F=0; P=0
trap 'kill $(cat "$T"/*.pid 2>/dev/null) 2>/dev/null; rm -rf "$T"' EXIT
ck() { if [ "$2" = 0 ]; then P=$((P+1)); echo "  PASS  $1"; else F=$((F+1)); echo "  FAIL  $1"; printf '%s\n' "${O:-}" | tail -5; fi; }
for n in a b; do openssl req -x509 -newkey rsa:2048 -nodes -days 2 -subj "/CN=127.0.0.1" -addext "subjectAltName=IP:127.0.0.1" -keyout "$T/$n.key" -out "$T/$n.crt" 2>/dev/null; done
pin() { echo "sha256//$(openssl x509 -in "$T/$1.crt" -noout -pubkey | openssl pkey -pubin -outform der | openssl dgst -sha256 -binary | base64)"; }
cat > "$T/web.py" <<'PY'
import http.server, ssl, sys
class H(http.server.BaseHTTPRequestHandler):
    def do_GET(self): self.send_response(200); self.end_headers(); self.wfile.write(b'{}')
    def log_message(self, *a): pass
s = http.server.HTTPServer(('127.0.0.1', 0), H); c = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER); c.load_cert_chain(sys.argv[1] + '.crt', sys.argv[1] + '.key')
s.socket = c.wrap_socket(s.socket, server_side=True); open(sys.argv[1] + '.port', 'w').write(str(s.server_port)); s.serve_forever()
PY
python3 "$T/web.py" "$T/a" & echo $! > "$T/a.pid"
for i in $(seq 50); do [ -s "$T/a.port" ] && break; sleep 0.1; done; U=https://127.0.0.1:$(cat "$T/a.port")
# 假的 uname：确认面板之后的下一步就是识别处理器，在那里停下
mkdir "$T/bin"; printf '#!/bin/sh\necho testcpu\n' > "$T/bin/uname"; chmod +x "$T/bin/uname"
go() { O=$(PATH="$T/bin:$PATH" bash "$S" --panel-url "${2:-$U}" ${1:+--panel-pin "$1"} --token t --server-id i 2>&1); RC=$?; }
passed() { [ $RC != 0 ] && [[ "$O" == *testcpu* ]]; }
stopped() { [ $RC != 0 ] && [[ "$O" != *testcpu* ]] && [[ "$O" == *"$1"* ]]; }

go "$(pin a)"; passed; ck "指纹对得上：继续安装" $?
go "$(pin b)"; stopped "不是添加命令里写的那一张"; ck "换了一张证书：停下并说明" $?
go ""; stopped "证书不受信任"; ck "没有指纹时照常检查证书，自签名的不认" $?
go "sha256//short"; stopped "重新复制完整的命令"; ck "指纹不完整：停下" $?
go "$(pin a)" https://127.0.0.1:1; stopped "防火墙"; ck "连不上：提示检查地址和防火墙" $?
C="$(curl -kfsS --pinnedpubkey "$(pin b)" "$U/" 2>&1)"; [ $? = 90 ]; ck "curl 带 -k 时仍然核对指纹" $?
echo "== $P passed, $F failed"; [ $F = 0 ]
