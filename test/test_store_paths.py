"""Codex bản Microsoft Store tự cập nhật thì thư mục cài đổi theo số phiên bản: máy chạy agent phải tự theo bản mới."""
import os, sys
sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "examples"))
import agent_host as h

OLD = r"C:\Program Files\WindowsApps\OpenAI.Codex_26.1212.5555.0_x64__2p2nqsd0c76g0"
NEW = r"C:\Program Files\WindowsApps\OpenAI.Codex_26.1215.4371.0_x64__2p2nqsd0c76g0"
exe = OLD + r"\app\resources\codex.exe"
h.ENGINES["codex"].update({
    "exe": exe, "login": [exe, "login"], "status": [exe, "login", "status"],
    "bridge": ["--cmd", f'"{exe}" exec --skip-git-repo-check -m gpt-6-luna -', "--work-cmd", f'"{exe}" exec -s workspace-write -'],
})
fail = 0
def check(ok, name):
    global fail
    print(("✓ " if ok else "✗ ") + name)
    fail += not ok

h.heal_store_paths(lookup=lambda pkg: NEW if pkg == "OpenAI.Codex" else None)
c = h.ENGINES["codex"]
check(c["exe"] == NEW + r"\app\resources\codex.exe", "exe trỏ sang bản Codex đang cài")
check(c["login"][0].startswith(NEW) and c["status"][0].startswith(NEW), "lệnh đăng nhập / kiểm tra cũng đổi theo")
check(all(OLD not in x for x in c["bridge"]) and c["bridge"][1].startswith(f'"{NEW}'), "lệnh bridge (--cmd, --work-cmd) đổi theo")
h.heal_store_paths(lookup=lambda pkg: None)
check(c["exe"].startswith(NEW), "không tìm được bản cài thì giữ nguyên, không làm hỏng")
check(h.ENGINES["claude"]["exe"] == "claude", "engine khác không bị đụng tới")
sys.exit(1 if fail else 0)
