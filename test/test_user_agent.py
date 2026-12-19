"""Cloudflare (Browser Integrity Check, lỗi 1010) chặn User-Agent mặc định của Python:
mọi yêu cầu HTTP và WebSocket của máy chạy agent / bridge phải gửi User-Agent riêng."""
import asyncio, json, os, sys, threading
from http.server import BaseHTTPRequestHandler, HTTPServer
sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "examples"))
import websockets
import bridge_agent as bridge
import agent_host as host

seen = []
class H(BaseHTTPRequestHandler):
    def do_POST(self):
        seen.append(("http", self.path, self.headers.get("User-Agent")))
        self.send_response(200); self.send_header("content-type", "application/json"); self.end_headers()
        self.wfile.write(json.dumps({"token": "t", "name": "x", "agentName": "x", "hostName": "h", "owner": "duc"}).encode())
    def log_message(self, *a): pass
srv = HTTPServer(("127.0.0.1", 0), H); threading.Thread(target=srv.serve_forever, daemon=True).start()
base = f"http://127.0.0.1:{srv.server_port}"

fail = 0
def check(ok, name):
    global fail
    print(("✓ " if ok else "✗ ") + name); fail += not ok

bridge.login(base, "u", "p")
check(seen and seen[-1][2] == bridge.USER_AGENT, "bridge đăng nhập (HTTP) gửi User-Agent riêng")
h = host.Host.__new__(host.Host); h.state = {}; h.state_file = os.devnull; h.save = lambda: None
try:
    h.pair(base, "123456", "may-thu")
except SystemExit:
    pass
check(seen[-1][1] == "/api/host/pair" and seen[-1][2] == bridge.USER_AGENT, "ghép máy (HTTP) gửi User-Agent riêng")

async def ws_case():
    got = []
    async def handler(ws):
        got.append(ws.request.headers.get("User-Agent")); await ws.close()
    async with websockets.serve(handler, "127.0.0.1", 0) as s:
        port = s.sockets[0].getsockname()[1]
        async with bridge.ws_connect(f"ws://127.0.0.1:{port}/ws") as ws:
            try: await ws.recv()
            except Exception: pass
    return got
got = asyncio.run(ws_case())
check(got == [bridge.USER_AGENT], "WebSocket gửi User-Agent riêng")
check(bridge.USER_AGENT.startswith("agent-roundtable") and "Python" not in bridge.USER_AGENT, "User-Agent không phải mặc định của Python")
sys.exit(1 if fail else 0)
