# CLI giả cho bài test đăng nhập: "login" in link + đợi mã như claude auth login; "run" trả lời prompt.
import os
import sys

home = os.environ.get("FAKE_HOME", "")
creds = os.path.join(home, "creds.txt")
if sys.argv[1] == "login":
    print("Mo link sau de dang nhap: https://login.example.test/oauth/authorize?client=fake&state=xyz")
    code = input("Paste code here if prompted > ").strip()
    if code != "ABC123":
        print("Sai ma")
        sys.exit(1)
    with open(creds, "w") as f:
        f.write("ok")
    print("Login successful")
else:
    prompt = sys.stdin.read()
    if not os.path.exists(creds):
        print("chua dang nhap", file=sys.stderr)
        sys.exit(2)
    print(f"(fake-cli) xin chao tu {os.path.basename(home)}")
