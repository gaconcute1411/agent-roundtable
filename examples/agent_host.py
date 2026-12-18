"""Máy chạy agent cho Agent Roundtable.

Chạy chương trình này trên máy của Đức và máy của Quyền (mỗi máy một lần ghép). Nhờ nó, trong app chỉ cần
bấm "gọi vào project" ở một agent chưa kết nối: app hiện màn hình đăng nhập, máy này chạy đúng lệnh đăng nhập
chính chủ của AI đó (claude auth login, codex login, agy...) trong một terminal riêng cho mỗi tài khoản, rồi
đưa link đăng nhập lên điện thoại / máy tính. Bạn đăng nhập bằng email/Gmail của tài khoản AI trên trang của
Anthropic / OpenAI / Google. App không bao giờ thấy mật khẩu email. Đăng nhập xong, máy tự chạy bridge cho agent.

Mỗi tài khoản AI có thư mục cấu hình riêng (<--dir>/accounts/<tên agent>/), nên hai tài khoản Claude hay
ba tài khoản Gemini trên cùng máy không đè lên nhau.

Cài:   pip install websockets pyte pywinpty        (Linux/macOS: ptyprocess thay cho pywinpty)
Ghép:  python agent_host.py --server https://<link app> --pair <MÃ GHÉP> --dir D:\\AgentHost
Lần sau chỉ cần:  python agent_host.py --dir D:\\AgentHost
"""
import argparse
import asyncio
import json
import os
import platform
import re
import shutil
import sys
import threading
import time
import urllib.error
import urllib.request
import webbrowser

import websockets

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import bridge_agent as bridge  # noqa: E402

try:
    import pyte  # vẽ lại màn hình terminal cho dễ đọc (không bắt buộc)
except ImportError:
    pyte = None

BRIDGE = os.path.join(os.path.dirname(os.path.abspath(__file__)), "bridge_agent.py")
URL_RE = re.compile(r"https://[^\s\"'<>()\[\]]+")


def home_env(home: str) -> dict:
    # CLI của Google (Gemini, Antigravity) lưu đăng nhập trong thư mục người dùng: đổi thư mục đó cho từng tài khoản.
    return {"HOME": home, "USERPROFILE": home, "GEMINI_CLI_HOME": home}


def codex_prepare(home: str) -> None:
    # Lưu đăng nhập ra file trong CODEX_HOME (không dùng kho mật khẩu chung của hệ điều hành),
    # để nhiều tài khoản trên cùng máy không đè nhau.
    cfg = os.path.join(home, "config.toml")
    if not os.path.exists(cfg):
        with open(cfg, "w", encoding="utf-8") as f:
            f.write('cli_auth_credentials_store = "file"\n')


# Lệnh đăng nhập và môi trường cho từng loại AI. Sửa bằng --engines-file nếu bản CLI của bạn khác.
ENGINES = {
    "claude": {"exe": "claude", "login": ["claude", "auth", "login"], "env": lambda h: {"CLAUDE_CONFIG_DIR": h}},
    "codex": {"exe": "codex", "login": ["codex", "login", "--device-auth"], "env": lambda h: {"CODEX_HOME": h}, "prepare": codex_prepare},
    "gemini": {"exe": "gemini", "login": ["gemini"], "env": home_env},
    "antigravity": {"exe": "agy", "login": ["agy"], "env": home_env, "pty": True},
}


def load_engines_file(path: str) -> None:
    """File JSON: {"claude": {"exe": "...", "login": [...], "bridge": [...], "pty": false, "env": {"TÊN": "{home}"}}}"""
    with open(path, encoding="utf-8") as f:
        custom = json.load(f)
    for name, cfg in custom.items():
        base = dict(ENGINES.get(name, {}))
        if "env" in cfg:
            tpl = cfg.pop("env")
            base["env"] = lambda h, tpl=tpl: {k: v.replace("{home}", h) for k, v in tpl.items()}
        base.update(cfg)
        ENGINES[name] = base


def available_engines() -> list[str]:
    return [n for n, e in ENGINES.items() if shutil.which(e["exe"]) or os.path.isfile(e["exe"])]


class Host:
    def __init__(self, args):
        self.args = args
        self.dir = os.path.abspath(args.dir)
        os.makedirs(os.path.join(self.dir, "logs"), exist_ok=True)
        self.state_file = os.path.join(self.dir, "host.json")
        self.state = json.load(open(self.state_file, encoding="utf-8")) if os.path.exists(self.state_file) else {}
        self.ws = None
        self.loop = None
        self.logins: dict[str, dict] = {}
        self.bridges: dict[str, dict] = {}

    def save(self):
        with open(self.state_file, "w", encoding="utf-8") as f:
            json.dump(self.state, f, ensure_ascii=False, indent=2)

    def account_home(self, username: str) -> str:
        home = os.path.join(self.dir, "accounts", re.sub(r"[^\w.-]", "-", username))
        os.makedirs(home, exist_ok=True)
        return home

    def env_for(self, engine: str, home: str) -> dict:
        env = dict(os.environ)
        env.update(ENGINES[engine].get("env", lambda h: {})(home))
        # Thư mục tạm cũng nằm trong --dir (không ghi ra ổ C).
        tmp = os.path.join(self.dir, "tmp")
        os.makedirs(tmp, exist_ok=True)
        env.update({"TEMP": tmp, "TMP": tmp, "TMPDIR": tmp, "PYTHONIOENCODING": "utf-8"})
        return env

    def send(self, obj: dict) -> None:
        if self.ws and self.loop:
            asyncio.run_coroutine_threadsafe(self.ws.send(json.dumps(obj)), self.loop)

    # ---------- ghép máy ----------
    def pair(self, server: str, code: str, name: str) -> None:
        req = urllib.request.Request(f"{server}/api/host/pair", data=json.dumps({"code": code, "name": name}).encode(),
                                     headers={"content-type": "application/json"})
        try:
            with urllib.request.urlopen(req, timeout=20) as r:
                data = json.loads(r.read())
        except urllib.error.HTTPError as e:
            sys.exit("Không ghép được: " + json.loads(e.read() or b"{}").get("error", str(e)))
        self.state.update({"server": server, "token": data["token"], "hostName": data["hostName"], "agents": {}})
        self.save()
        print(f'Đã ghép máy "{data["hostName"]}" với tài khoản {data["owner"]}.')

    # ---------- đăng nhập bằng email ----------
    def start_login(self, m: dict) -> None:
        sid, engine = m["sessionId"], m["engine"]
        self.cancel_login(sid)
        cfg = ENGINES.get(engine)
        if not cfg:
            return self.send({"type": "login.status", "sessionId": sid, "state": "failed", "message": f"Máy này không biết engine {engine}."})
        home = self.account_home(m["username"])
        if cfg.get("prepare"):
            cfg["prepare"](home)
        env = self.env_for(engine, home)
        try:
            proc = bridge.spawn_pty(list(cfg["login"]), home, env, cols=100, rows=32)
        except Exception as e:
            return self.send({"type": "login.status", "sessionId": sid, "state": "failed",
                              "message": f"Không mở được terminal: {e}. Cài: pip install {'pywinpty' if os.name == 'nt' else 'ptyprocess'}"})
        s = {"proc": proc, "engine": engine, "home": home, "username": m["username"], "agentId": m["agentId"], "raw": "",
             "screen": pyte.Screen(100, 32) if pyte else None, "dirty": True, "done": False, "lock": threading.Lock()}
        if s["screen"] is not None:
            s["stream"] = pyte.Stream(s["screen"])
        self.logins[sid] = s
        print(f'Đăng nhập {m.get("name")} ({engine}) cho email {m.get("email") or "(chưa ghi)"}...')
        self.send({"type": "login.status", "sessionId": sid, "state": "running", "message": "Mở link đăng nhập và đăng nhập bằng email của tài khoản AI."})
        threading.Thread(target=self.read_login, args=(sid, s), daemon=True).start()

    def flush_login(self, sid: str, s: dict) -> None:
        # Gửi phần màn hình còn tồn kể cả khi CLI đang đứng chờ nhập (không có dữ liệu mới).
        while not s["done"] and not s.get("ended"):
            time.sleep(0.3)
            self.push_screen(sid, s)

    def read_login(self, sid: str, s: dict) -> None:
        proc, last = s["proc"], 0.0
        threading.Thread(target=self.flush_login, args=(sid, s), daemon=True).start()
        while not s["done"]:
            try:
                data = proc.read(4096)
            except EOFError:
                break
            except Exception:
                break
            if data:
                with s["lock"]:
                    s["raw"] = (s["raw"] + data)[-20000:]
                    if s["screen"] is not None:
                        try:
                            s["stream"].feed(data)
                        except Exception:
                            pass
                    s["dirty"] = True
            elif not proc.isalive():
                break
            if time.time() - last > 0.3:
                self.push_screen(sid, s)
                last = time.time()
        s["ended"] = True
        self.push_screen(sid, s)
        if s["done"]:
            return
        code = bridge.pty_exit_code(proc)
        if code == 0 and s["engine"] in ("claude", "codex"):
            self.send({"type": "login.status", "sessionId": sid, "state": "verifying", "message": "Lệnh đăng nhập đã xong, đang chạy thử..."})
            asyncio.run_coroutine_threadsafe(self.verify(sid), self.loop)
        else:
            self.send({"type": "login.status", "sessionId": sid, "state": "exited",
                       "message": f"Lệnh đăng nhập đã thoát (mã {code}). Nếu đã đăng nhập xong, bấm Kiểm tra & kết nối."})

    def push_screen(self, sid: str, s: dict) -> None:
        with s["lock"]:
            if not s["dirty"]:
                return
            s["dirty"] = False
            clean = bridge.strip_ansi(s["raw"])
            if s["screen"] is not None:
                lines = [ln.rstrip() for ln in s["screen"].display]
                while lines and not lines[-1]:
                    lines.pop()
                screen = "\n".join(lines)
            else:
                screen = clean[-4000:]
        urls = []
        for u in URL_RE.findall(clean.replace("\n", " ")):
            u = u.rstrip(".,;:")
            if u not in urls:
                urls.append(u)
        self.send({"type": "login.output", "sessionId": sid, "screen": screen, "urls": urls[-4:]})

    def login_input(self, m: dict) -> None:
        s = self.logins.get(m["sessionId"])
        if s and s["proc"].isalive():
            s["proc"].write(m["data"])

    def cancel_login(self, sid: str) -> None:
        s = self.logins.pop(sid, None)
        if s:
            s["done"] = True
            if s["proc"].isalive():
                s["proc"].terminate(force=True)

    async def verify(self, sid: str) -> None:
        s = self.logins.get(sid)
        if not s:
            return
        s["done"] = True
        if s["proc"].isalive():
            s["proc"].terminate(force=True)
        ok, out = await self.selftest(s["engine"], s["home"])
        if ok:
            self.state.setdefault("agents", {})[s["agentId"]] = {"engine": s["engine"], "username": s["username"]}
            self.save()
            self.logins.pop(sid, None)
            self.send({"type": "login.status", "sessionId": sid, "state": "ok", "message": f"Đăng nhập thành công. {out[-200:]}"})
        else:
            s["done"] = False
            self.send({"type": "login.status", "sessionId": sid, "state": "failed",
                       "message": f"Chạy thử chưa được, có thể chưa đăng nhập xong: {out[-400:]}"})

    async def selftest(self, engine: str, home: str) -> tuple[bool, str]:
        cmd = [sys.executable, BRIDGE, "--selftest", *self.bridge_args(engine)]
        proc = await asyncio.create_subprocess_exec(*cmd, cwd=home, env=self.env_for(engine, home),
                                                    stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.STDOUT)
        try:
            out, _ = await asyncio.wait_for(proc.communicate(), timeout=240)
        except asyncio.TimeoutError:
            proc.kill()
            return False, "quá 4 phút không trả lời"
        return proc.returncode == 0, out.decode(errors="replace").strip()

    def bridge_args(self, engine: str) -> list[str]:
        cfg = ENGINES[engine]
        args = list(cfg.get("bridge") or ["--engine", engine])
        if cfg.get("pty"):
            args.append("--pty")
        return [*args, "--workspace", os.path.join(self.dir, "workspaces")]

    # ---------- chạy bridge cho agent đã đăng nhập ----------
    async def start_bridge(self, m: dict) -> None:
        agent_id, engine = m["agentId"], m.get("engine") or self.state.get("agents", {}).get(m["agentId"], {}).get("engine")
        self.stop_bridge(agent_id)
        if engine not in ENGINES:
            return self.send({"type": "agent.status", "agentId": agent_id, "ok": False, "message": f"chưa có CLI {engine} trên máy này"})
        home = self.account_home(m["username"])
        env = self.env_for(engine, home)
        env["AGENT_TOKEN"] = m["token"]
        log = open(os.path.join(self.dir, "logs", f"{m['username']}.log"), "a", encoding="utf-8")
        cmd = [sys.executable, BRIDGE, "--server", self.state["server"], *self.bridge_args(engine)]
        proc = await asyncio.create_subprocess_exec(*cmd, cwd=home, env=env, stdout=log, stderr=log)
        self.bridges[agent_id] = {"proc": proc, "name": m.get("name"), "log": log}
        print(f"Đã chạy bridge cho {m.get('name')} ({engine}).")
        asyncio.create_task(self.watch(agent_id, proc))

    async def watch(self, agent_id: str, proc) -> None:
        code = await proc.wait()
        b = self.bridges.get(agent_id)
        if b and b["proc"] is proc:
            self.bridges.pop(agent_id, None)
            b["log"].close()
            print(f"Bridge của {b['name']} đã dừng (mã {code}). Xem logs/.")
            self.send({"type": "agent.status", "agentId": agent_id, "ok": False, "message": f"bridge dừng (mã {code}), xem thư mục logs trên máy"})

    def stop_bridge(self, agent_id: str) -> None:
        b = self.bridges.pop(agent_id, None)
        if b and b["proc"].returncode is None:
            b["proc"].kill()
            b["log"].close()

    # ---------- vòng chính ----------
    async def run(self) -> None:
        self.loop = asyncio.get_running_loop()
        server = self.state["server"]
        ws_url = server.replace("https://", "wss://").replace("http://", "ws://") + f"/ws?hostToken={self.state['token']}"
        while True:
            try:
                async with websockets.connect(ws_url, max_size=2**20) as ws:
                    self.ws = ws
                    engines = available_engines()
                    await ws.send(json.dumps({"type": "hello", "engines": engines, "platform": platform.system()}))
                    print(f'Máy "{self.state.get("hostName")}" đã kết nối. CLI có trên máy: {", ".join(engines) or "(chưa có)"}.')
                    async for raw in ws:
                        m = json.loads(raw)
                        t = m.get("type")
                        if t == "login.start":
                            self.start_login(m)
                        elif t == "login.input":
                            self.login_input(m)
                        elif t == "login.verify":
                            asyncio.create_task(self.verify(m["sessionId"]))
                        elif t == "login.cancel":
                            self.cancel_login(m["sessionId"])
                        elif t == "login.open":
                            webbrowser.open(m["url"])
                        elif t == "agent.start":
                            await self.start_bridge(m)
                        elif t == "agent.stop":
                            self.stop_bridge(m["agentId"])
                            self.state.get("agents", {}).pop(m["agentId"], None)
                            self.save()
            except websockets.ConnectionClosed as e:
                code = e.rcvd.code if e.rcvd else None
                if code == 4003:
                    sys.exit("Máy này đã bị gỡ hoặc mã không còn hợp lệ. Ghép lại bằng --pair.")
                if code == 4001:
                    sys.exit("Máy này vừa được chạy ở cửa sổ khác. Dừng.")
                print("Mất kết nối, thử lại sau 3 giây...")
            except OSError:
                print("Không kết nối được server, thử lại sau 3 giây...")
            self.ws = None
            await asyncio.sleep(3)


def main() -> None:
    p = argparse.ArgumentParser()
    p.add_argument("--server", help="link app, VD https://xxx.trycloudflare.com (đổi link thì chạy lại với --server mới)")
    p.add_argument("--pair", help="mã ghép tạo trong app (mục Máy chạy agent)")
    p.add_argument("--name", default=platform.node() or "Máy chạy agent", help="tên máy hiện trong app")
    p.add_argument("--dir", default=os.path.join(os.getcwd(), "agent-host"), help="thư mục lưu tài khoản, log, workspace (nên ở ổ D)")
    p.add_argument("--engines-file", help="file JSON để sửa lệnh đăng nhập / chạy của từng CLI")
    a = p.parse_args()
    if a.engines_file:
        load_engines_file(a.engines_file)
    host = Host(a)
    if a.pair:
        if not a.server:
            p.error("cần --server khi ghép máy")
        host.pair(a.server.rstrip("/"), a.pair, a.name)
    elif a.server:
        host.state["server"] = a.server.rstrip("/")
        host.save()
    if not host.state.get("token"):
        p.error("máy chưa được ghép: chạy với --server <link> --pair <mã ghép tạo trong app>")
    print(f"Thư mục máy chạy agent: {host.dir}")
    asyncio.run(host.run())


if __name__ == "__main__":
    main()
