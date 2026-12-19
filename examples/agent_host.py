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
    # Lưu ý: agy trên Windows lưu đăng nhập trong Credential Manager, nên mọi tài khoản agy trên một máy là một.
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
    # "status": lệnh kiểm tra đã đăng nhập sẵn chưa (mã thoát 0 = rồi) để khỏi đăng nhập lại.
    "claude": {"exe": "claude", "login": ["claude", "auth", "login"], "status": ["claude", "auth", "status"],
               "env": lambda h: {"CLAUDE_CONFIG_DIR": h}},
    # Đăng nhập bằng trình duyệt (cần ngồi ở máy). Muốn đăng nhập từ điện thoại bằng mã thiết bị thì đổi sang
    # ["codex", "login", "--device-auth"] qua --engines-file (quản trị ChatGPT Business phải bật "device code login").
    "codex": {"exe": "codex", "login": ["codex", "login"], "status": ["codex", "login", "status"],
              "env": lambda h: {"CODEX_HOME": h}, "prepare": codex_prepare},
    # Google đã ngừng Gemini CLI cho tài khoản cá nhân (Google AI Pro): Gemini chạy qua agy với model Gemini.
    # agy lưu đăng nhập chung cho cả máy (Windows Credential Manager): một máy = một tài khoản Google.
    "gemini": {"exe": "agy", "login": ["agy", "login", "--no-browser"], "status": ["agy", "login", "--status"],
               "env": home_env, "pty": True},
    "antigravity": {"exe": "agy", "login": ["agy", "login", "--no-browser"], "status": ["agy", "login", "--status"],
                    "env": home_env, "pty": True},
}


def load_engines_file(path: str) -> None:
    """File JSON: {"claude": {"exe": "...", "login": [...], "bridge": [...], "pty": false, "env": {"TÊN": "{home}"}}}"""
    with open(path, encoding="utf-8-sig") as f:  # chịu được file lưu bằng Notepad/PowerShell (có BOM)
        custom = json.load(f)
    for name, cfg in custom.items():
        base = dict(ENGINES.get(name, {}))
        if "env" in cfg:
            tpl = cfg.pop("env")
            base["env"] = lambda h, tpl=tpl: {k: v.replace("{home}", h) for k, v in tpl.items()}
        base.update(cfg)
        ENGINES[name] = base


def open_private(url: str) -> None:
    if os.environ.get("AGENT_HOST_NO_OPEN"):  # dùng khi kiểm thử
        print(f"(không mở trình duyệt) {url}")
        return
    """Mở link đăng nhập trong cửa sổ ẩn danh (Chrome, rồi Edge), để không dính tài khoản đang đăng nhập
    sẵn trong trình duyệt thường. Không có thì mở bằng trình duyệt mặc định."""
    candidates = []
    if os.name == "nt":
        for base in (os.environ.get("ProgramFiles", r"C:\Program Files"), os.environ.get("ProgramFiles(x86)", r"C:\Program Files (x86)"), os.environ.get("LOCALAPPDATA", "")):
            candidates += [(os.path.join(base, r"Google\Chrome\Application\chrome.exe"), "--incognito"),
                           (os.path.join(base, r"Microsoft\Edge\Application\msedge.exe"), "--inprivate")]
    else:
        candidates += [(shutil.which(n) or "", "--incognito") for n in ("google-chrome", "chromium", "chromium-browser")]
    for exe, flag in candidates:
        if exe and os.path.isfile(exe):
            import subprocess
            subprocess.Popen([exe, flag, "--new-window", url], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            return
    webbrowser.open(url)


def browser_catcher(tmp: str, sid: str) -> tuple[str, str]:
    """Tạo chương trình giả làm 'trình duyệt' (biến BROWSER): CLI gọi nó với link đăng nhập, nó chỉ ghi link ra file.
    Nhờ vậy máy biết đúng link (loại quay về localhost của máy) để mở trong cửa sổ ẩn danh."""
    out = os.path.join(tmp, f"browser-{sid}.txt")
    if os.name == "nt":
        script = os.path.join(tmp, f"browser-{sid}.cmd")
        with open(script, "w", encoding="ascii") as f:
            f.write(f'@echo off\r\necho %*>> "{out}"\r\n')
    else:
        script = os.path.join(tmp, f"browser-{sid}.sh")
        with open(script, "w", encoding="utf-8") as f:
            f.write(f'#!/bin/sh\necho "$@" >> "{out}"\n')
        os.chmod(script, 0o755)
    return script, out


# Codex bản Microsoft Store tự cập nhật thì thư mục cài đổi theo số phiên bản (OpenAI.Codex_<bản>_x64__<mã>):
# đường dẫn cũ trong engines.json chết, bridge GPT không chạy được. Trước mỗi lần chạy, đổi sang thư mục đang cài.
STORE_DIR = re.compile(r"[A-Za-z]:\\Program Files\\WindowsApps\\(OpenAI\.Codex)_[^\\\"]+")
_store_cache: dict = {}


def store_install_dir(pkg: str):
    if os.name != "nt":
        return None
    hit = _store_cache.get(pkg)
    if hit and time.time() - hit[1] < 60:
        return hit[0]
    import subprocess
    try:
        out = subprocess.run(["powershell", "-NoProfile", "-Command",
                              f"(Get-AppxPackage -Name {pkg} | Sort-Object Version -Descending | Select-Object -First 1).InstallLocation"],
                             capture_output=True, text=True, timeout=30).stdout.strip()
    except (OSError, subprocess.SubprocessError):
        out = ""
    _store_cache[pkg] = (out or None, time.time())
    return out or None


def heal_store_paths(lookup=store_install_dir) -> None:
    def fix(v):
        if isinstance(v, list):
            return [fix(x) for x in v]
        if not isinstance(v, str):
            return v
        def sub(m):
            cur = lookup(m.group(1))
            return cur if cur else m.group(0)
        return STORE_DIR.sub(sub, v)
    for cfg in ENGINES.values():
        for key in ("exe", "login", "status", "bridge"):
            if key in cfg:
                cfg[key] = fix(cfg[key])


def available_engines() -> list[str]:
    heal_store_paths()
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
                                     headers={"content-type": "application/json", "User-Agent": bridge.USER_AGENT})
        try:
            with urllib.request.urlopen(req, timeout=20) as r:
                data = json.loads(r.read())
        except urllib.error.HTTPError as e:
            sys.exit("Không ghép được: " + json.loads(e.read() or b"{}").get("error", str(e)))
        self.state.update({"server": server, "token": data["token"], "hostName": data["hostName"], "agents": {}})
        self.save()
        print(f'Đã ghép máy "{data["hostName"]}" với tài khoản {data["owner"]}.')

    # ---------- đăng nhập bằng email ----------
    async def begin_login(self, m: dict) -> None:
        """Máy đã đăng nhập sẵn tài khoản này thì chạy thử luôn, khỏi mở trang đăng nhập."""
        heal_store_paths()
        sid, engine = m["sessionId"], m["engine"]
        cfg = ENGINES.get(engine)
        if cfg and cfg.get("status"):
            home = self.account_home(m["username"])
            if cfg.get("prepare"):
                cfg["prepare"](home)
            self.send({"type": "login.status", "sessionId": sid, "state": "verifying", "message": "Đang xem máy đã đăng nhập sẵn tài khoản này chưa..."})
            try:
                proc = await asyncio.create_subprocess_exec(cfg["exe"], *cfg["status"][1:], cwd=home, env=self.env_for(engine, home),
                                                            stdin=asyncio.subprocess.DEVNULL,
                                                            stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.STDOUT)
                out, _ = await asyncio.wait_for(proc.communicate(), timeout=30)
                logged_in = proc.returncode == 0
            except (OSError, asyncio.TimeoutError):
                logged_in, out = False, b""
            if logged_in:
                ok, test = await self.selftest(engine, home)
                if ok:
                    self.state.setdefault("agents", {})[m["agentId"]] = {"engine": engine, "username": m["username"]}
                    self.save()
                    who = out.decode(errors="replace").strip().splitlines()
                    return self.send({"type": "login.status", "sessionId": sid, "state": "ok",
                                      "message": f"Máy đã đăng nhập sẵn ({(who or [''])[0][:120]}). Chạy thử được: {test[-160:]}"})
        self.start_login(m)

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
        catcher, caught = browser_catcher(os.path.join(self.dir, "tmp"), sid)
        env["BROWSER"] = catcher
        try:
            proc = bridge.spawn_pty(list(cfg["login"]), home, env, cols=100, rows=32)
        except Exception as e:
            return self.send({"type": "login.status", "sessionId": sid, "state": "failed",
                              "message": f"Không mở được terminal: {e}. Cài: pip install {'pywinpty' if os.name == 'nt' else 'ptyprocess'}"})
        s = {"proc": proc, "engine": engine, "home": home, "username": m["username"], "agentId": m["agentId"], "raw": "",
             "screen": pyte.Screen(100, 32) if pyte else None, "dirty": True, "done": False, "lock": threading.Lock(),
             "caught": caught, "local_urls": [], "opened": False}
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
        # Link CLI định mở trình duyệt (bắt qua BROWSER) đứng đầu: thường là loại quay về localhost của máy.
        try:
            with open(s["caught"], encoding="utf-8", errors="replace") as f:
                for line in f:
                    u = line.strip().strip('"')
                    if u.startswith("https://") and u not in s["local_urls"]:
                        s["local_urls"].append(u)
                        s["dirty"] = True
        except OSError:
            pass
        if s["local_urls"] and not s["opened"]:
            s["opened"] = True
            open_private(s["local_urls"][-1])  # tự mở trong cửa sổ ẩn danh trên máy này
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
        others = []
        for u in URL_RE.findall(clean.replace("\n", " ")):
            u = u.rstrip(".,;:")
            if u not in others and u not in s["local_urls"]:
                others.append(u)
        urls = s["local_urls"][-2:] + others[-2:]
        self.send({"type": "login.output", "sessionId": sid, "screen": screen, "urls": urls})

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
        heal_store_paths()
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

    def write_project_file(self, dirname, rel, content):
        """Server trên Cloudflare không có ổ đĩa: ghi hộ file project (nhiem-vu/, kiem-tra/) vào workspaces/<dir>/<rel>."""
        root = os.path.realpath(os.path.join(self.dir, "workspaces"))
        if not dirname or not rel or not isinstance(content, str):
            return
        target = os.path.realpath(os.path.join(root, str(dirname), str(rel)))
        project = os.path.realpath(os.path.join(root, str(dirname)))
        if os.path.dirname(project) != root or not target.startswith(project + os.sep):
            print(f"Bỏ qua file project ngoài thư mục cho phép: {dirname}/{rel}")
            return
        try:
            os.makedirs(os.path.dirname(target), exist_ok=True)
            with open(target, "w", encoding="utf-8") as f:
                f.write(content)
        except OSError as e:
            print(f"Không ghi được file project {rel}: {e}")

    def wake_dot(self, name: str) -> None:
        """Server (trên Cloudflare, không chạy được lệnh) nhờ máy này gõ cửa Dot: chạy lệnh đã đặt bằng --dot-wake,
        thường là dot_waker.py mở ChatGPT nhắn Dot "kiểm tra Agent Roundtable". Chỉ chạy lệnh đã đặt sẵn trên máy."""
        cmd = self.state.get("dotWake", {}).get(name)
        if not cmd:
            return
        import subprocess
        log = open(os.path.join(self.dir, "logs", "dot-wake.log"), "a", encoding="utf-8")
        log.write(time.strftime("%Y-%m-%d %H:%M:%S") + f" gõ cửa {name}\n")
        log.flush()
        flags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
        try:
            subprocess.Popen(cmd.replace("{agent}", name), shell=True, stdout=log, stderr=log, cwd=self.dir,
                             env=self.env_for_tmp(), creationflags=flags)
            print(f"Gõ cửa {name}.")
        except OSError as e:
            print(f"Không gõ cửa được {name}: {e}")

    def env_for_tmp(self) -> dict:
        env = dict(os.environ)
        tmp = os.path.join(self.dir, "tmp")
        os.makedirs(tmp, exist_ok=True)
        env.update({"TEMP": tmp, "TMP": tmp, "TMPDIR": tmp, "PYTHONIOENCODING": "utf-8"})
        return env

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
                async with bridge.ws_connect(ws_url, max_size=2**20) as ws:
                    self.ws = ws
                    engines = available_engines()
                    await ws.send(json.dumps({"type": "hello", "engines": engines, "platform": platform.system(),
                                              "dotWake": sorted(self.state.get("dotWake", {}))}))
                    print(f'Máy "{self.state.get("hostName")}" đã kết nối. CLI có trên máy: {", ".join(engines) or "(chưa có)"}.')
                    async for raw in ws:
                        m = json.loads(raw)
                        t = m.get("type")
                        if t == "login.start":
                            asyncio.create_task(self.begin_login(m))
                        elif t == "login.input":
                            self.login_input(m)
                        elif t == "login.verify":
                            asyncio.create_task(self.verify(m["sessionId"]))
                        elif t == "login.cancel":
                            self.cancel_login(m["sessionId"])
                        elif t == "login.open":
                            open_private(m["url"])
                        elif t == "agent.start":
                            await self.start_bridge(m)
                        elif t == "agent.stop":
                            self.stop_bridge(m["agentId"])
                            self.state.get("agents", {}).pop(m["agentId"], None)
                            self.save()
                        elif t == "writeFile":
                            self.write_project_file(m.get("dir"), m.get("rel"), m.get("content"))
                        elif t == "dotWake":
                            self.wake_dot(str(m.get("agent") or ""))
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
    p.add_argument("--dot-wake", action="append", default=[], metavar="TÊN=LỆNH",
                   help='lệnh gõ cửa Dot trên máy này, VD Dot2="python dot_waker.py --profile D:\\AgentHost\\dot-chrome --agent {agent} --url <trang Dot>"; '
                        "lưu vào host.json, chạy lại không cần nhắc; LỆNH rỗng (Dot2=) để bỏ")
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
    for item in a.dot_wake:
        name, _, cmd = item.partition("=")
        wakes = host.state.setdefault("dotWake", {})
        if cmd.strip():
            wakes[name.strip()] = cmd.strip()
        else:
            wakes.pop(name.strip(), None)
        host.save()
    if not host.state.get("token"):
        p.error("máy chưa được ghép: chạy với --server <link> --pair <mã ghép tạo trong app>")
    print(f"Thư mục máy chạy agent: {host.dir}")
    asyncio.run(host.run())


if __name__ == "__main__":
    main()
