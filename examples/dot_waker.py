#!/usr/bin/env python3
"""Gõ cửa Dot: mở ChatGPT bằng một hồ sơ Chrome riêng (đã đăng nhập), chọn plugin Agent Roundtable
và nhắn Dot "kiểm tra Agent Roundtable". Server gọi script này khi có việc/tin mới cho Dot.

Lần đầu: python dot_waker.py --profile D:\\AgentHost\\dot-chrome --login
         (mở Chrome, bạn tự đăng nhập ChatGPT; đăng nhập xong đóng cửa sổ).
Sau đó:  python dot_waker.py --profile D:\\AgentHost\\dot-chrome --url <link trang Dot> [--agent Dot2]

Cần: pip install playwright (dùng Chrome có sẵn trên máy, không tải trình duyệt khác).
Mã thoát: 0 đã gửi, 2 chưa đăng nhập, 3 không thấy ô nhắn, 4 đang có lượt khác chạy.
"""
import argparse
import os
import sys
import time

MESSAGE = ("Kiểm tra Agent Roundtable: gọi check_inbox, làm các nhiệm vụ đang chờ (get_task, đọc báo cáo kiểm tra .md "
           "trong thư mục project nếu có, sửa thẳng vào file) rồi nộp bằng submit_task; tin được tag thì trả lời bằng "
           "post_reply. Không cần hỏi lại.")
EDITOR = 'div.ProseMirror[contenteditable="true"]'


# Server chạy script ở chế độ nền (stdout là file, mã cp1252 trên Windows): in tiếng Việt không được lỗi.
for _s in (sys.stdout, sys.stderr):
    try:
        _s.reconfigure(encoding="utf-8", errors="replace")
    except (AttributeError, ValueError):
        pass


def log(msg: str) -> None:
    print(time.strftime("%H:%M:%S"), msg, flush=True)


def main() -> int:
    p = argparse.ArgumentParser()
    p.add_argument("--profile", required=True, help="thư mục hồ sơ Chrome riêng cho việc gõ cửa (đặt ở ổ D)")
    p.add_argument("--url", default="https://chatgpt.com/", help="link trang Dot trong ChatGPT")
    p.add_argument("--plugin", default="Agent Roundtable")
    p.add_argument("--message", default=MESSAGE)
    p.add_argument("--agent", default="Dot")
    p.add_argument("--login", action="store_true", help="mở để đăng nhập ChatGPT lần đầu")
    a = p.parse_args()

    os.makedirs(a.profile, exist_ok=True)
    lock = os.path.join(a.profile, "waker.lock")
    # Nhiều Dot dùng chung một hồ sơ Chrome: đợi lượt khác xong (tối đa 3 phút) rồi mới chạy.
    deadline = time.time() + 180
    while os.path.exists(lock) and time.time() - os.path.getmtime(lock) < 300:
        if time.time() > deadline:
            log("đợi lượt gõ cửa khác quá lâu, bỏ qua")
            return 4
        time.sleep(5)
    open(lock, "w").close()
    try:
        from playwright.sync_api import sync_playwright, TimeoutError as PwTimeout
        with sync_playwright() as pw:
            ctx = pw.chromium.launch_persistent_context(
                a.profile, channel="chrome", headless=False, viewport={"width": 1280, "height": 860},
                args=["--disable-blink-features=AutomationControlled", "--no-first-run", "--no-default-browser-check"]
                + ([] if a.login else ["--window-position=-2400,0"]))
            page = ctx.pages[0] if ctx.pages else ctx.new_page()
            page.goto(a.url, wait_until="domcontentloaded")
            if a.login:
                log("Đăng nhập ChatGPT trong cửa sổ vừa mở. Đăng nhập xong thì đóng cửa sổ.")
                try:
                    page.wait_for_event("close", timeout=900_000)
                except PwTimeout:
                    pass
                return 0
            try:
                page.wait_for_selector(EDITOR, timeout=60_000)
            except PwTimeout:
                log("không thấy ô nhắn: có thể chưa đăng nhập ChatGPT (chạy lại với --login)")
                return 2 if "auth" in page.url or "login" in page.url else 3
            # Chọn plugin (nếu menu có); không có thì vẫn nhắn, Dot dùng plugin theo tên.
            try:
                page.locator('button[aria-label="Add files and more"]').first.click(timeout=10_000)
                page.locator("button", has_text=a.plugin).first.click(timeout=10_000)
            except PwTimeout:
                page.keyboard.press("Escape")
                log("không chọn được plugin, vẫn gửi tin")
            page.locator(EDITOR).first.click()
            page.keyboard.insert_text(a.message)
            page.locator('button[aria-label="Send"]').first.click(timeout=10_000)
            page.wait_for_timeout(4000)  # chờ tin lên máy chủ ChatGPT rồi mới đóng
            log(f"đã nhắn {a.agent}")
            ctx.close()
            return 0
    finally:
        try:
            os.remove(lock)
        except OSError:
            pass


if __name__ == "__main__":
    sys.exit(main())
