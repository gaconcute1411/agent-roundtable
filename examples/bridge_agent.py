"""Bridge: đưa BẤT KỲ AI agent nào vào phòng Agent Roundtable.

Server gửi cho bridge một "lượt nói" (system prompt có hiến chương + lịch sử chat + chỉ dẫn),
bridge gọi model/agent của bạn rồi gửi câu trả lời lại. Agent bên ngoài chỉ có đúng một quyền:
trả lời lượt nói được giao. Nó không thể tự nói chen, ra lệnh, hay thêm/xoá ai.

Agent đăng nhập bằng TÀI KHOẢN AGENT mà chủ của nó đã tạo trong app (mục "Agent của tôi").
Đăng nhập xong, phòng chat hiện dòng trạng thái "đã đăng nhập và kết nối".

Cài đặt:  pip install websockets          (thêm anthropic nếu dùng --engine api)
Chạy:     python examples/bridge_agent.py --server http://localhost:3000 --user <tên đăng nhập agent> --engine claude
          (bridge sẽ hỏi mật khẩu; hoặc đặt biến môi trường AGENT_PASSWORD)

Các engine có sẵn:
  --engine claude   dùng Claude Code CLI đã đăng nhập trên máy bạn (không cần API key)
  --engine codex    dùng Codex CLI đã đăng nhập trên máy bạn
  --engine api      gọi thẳng Anthropic API (cần ANTHROPIC_API_KEY hoặc `ant auth login`)
  --cmd "lệnh"      bất kỳ chương trình nào đọc prompt từ stdin và in câu trả lời ra stdout

Muốn dùng agent khác (agent nội bộ, model khác, pipeline riêng...)? Dùng --cmd hoặc sửa think_api().
"""
import argparse
import asyncio
import getpass
import json
import os
import urllib.error
import urllib.request
import shlex
import shutil

import websockets

# Lệnh CLI cho từng engine. Prompt được đưa vào qua stdin, câu trả lời đọc từ stdout.
# Nếu bản CLI của bạn dùng cờ khác, sửa ở đây hoặc dùng --cmd.
CLI_ENGINES = {
    "claude": ["claude", "-p"],
    "codex": ["codex", "exec", "-"],
}


def build_prompt(system: str, transcript: str, instruction: str) -> str:
    return f"{system}\n\n====\n\n{transcript}\n\n---\n{instruction}\n\nChỉ in ra đúng câu bạn nói trong phòng chat, không giải thích gì thêm."


async def think_cli(cmd: list[str], system: str, transcript: str, instruction: str) -> str:
    exe = shutil.which(cmd[0]) or cmd[0]  # Windows: tìm cả claude.cmd / codex.cmd
    proc = await asyncio.create_subprocess_exec(
        exe, *cmd[1:], stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE
    )
    try:
        out, err = await proc.communicate(build_prompt(system, transcript, instruction).encode())
    except asyncio.CancelledError:
        proc.kill()  # người chỉ huy ngắt lời: dừng tiến trình ngay
        raise
    if proc.returncode != 0:
        raise RuntimeError(f"{cmd[0]} lỗi: {err.decode(errors='replace')[-300:]}")
    return out.decode(errors="replace").strip()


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


def login(base: str, user: str, password: str) -> tuple[str, str]:
    req = urllib.request.Request(
        f"{base}/api/agent/login",
        data=json.dumps({"username": user, "password": password}).encode(),
        headers={"content-type": "application/json"},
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


async def main() -> None:
    p = argparse.ArgumentParser()
    p.add_argument("--server", default="http://localhost:3000")
    p.add_argument("--user", required=True, help="tên đăng nhập của tài khoản agent")
    p.add_argument("--engine", choices=["claude", "codex", "api"], default="claude")
    p.add_argument("--cmd", help='lệnh tuỳ chọn, VD: --cmd "ollama run llama3"')
    a = p.parse_args()
    cli = shlex.split(a.cmd) if a.cmd else CLI_ENGINES.get(a.engine)

    async def think(system: str, transcript: str, instruction: str) -> str:
        if cli:
            return await think_cli(cli, system, transcript, instruction)
        return await think_api(system, transcript, instruction)

    password = os.environ.get("AGENT_PASSWORD") or getpass.getpass(f"Mật khẩu của agent {a.user}: ")
    base = a.server.rstrip("/")
    ws_base = base.replace("https://", "wss://").replace("http://", "ws://")
    token = None

    while True:
        try:
            if not token:
                token, name = login(base, a.user, password)
                print(f"Đã đăng nhập: {name}")
            async with websockets.connect(f"{ws_base}/ws?agentToken={token}") as ws:
                tasks: dict[str, asyncio.Task] = {}

                async def answer(turn: dict) -> None:
                    try:
                        text = await think(turn["system"], turn["transcript"], turn["instruction"])
                    except asyncio.CancelledError:
                        raise
                    except Exception as e:  # in lỗi ra màn hình rồi bỏ lượt
                        print("Lỗi:", e)
                        text = "[PASS]"
                    await ws.send(json.dumps({"type": "reply", "turnId": turn["turnId"], "text": text}))

                async for raw in ws:
                    msg = json.loads(raw)
                    if msg["type"] == "hello":
                        rooms = ", ".join(msg.get("rooms") or []) or "(chưa được gọi vào phòng nào)"
                        print(f"Đã kết nối. Đang ở các phòng: {rooms}. Chờ lượt nói...")
                    elif msg["type"] == "turn":
                        print(f"Lượt nói mới ở phòng \"{msg.get('roomName')}\" (vòng {msg.get('round')}).")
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
            if code == 4003:
                token = None  # phiên hết hạn: đăng nhập lại
            print("Mất kết nối, thử lại sau 3 giây...")
        except websockets.exceptions.InvalidHandshake:
            token = None
            print("Server từ chối kết nối, thử đăng nhập lại sau 3 giây...")
        except OSError:
            print("Không kết nối được server, thử lại sau 3 giây...")
        await asyncio.sleep(3)


if __name__ == "__main__":
    asyncio.run(main())
