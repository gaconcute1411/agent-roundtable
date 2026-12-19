# Trưởng nhóm giả cho test trên Cloudflare: lượt phân việc thì giao 1 việc cho Dot, lượt duyệt thì duyệt, còn lại nói 1 câu.
import sys
prompt = sys.stdin.read()
if "PHÂN VIỆC" in prompt:
    print("Chia việc.\n[TASK @Dot2] Viết khẩu hiệu\nViết 1 khẩu hiệu cho app.\n[/TASK]")
elif "DUYỆT" in prompt:
    print("[DUYỆT] Ổn.")
else:
    print("(fake-leader) Mình đồng ý, làm gọn trước.")
