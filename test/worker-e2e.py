# Test đầu cuối bản Cloudflare: chạy `wrangler dev` (workerd thật, Durable Object SQLite) rồi kiểm từ ngoài vào:
# hai người đăng nhập, lời nhờ, agent qua bridge, MCP của Dot, máy chạy agent ghi file project,
# nhập state.json, dữ liệu còn sau khi khởi động lại (kể cả project > 1 MB).
# Chạy: python3 test/worker-e2e.py   (cần: npm i, playwright + Chrome)
import asyncio, hashlib, json, os, secrets, shutil, signal, subprocess, sys, tempfile, time, urllib.request
from playwright.async_api import async_playwright

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
PORT = 8795
BASE = f"http://127.0.0.1:{PORT}"
TMP = tempfile.mkdtemp(prefix="rt-worker-")
PERSIST = os.path.join(TMP, "persist")
SECRET = secrets.token_hex(16)
CHROME = os.environ.get("CHROME", "/usr/bin/google-chrome")
results, errors, procs = [], [], []

def check(ok, name):
    results.append((bool(ok), name)); print(("✓ " if ok else "✗ ") + name, flush=True)

def start_dev():
    log = open(os.path.join(TMP, "dev.log"), "a")
    p = subprocess.Popen(["npx", "wrangler", "dev", "--port", str(PORT), "--ip", "127.0.0.1", "--persist-to", PERSIST,
                          "--var", f"IMPORT_SECRET:{SECRET}", "--var", "MCP_WAIT_MS:1500", "--var", "PROJECT_FILES_DIR:/may/workspaces"],
                         cwd=ROOT, stdout=log, stderr=subprocess.STDOUT, start_new_session=True, env={**os.environ, "WRANGLER_SEND_METRICS": "false"})
    for _ in range(120):
        try:
            urllib.request.urlopen(BASE + "/api/me", timeout=1)
        except urllib.error.HTTPError:
            return p
        except Exception:
            time.sleep(0.5)
    raise SystemExit("wrangler dev không chạy, xem " + os.path.join(TMP, "dev.log"))

def stop(p):
    try: os.killpg(p.pid, signal.SIGTERM)
    except ProcessLookupError: pass
    p.wait(timeout=20)

def http(method, path, body=None, headers=None, cookie=None):
    data = None if body is None else (body if isinstance(body, bytes) else json.dumps(body).encode())
    h = {"content-type": "application/json", **(headers or {})}
    if cookie: h["cookie"] = cookie
    req = urllib.request.Request(BASE + path, data=data, method=method, headers=h)
    try:
        with urllib.request.urlopen(req, timeout=60) as r: return r.status, r.read().decode(), r.headers
    except urllib.error.HTTPError as e: return e.code, e.read().decode(), e.headers

def login(user, pw="88888888"):
    s, _, h = http("POST", "/api/login", {"username": user, "password": pw})
    return h.get("set-cookie", "").split(";")[0] if s == 200 else None

def mcp(token, method, params=None, i=1):
    s, t, _ = http("POST", f"/mcp/{token}", {"jsonrpc": "2.0", "id": i, "method": method, "params": params or {}})
    return s, (json.loads(t) if t else None)

def has(loc, word, neg=False):
    async def f():
        t = await loc.inner_text(); return (word not in t) if neg else (word in t)
    return f
def cnt(loc, n=None):
    async def f():
        c = await loc.count(); return c == n if n is not None else c > 0
    return f
async def until(fn, ms=10000):
    t = time.time()
    while time.time() - t < ms / 1000:
        try:
            if await fn(): return True
        except Exception: pass
        await asyncio.sleep(0.2)
    return False

async def page_login(ctx, user, tag):
    p = await ctx.new_page()
    p.on("pageerror", lambda e: errors.append(f"{tag}: {e}"))
    await p.goto(BASE)
    await p.fill("input[name=username]", user); await p.fill("input[name=password]", "88888888")
    await p.press("input[name=password]", "Enter")
    await p.wait_for_selector("#sayInput", timeout=15000); await asyncio.sleep(0.8)
    return p

WS = """async ([msgs, want]) => {
  const ws = new WebSocket((location.protocol==='https:'?'wss://':'ws://')+location.host+'/ws');
  const st = await new Promise(r => ws.onmessage = (e) => { const m = JSON.parse(e.data); if (m.type==='state') r(m.state); });
  const id = (n) => st.agents.find(a => a.name===n).id;
  const room = st.rooms[0].id; let got = null;
  ws.onmessage = (e) => { const m = JSON.parse(e.data); if (want && m.type === want) got = m; };
  for (const m of msgs) ws.send(m.replaceAll('$ROOM', room).replace(/\\$ID\\(([^)]+)\\)/g, (_, n) => id(n)));
  for (let i = 0; i < 30 && want && !got; i++) await new Promise(r => setTimeout(r, 100));
  await new Promise(r => setTimeout(r, 300)); ws.close(); return { room, got }; }"""

def spawn(args, name, env=None):
    p = subprocess.Popen(args, cwd=ROOT, stdout=open(os.path.join(TMP, name + ".log"), "w"), stderr=subprocess.STDOUT,
                         env={**os.environ, "PYTHONUNBUFFERED": "1", **(env or {})})
    procs.append(p); return p

async def phase_live():
    async with async_playwright() as pw:
        b = await pw.chromium.launch(executable_path=CHROME, args=["--no-sandbox"])
        cq = await b.new_context(viewport={"width": 1280, "height": 800})
        cd = await b.new_context(viewport={"width": 360, "height": 640}, is_mobile=True, has_touch=True)
        q = await page_login(cq, "nsquyen3003", "Quyền"); d = await page_login(cd, "nhduc1411", "Đức")
        check(await until(has(q.locator("#humanList li:has-text('Duc')"), "đang mở web")), "Cloudflare: hai người đăng nhập, thấy nhau đang mở web")
        r = await q.evaluate(WS, [[
            '{"type":"setAgentPassword","agentId":"$ID(Claude-PRO2)","password":"mk-test-claude2"}',
            '{"type":"invite","roomId":"$ROOM","agentId":"$ID(Claude-PRO2)"}',
            '{"type":"invite","roomId":"$ROOM","agentId":"$ID(Dot2)"}',
            '{"type":"mcpLink","agentId":"$ID(Dot2)"}'], "mcpLink"])
        room, token = r["room"], r["got"]["token"]
        spawn([sys.executable, "examples/bridge_agent.py", "--server", BASE, "--user", "claude-pro2", "--cmd", f"{sys.executable} test/fake_leader.py",
               "--workspace", os.path.join(TMP, "ws")], "bridge", {"AGENT_PASSWORD": "mk-test-claude2"})
        check(await until(cnt(q.locator("#roomAgentList li:has-text('Claude-PRO2') .dot.on")), 20000), "Cloudflare: agent qua bridge đăng nhập và kết nối")
        # máy chạy agent (agent_host.py) ghép bằng mã, nhận file project
        pr = await d.evaluate(WS, [['{"type":"pairCode"}'], "pairCode"])
        host_dir = os.path.join(TMP, "host")
        eng = os.path.join(TMP, "engines.json")
        open(eng, "w").write(json.dumps({"claude": {"exe": sys.executable, "login": [sys.executable, "-c", "print(1)"], "status": [sys.executable, "-c", "print(1)"], "bridge": ["--cmd", "x"]}}))
        spawn([sys.executable, "examples/agent_host.py", "--server", BASE, "--pair", pr["got"]["code"], "--dir", host_dir, "--engines-file", eng, "--name", "May-thu"], "host", {"AGENT_HOST_NO_OPEN": "1"})
        check(await until(cnt(d.locator("#hostList li:has-text('May-thu')")), 20000), "Cloudflare: máy chạy agent ghép bằng mã và kết nối")
        # lời nhờ
        await d.locator("#sayInput").fill("@Claude-PRO2 nói giúp một câu"); await d.locator("#sayForm > button").last.tap()
        check(await until(cnt(d.locator(".msg.agent:has-text('(fake-leader)')")), 20000), "Cloudflare: Đức tag agent của Quyền để hỏi, Claude-PRO2 trả lời qua bridge")
        check(not await q.locator("#requestBar .request.to-me").count(), "Cloudflare: hỏi/bàn không tạo lời nhờ")
        # MCP của Dot
        s, res = mcp(token, "tools/list")
        names = [t["name"] for t in (res or {}).get("result", {}).get("tools", [])]
        check(s == 200 and "wait_for_work" in names and len(names) == 9, "Cloudflare: MCP của Dot có đủ 9 công cụ")
        t0 = time.time(); s, res = mcp(token, "tools/call", {"name": "wait_for_work", "arguments": {}})
        check(s == 200 and time.time() - t0 >= 1.2, f"Cloudflare: wait_for_work chờ rồi trả lời ({time.time()-t0:.1f}s)")
        s, _ = mcp("sai" + token[3:], "tools/list")
        check(s == 404, "Cloudflare: link MCP sai bị từ chối")
        # phân việc cho Dot → máy chạy agent ghi nhiem-vu/<id>.md
        await q.locator("#sayInput").fill("Ý tưởng: app ghi chú"); await q.locator("#sayInput").press("Enter")
        # Chat thường không gọi agent: bật phản biện bằng lệnh (giống nút Phản biện) để các agent tranh luận 3 đợt.
        await q.locator("#sayInput").fill("/phanbien 3"); await q.locator("#sayInput").press("Enter")
        check(await until(has(q.locator("#phaseText"), "3/3"), 30000), "Cloudflare: đủ 3 đợt phản biện")
        await q.locator("#sayInput").fill("/assign Claude-PRO2"); await q.locator("#sayInput").press("Enter")
        tid = None
        for _ in range(10):  # trưởng nhóm (giả) cần vài giây để phân việc; wait_for_work trong test chỉ chờ 1,5 giây
            s, res = mcp(token, "tools/call", {"name": "wait_for_work", "arguments": {}})
            text = json.dumps(res, ensure_ascii=False)
            tid = text.split("task_id: ")[1][:8] if "task_id: " in text else None
            if tid: break
        check(tid, "Cloudflare: Dot nhận nhiệm vụ qua wait_for_work")
        found = []
        for _ in range(50):
            found = [os.path.join(dp, f) for dp, _, fs in os.walk(os.path.join(host_dir, "workspaces")) for f in fs if tid and f == f"{tid}.md"]
            if found: break
            await asyncio.sleep(0.2)
        check(found and "Viết khẩu hiệu" in open(found[0], encoding="utf-8").read(), "Cloudflare: máy chạy agent ghi đề bài nhiem-vu/<id>.md vào thư mục project")
        s, res = mcp(token, "tools/call", {"name": "submit_task", "arguments": {"task_id": tid, "result": "Ghi chú nhanh, nhớ lâu."}})
        check(s == 200 and not res["result"].get("isError"), "Cloudflare: Dot nộp kết quả")
        await q.locator(".tab:has-text('Luồng làm việc')").click()
        await q.locator("button:has-text('xem dạng tin nhắn')").click()
        check(await until(cnt(q.locator(".msg:has-text('Ghi chú nhanh')")), 15000), "Cloudflare: kết quả của Dot hiện trong luồng làm việc")
        await b.close()

def big_state():
    salt = secrets.token_hex(16)
    pw = {"salt": salt, "hash": hashlib.scrypt(b"88888888", salt=salt.encode(), n=16384, r=8, p=1, dklen=64).hex()}
    users = {u: {"username": u, "displayName": n, "pass": pw, "role": "commander", "createdAt": 1} for u, n in (("nhduc1411", "Duc"), ("nsquyen3003", "Quyen"))}
    msgs = [{"id": f"m{i}", "kind": "human", "authorId": "nhduc1411", "authorName": "Duc", "text": "Tiếng Việt có dấu đầy đủ " * 120, "ts": i} for i in range(600)]
    return {"users": users, "agents": {}, "sessions": {}, "hosts": {}, "rooms": {"bigroom01": {"id": "bigroom01", "name": "Project lớn", "agentIds": [], "messages": msgs, "tasks": [], "phase": "discussion", "settings": {}, "createdAt": 1}}}

def phase_import():
    data = big_state()
    size = len(json.dumps(data, ensure_ascii=False).encode())
    s, _, _ = http("POST", "/api/admin/import", data)
    check(s == 403, "Cloudflare: nhập dữ liệu không có mã bị từ chối")
    s, _, _ = http("POST", "/api/admin/import", data, {"x-import-secret": "sai"})
    check(s == 403, "Cloudflare: nhập dữ liệu sai mã bị từ chối")
    s, t, _ = http("POST", "/api/admin/import", data, {"x-import-secret": SECRET})
    check(s == 200 and json.loads(t)["rooms"] == 1, f"Cloudflare: nhập state.json ({size/1e6:.1f} MB) thành công")
    time.sleep(1.5)

async def read_big_room():
    c = None
    for _ in range(20):
        c = login("nhduc1411")
        if c: break
        time.sleep(0.5)
    if not c: return None
    async with async_playwright() as pw:
        b = await pw.chromium.launch(executable_path=CHROME, args=["--no-sandbox"])
        ctx = await b.new_context(); await ctx.add_cookies([{"name": c.split("=")[0], "value": c.split("=")[1], "url": BASE}])
        p = await ctx.new_page(); await p.goto(BASE)
        n = await p.evaluate("""async () => { const ws = new WebSocket('ws://'+location.host+'/ws');
          await new Promise(r => ws.onopen = r); ws.send(JSON.stringify({type:'open', roomId:'bigroom01'}));
          return await new Promise(r => ws.onmessage = (e) => { const m = JSON.parse(e.data); if (m.type==='history') r(m.messages.length); }); }""")
        await b.close()
        return n

async def main():
    dev = start_dev()
    try:
        await phase_live()
        phase_import()
        check(login("nhduc1411") and not login("nhduc1411", "sai"), "Cloudflare: sau khi nhập, đăng nhập bằng tài khoản trong dữ liệu nhập")
        n1 = await read_big_room()
        check(n1 and n1 > 0, f"Cloudflare: đọc được project lớn sau khi nhập ({n1} tin gần nhất)")
    finally:
        stop(dev)
    for p in procs: p.terminate()
    dev = start_dev()
    try:
        n2 = await read_big_room()
        check(n2 == n1, f"Cloudflare: khởi động lại, dữ liệu còn nguyên (project lớn {n2} tin)")
    finally:
        stop(dev)

try:
    asyncio.run(main())
finally:
    for p in procs:
        try: p.terminate()
        except Exception: pass
bad = [n for ok, n in results if not ok]
print(f"\n{len(results)-len(bad)}/{len(results)} đạt" + (f" · lỗi trang: {errors}" if errors else ""))
print("log:", TMP)
sys.exit(1 if bad else 0)
