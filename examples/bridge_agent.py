"""Bridge: đưa BẤT KỲ AI agent nào vào phòng Agent Roundtable.

Server gửi cho bridge một "lượt nói" (system prompt có hiến chương + lịch sử chat + chỉ dẫn),
bridge gọi model/agent của bạn rồi gửi câu trả lời lại. Agent bên ngoài chỉ có đúng một quyền:
trả lời lượt nói được giao. Nó không thể tự nói chen, ra lệnh, hay thêm/xoá ai.

Agent đăng nhập bằng TÀI KHOẢN AGENT mà chủ của nó đã tạo trong app (mục "Agent của tôi").
Đăng nhập xong, phòng chat hiện dòng trạng thái "đã đăng nhập và kết nối".

Cài đặt:  pip install websockets          (thêm anthropic nếu dùng --engine api)
Chạy:     python examples/bridge_agent.py --server http://localhost:3000 --user <tên đăng nhập agent> --engine claude --workspace D:\\AgentWork
          (bridge sẽ hỏi mật khẩu; hoặc đặt biến môi trường AGENT_PASSWORD)

Các engine có sẵn:
  --engine claude       Claude Code CLI đã đăng nhập (claude -p)
  --engine codex        Codex CLI đã đăng nhập (codex exec --skip-git-repo-check -)
  --engine gemini       model Gemini qua Antigravity CLI (agy) đã đăng nhập
  --engine antigravity  Antigravity CLI (agy -p "prompt"); xem ghi chú lỗi non-TTY trong README
  --engine manual       không gọi CLI: in prompt ra và lưu file, bạn dán vào app (VD Dot trong ChatGPT)
                        rồi dán câu trả lời lại, kết thúc bằng một dòng chỉ có chữ END
  --engine api          gọi thẳng Anthropic API (cần ANTHROPIC_API_KEY hoặc `ant auth login`)
  --cmd "lệnh"          chương trình bất kỳ đọc prompt từ stdin và in câu trả lời ra stdout.
                        Trong lệnh có thể dùng {prompt} (prompt thành tham số) hoặc {prompt_file} (đường dẫn file prompt).
  --work-cmd "lệnh"     lệnh riêng cho lượt LÀM NHIỆM VỤ (VD cho phép agent sửa file). Mặc định dùng lệnh như khi chat.

Mỗi project chạy trong một thư mục riêng: <--workspace>/<tên-project>-<id>/, nên file, phiên làm việc và
bộ nhớ của CLI (CLAUDE.md, GEMINI.md...) không lẫn giữa các project.
"""
import argparse
import asyncio
import getpass
import json
import os
import re
import sys
import threading
import time
import urllib.error
import urllib.request
import shlex
import shutil

import websockets

# Lệnh CLI cho từng engine. Prompt được đưa vào qua stdin, câu trả lời đọc từ stdout.
# Nếu bản CLI của bạn dùng cờ khác, sửa ở đây hoặc dùng --cmd.
CLI_ENGINES = {
    "claude": ["claude", "-p"],
    "codex": ["codex", "exec", "--skip-git-repo-check", "-"],  # chạy được cả ngoài thư mục git
    "gemini": ["agy", "--model", "gemini-4-neon-high", "-p", "{prompt}"],  # Gemini CLI đã ngừng cho tài khoản cá nhân
    "antigravity": ["agy", "-p", "{prompt}"],
}
ARG_LIMIT = 24000  # Windows giới hạn độ dài dòng lệnh; prompt dài hơn thì chuyển sang file

FOOTER = {
    "task": "Trả lời bằng báo cáo kết quả nhiệm vụ.",
    "handoff": "Chỉ in ra bản bàn giao.",
    "compact": "Chỉ in ra mục sổ tay nhật ký.",
    "check": "Chỉ in ra kết luận kiểm tra: bắt đầu bằng [ĐẠT] hoặc [LỖI], kèm danh sách lỗi nếu có.",
    "review": "Chỉ in ra kết luận duyệt: [DUYỆT], hoặc [BẢN CUỐI]...[/BẢN CUỐI] rồi [DUYỆT], hoặc [SỬA] kèm yêu cầu sửa.",
}


def build_prompt(turn: dict) -> str:
    footer = FOOTER.get(turn.get("mode"), "Chỉ in ra đúng câu bạn nói trong phòng chat, không giải thích gì thêm.")
    return f"{turn['system']}\n\n====\n\n{turn['transcript']}\n\n---\n{turn['instruction']}\n\n{footer}"


def project_dir(root: str, turn: dict) -> str:
    """Thư mục riêng của project: file, phiên và bộ nhớ của CLI không lẫn giữa các project."""
    name = re.sub(r"[^\w\-]+", "-", turn.get("projectName") or "project", flags=re.UNICODE).strip("-")[:40] or "project"
    path = os.path.join(root, f"{name}-{turn.get('projectId', 'x')}")
    os.makedirs(path, exist_ok=True)
    return path


async def think_cli(cmd: list[str], prompt: str, cwd: str) -> str:
    stdin_data = prompt.encode()
    if any("{prompt" in c for c in cmd):
        pfile = os.path.join(cwd, ".roundtable-prompt.md")
        with open(pfile, "w", encoding="utf-8") as f:
            f.write(prompt)
        inline = prompt if len(prompt) <= ARG_LIMIT else f"Đọc toàn bộ file {pfile} và làm đúng theo hướng dẫn trong đó."
        cmd = [c.replace("{prompt_file}", pfile).replace("{prompt}", inline) for c in cmd]
        stdin_data = b""
    exe = shutil.which(cmd[0]) or cmd[0]  # Windows: tìm cả claude.cmd / codex.cmd / gemini.cmd
    proc = await asyncio.create_subprocess_exec(
        exe, *cmd[1:], cwd=cwd, stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE
    )
    try:
        out, err = await proc.communicate(stdin_data)
    except asyncio.CancelledError:
        proc.kill()  # người chỉ huy ngắt lời hoặc bấm dừng: dừng tiến trình ngay
        raise
    if proc.returncode != 0:
        raise RuntimeError(f"{cmd[0]} lỗi: {err.decode(errors='replace')[-300:]}")
    text = out.decode(errors="replace").strip()
    if not text:
        raise RuntimeError(f"{cmd[0]} không in ra gì (nếu là agy -p, xem ghi chú lỗi non-TTY trong README)")
    return text


ANSI_RE = re.compile(r"\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]|\r")


def strip_ansi(text: str) -> str:
    return ANSI_RE.sub("", text)


def spawn_pty(argv: list[str], cwd: str, env: dict, cols: int = 120, rows: int = 40):
    """Chạy chương trình trong một terminal giả lập (Windows: pywinpty, Linux/macOS: ptyprocess).
    Cần cho CLI chỉ chạy đúng khi có terminal thật (VD agy -p, màn hình đăng nhập)."""
    exe = shutil.which(argv[0]) or argv[0]
    argv = [exe, *argv[1:]]
    if os.name == "nt":
        from winpty import PtyProcess  # pip install pywinpty
        if exe.lower().endswith((".cmd", ".bat")):
            argv = ["cmd.exe", "/c", *argv]
        return PtyProcess.spawn(argv, cwd=cwd, env=env, dimensions=(rows, cols))  # danh sách: đường dẫn có dấu cách vẫn đúng
    from ptyprocess import PtyProcessUnicode  # pip install ptyprocess
    return PtyProcessUnicode.spawn(argv, cwd=cwd, env=env, dimensions=(rows, cols))


def run_pty_blocking(argv: list[str], cwd: str, env: dict, stop: threading.Event) -> tuple[int, str]:
    proc = spawn_pty(argv, cwd, env)
    chunks = []
    try:
        while not stop.is_set():
            try:
                data = proc.read(4096)
            except EOFError:
                break
            if data:
                chunks.append(data)
            elif not proc.isalive():
                break
    finally:
        if stop.is_set() and proc.isalive():
            proc.terminate(force=True)
    return pty_exit_code(proc), strip_ansi("".join(chunks)).strip()


def pty_exit_code(proc, wait: float = 5.0):
    """Đợi tiến trình trong terminal giả lập đóng hẳn rồi lấy mã thoát (None nếu không biết)."""
    end = time.time() + wait
    while proc.isalive() and time.time() < end:
        time.sleep(0.05)
    if proc.isalive():
        proc.terminate(force=True)
        return None
    return getattr(proc, "exitstatus", None)


async def think_pty(cmd: list[str], prompt: str, cwd: str) -> str:
    pfile = os.path.join(cwd, ".roundtable-prompt.md")
    with open(pfile, "w", encoding="utf-8") as f:
        f.write(prompt)
    inline = prompt if len(prompt) <= ARG_LIMIT else f"Đọc toàn bộ file {pfile} và làm đúng theo hướng dẫn trong đó."
    if not any("{prompt" in c for c in cmd):
        cmd = [*cmd, "{prompt}"]
    argv = [c.replace("{prompt_file}", pfile).replace("{prompt}", inline) for c in cmd]
    stop = threading.Event()
    try:
        code, text = await asyncio.to_thread(run_pty_blocking, argv, cwd, dict(os.environ), stop)
    except asyncio.CancelledError:
        stop.set()  # người chỉ huy ngắt lời: dừng tiến trình
        raise
    if code not in (0, None):
        raise RuntimeError(f"{argv[0]} lỗi (mã {code}): {text[-300:]}")
    if not text:
        raise RuntimeError(f"{argv[0]} không in ra gì")
    return text


manual_lock = asyncio.Lock()


async def think_manual(prompt: str, cwd: str, agent: str) -> str:
    """Không gọi CLI: người dùng tự dán prompt vào app (VD Dot) rồi dán câu trả lời lại."""
    async with manual_lock:
        pfile = os.path.join(cwd, ".roundtable-prompt.md")
        with open(pfile, "w", encoding="utf-8") as f:
            f.write(prompt)
        print(f"\n===== PROMPT CHO {agent} (đã lưu ở {pfile}) =====\n{prompt}\n===== HẾT PROMPT =====")
        print("Dán câu trả lời vào đây, kết thúc bằng một dòng chỉ có chữ END:")
        loop = asyncio.get_running_loop()
        lines = []
        while True:
            line = await loop.run_in_executor(None, sys.stdin.readline)
            if not line or line.strip() == "END":
                break
            lines.append(line.rstrip("\n"))
        return "\n".join(lines).strip() or "[PASS]"


async def think_api(system: str, transcript: str, instruction: str) -> str:
    """Thay hàm này bằng agent của bạn. Mặc định dùng Claude qua Anthropic SDK."""
    import anthropic

    client = anthropic.AsyncAnthropic()  # đọc ANTHROPIC_API_KEY hoặc hồ sơ `ant auth login`
    response = await client.messages.create(
        model="claude-opus-5-5",
        max_tokens=16000,
        thinking={"type": "adaptive"},
        output_config={"effort": "low"},
        system=system,
        messages=[{"role": "user", "content": f"{transcript}\n\n---\n{instruction}"}],
    )
    if response.stop_reason == "refusal":
        return "[PASS]"
    return "\n".join(b.text for b in response.content if b.type == "text").strip()


# Cloudflare (Browser Integrity Check, lỗi 1010) chặn User-Agent mặc định của Python ("Python-urllib/3.x"):
# mọi yêu cầu HTTP và WebSocket tới app đều gửi User-Agent riêng này.
USER_AGENT = "agent-roundtable-host/1.0"


def ws_connect(url: str, **kw):
    try:
        return websockets.connect(url, user_agent_header=USER_AGENT, **kw)
    except TypeError:  # websockets quá cũ: không có user_agent_header
        return websockets.connect(url, extra_headers={"User-Agent": USER_AGENT}, **kw)


def login(base: str, user: str, password: str) -> tuple[str, str]:
    req = urllib.request.Request(
        f"{base}/api/agent/login",
        data=json.dumps({"username": user, "password": password}).encode(),
        headers={"content-type": "application/json", "User-Agent": USER_AGENT},
    )
    try:
        with urllib.request.urlopen(req, timeout=15) as r:
            data = json.loads(r.read())
    except urllib.error.HTTPError as e:
        msg = json.loads(e.read() or b"{}").get("error", str(e))
        if e.code in (401, 429):
            raise PermissionError(f"Không đăng nhập được: {msg}")
        raise OSError(msg)
    except urllib.error.URLError as e:
        raise OSError(str(e))
    return data["token"], data["agentName"]


def with_model(cmd: list[str], model: str, effort: str = "") -> list[str]:
    """Đặt model + mức suy nghĩ người chỉ huy chọn trong app.
    agy: --model <model>-<effort> (đứng trước -p). codex: exec -m <model> -c model_reasoning_effort=<effort>."""
    cmd = list(cmd)
    exe = re.split(r"[\\/]", cmd[0].strip('"'))[-1].lower()
    if exe.startswith("agy"):
        full = f"{model}-{effort}" if effort else model
        if "--model" in cmd:
            i = cmd.index("--model")
            cmd[i + 1:i + 2] = [full]
        else:
            cmd[1:1] = ["--model", full]
    elif exe.startswith("codex") and "exec" in cmd:
        for flag in ("-m", "--model"):
            while flag in cmd:
                i = cmd.index(flag)
                del cmd[i:i + 2]
        for i in [i for i, c in enumerate(cmd) if c.startswith("model_reasoning_effort=")][::-1]:
            del cmd[i - 1 if i and cmd[i - 1] == "-c" else i:i + 1]
        i = cmd.index("exec") + 1
        cmd[i:i] = ["-m", model] + (["-c", f"model_reasoning_effort={effort}"] if effort else [])
    return cmd


async def main() -> None:
    p = argparse.ArgumentParser()
    p.add_argument("--server", default="http://localhost:3000")
    p.add_argument("--user", help="tên đăng nhập của tài khoản agent (không cần nếu có --token)")
    p.add_argument("--token", default=os.environ.get("AGENT_TOKEN"), help="phiên do máy chạy agent cấp (agent_host.py tự truyền)")
    p.add_argument("--pty", action="store_true", help="chạy CLI trong terminal giả lập (cần cho agy)")
    p.add_argument("--selftest", action="store_true", help="hỏi thử CLI một câu rồi thoát (kiểm tra đăng nhập)")
    p.add_argument("--engine", choices=[*CLI_ENGINES, "manual", "api"], default="claude")
    p.add_argument("--cmd", help='lệnh tuỳ chọn, VD: --cmd "ollama run llama3"')
    p.add_argument("--work-cmd", help='lệnh riêng khi làm nhiệm vụ, VD: --work-cmd "claude -p --permission-mode acceptEdits"')
    p.add_argument("--workspace", default=os.path.join(os.getcwd(), "agent-workspaces"),
                   help="thư mục chứa thư mục riêng của từng project (nên đặt ở ổ D)")
    a = p.parse_args()
    cli = shlex.split(a.cmd, posix=os.name != "nt") if a.cmd else CLI_ENGINES.get(a.engine)
    work_cli = shlex.split(a.work_cmd, posix=os.name != "nt") if a.work_cmd else cli
    # CLI chạy trong thư mục của project, nên đổi đường dẫn file tương đối (VD script.py) thành tuyệt đối.
    absolute = lambda cmd: cmd and [os.path.abspath(c.strip('"')) if os.path.isfile(c.strip('"')) else c for c in cmd]
    cli, work_cli = absolute(cli), absolute(work_cli)
    os.makedirs(a.workspace, exist_ok=True)
    print(f"Thư mục làm việc: {os.path.abspath(a.workspace)}")

    async def think(turn: dict) -> str:
        prompt = build_prompt(turn)
        cwd = project_dir(a.workspace, turn)
        if a.engine == "manual" and not a.cmd:
            return await think_manual(prompt, cwd, turn.get("agentName", a.user))
        cmd = work_cli if turn.get("mode") in ("task", "handoff") else cli
        if cmd and turn.get("model"):
            cmd = with_model(cmd, turn["model"], turn.get("effort", ""))
        if cmd and a.pty:
            return await think_pty([c.strip('"') for c in cmd], prompt, cwd)
        if cmd:
            return await think_cli([c.strip('"') for c in cmd], prompt, cwd)
        return await think_api(turn["system"], turn["transcript"], turn["instruction"])

    if a.selftest:
        turn = {"system": "Bạn đang được kiểm tra kết nối.", "transcript": "", "instruction": "Trả lời đúng một từ: OK",
                "mode": "chat", "projectId": "selftest", "projectName": "selftest", "agentName": a.user or "agent"}
        try:
            text = await think(turn)
        except Exception as e:  # in lỗi để máy chạy agent báo lên app
            print(f"LỖI: {e}")
            sys.exit(1)
        print(f"TRẢ LỜI: {text[:300]}")
        sys.exit(0 if text.strip() else 1)

    if not a.user and not a.token:
        p.error("cần --user (đăng nhập bằng mật khẩu agent) hoặc --token")
    password = None if a.token else os.environ.get("AGENT_PASSWORD") or getpass.getpass(f"Mật khẩu của agent {a.user}: ")
    base = a.server.rstrip("/")
    ws_base = base.replace("https://", "wss://").replace("http://", "ws://")
    token = a.token

    while True:
        try:
            if not token:
                token, name = login(base, a.user, password)
                print(f"Đã đăng nhập: {name}")
            async with ws_connect(f"{ws_base}/ws?agentToken={token}") as ws:
                tasks: dict[str, asyncio.Task] = {}

                async def answer(turn: dict) -> None:
                    try:
                        text = await think(turn)
                    except asyncio.CancelledError:
                        raise
                    except Exception as e:  # in lỗi ra màn hình và báo lên app (app hiện "X gặp lỗi: ...")
                        print("Lỗi:", e)
                        await ws.send(json.dumps({"type": "reply", "turnId": turn["turnId"], "error": str(e)[:300] or type(e).__name__}))
                        return
                    await ws.send(json.dumps({"type": "reply", "turnId": turn["turnId"], "text": text}))

                async for raw in ws:
                    msg = json.loads(raw)
                    if msg["type"] == "hello":
                        rooms = ", ".join(msg.get("rooms") or []) or "(chưa được gọi vào project nào)"
                        print(f"Đã kết nối. Đang ở các project: {rooms}. Chờ lượt...")
                    elif msg["type"] == "turn":
                        kind = {"task": "Nhiệm vụ", "plan": "Phân việc", "review": "Duyệt", "report": "Báo cáo",
                                "evaluate": "Đánh giá", "qa": "Trả lời góp ý", "handoff": "Bàn giao"}.get(msg.get("mode"), "Lượt nói")
                        print(f"{kind} mới ở project \"{msg.get('projectName') or msg.get('roomName')}\".")
                        tasks[msg["turnId"]] = asyncio.create_task(answer(msg))
                    elif msg["type"] == "cancel":
                        # Người chỉ huy vừa nhắn hoặc bấm dừng: bỏ ngay câu đang soạn.
                        t = tasks.pop(msg["turnId"], None)
                        if t:
                            t.cancel()
                            print("Đã huỷ lượt nói theo lệnh của người chỉ huy.")
        except PermissionError as e:
            print(e)
            return
        except websockets.ConnectionClosed as e:
            code = e.rcvd.code if e.rcvd else None
            if code == 4000:
                print("Agent này đã bị xoá. Dừng bridge.")
                return
            if code == 4001:
                print("Agent này vừa đăng nhập ở nơi khác. Dừng bridge.")
                return
            if code == 4002:
                print("Người chỉ huy đã ngắt agent này. Dừng bridge.")
                return
            if code == 4003:
                if a.token:
                    print("Phiên do máy chạy agent cấp đã hết hạn. Dừng bridge.")
                    sys.exit(3)
                token = None  # phiên hết hạn: đăng nhập lại
            print("Mất kết nối, thử lại sau 3 giây...")
        except websockets.exceptions.InvalidHandshake:
            token = a.token
            print("Server từ chối kết nối, thử đăng nhập lại sau 3 giây...")
        except OSError:
            print("Không kết nối được server, thử lại sau 3 giây...")
        await asyncio.sleep(3)


if __name__ == "__main__":
    asyncio.run(main())
