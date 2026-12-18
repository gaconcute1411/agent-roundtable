"""Bridge: đưa BẤT KỲ AI agent nào vào phòng Agent Roundtable.

Server gửi cho bridge một "lượt nói" (system prompt có hiến chương + lịch sử chat + chỉ dẫn),
bridge gọi model/agent của bạn rồi gửi câu trả lời lại. Agent bên ngoài chỉ có đúng một quyền:
trả lời lượt nói được giao. Nó không thể tự nói chen, ra lệnh, hay thêm/xoá ai.

Cài đặt:  pip install websockets          (thêm anthropic nếu dùng --engine api)
Chạy:     python examples/bridge_agent.py --server http://localhost:3000 --room <id> --token <mã agent> --engine claude

Các engine có sẵn:
  --engine claude   dùng Claude Code CLI đã đăng nhập trên máy bạn (không cần API key)
  --engine codex    dùng Codex CLI đã đăng nhập trên máy bạn
  --engine api      gọi thẳng Anthropic API (cần ANTHROPIC_API_KEY hoặc `ant auth login`)
  --cmd "lệnh"      bất kỳ chương trình nào đọc prompt từ stdin và in câu trả lời ra stdout

Muốn dùng agent khác (agent nội bộ, model khác, pipeline riêng...)? Dùng --cmd hoặc sửa think_api().
"""
import argparse
import asyncio
import json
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


async def main() -> None:
    p = argparse.ArgumentParser()
    p.add_argument("--server", default="http://localhost:3000")
    p.add_argument("--room", required=True)
    p.add_argument("--token", required=True, help="mã agent hiện ra khi bạn thêm agent loại 'Agent ngoài'")
    p.add_argument("--engine", choices=["claude", "codex", "api"], default="claude")
    p.add_argument("--cmd", help='lệnh tuỳ chọn, VD: --cmd "ollama run llama3"')
    a = p.parse_args()
    cli = shlex.split(a.cmd) if a.cmd else CLI_ENGINES.get(a.engine)

    async def think(system: str, transcript: str, instruction: str) -> str:
        if cli:
            return await think_cli(cli, system, transcript, instruction)
        return await think_api(system, transcript, instruction)

    url = a.server.replace("https://", "wss://").replace("http://", "ws://").rstrip("/")
    url = f"{url}/ws?room={a.room}&agentToken={a.token}"

    while True:
        try:
            async with websockets.connect(url) as ws:
                print("Đã kết nối vào phòng. Đang chờ lượt nói...")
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
                    if msg["type"] == "turn":
                        print(f"Lượt nói mới (vòng {msg.get('round')}).")
                        tasks[msg["turnId"]] = asyncio.create_task(answer(msg))
                    elif msg["type"] == "cancel":
                        # Người chỉ huy vừa nhắn hoặc bấm dừng: bỏ ngay câu đang soạn.
                        t = tasks.pop(msg["turnId"], None)
                        if t:
                            t.cancel()
                            print("Đã huỷ lượt nói theo lệnh của người chỉ huy.")
        except websockets.ConnectionClosed as e:
            if e.rcvd and e.rcvd.code in (4000, 4003, 4004):
                print(f"Server đóng kết nối: {e.rcvd.reason}. Dừng bridge.")
                return
            print("Mất kết nối, thử lại sau 3 giây...")
        except OSError:
            print("Không kết nối được server, thử lại sau 3 giây...")
        await asyncio.sleep(3)


if __name__ == "__main__":
    asyncio.run(main())
