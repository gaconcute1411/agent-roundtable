# Agent giả cho bài test: đọc prompt từ stdin, trả lời một câu cố định.
import sys
prompt = sys.stdin.read()
assert "HIẾN CHƯƠNG" in prompt
print("(fake) Mình đề xuất đo chi phí trước khi làm.")
