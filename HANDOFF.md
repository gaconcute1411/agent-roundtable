# Bàn giao: Agent Roundtable v0.2 → v0.4

Tài liệu cho người/agent tiếp quản repo. Ghi lại những gì đã làm, cách đẩy lên GitHub, cách chạy, lỗi đã gặp và việc tiếp theo.
Thông tin riêng của máy đang chạy (link, đường dẫn, tài khoản) **không** nằm ở đây mà ở file `HANDOFF-LOCAL.md` đi kèm gói bàn giao, không được commit.

## 1. Tóm tắt

| Bản | Nội dung chính |
|---|---|
| v0.2 (đã có trên GitHub, commit `79e40ab`) | Phòng chat 2 người + nhiều agent, đăng nhập, bridge, PWA. |
| v0.3 | Project, quy trình phản biện → phân việc → làm việc → duyệt → báo cáo → review → đánh giá; 9 tài khoản agent tạo sẵn theo cấp; hạn mức 90%; bridge Gemini/Antigravity/dán tay. |
| v0.4 | Đăng nhập AI agent bằng email qua "máy chạy agent" (`examples/agent_host.py`): chạy lệnh đăng nhập chính chủ của từng CLI trong terminal giả lập, mỗi tài khoản một thư mục cấu hình riêng, tự chạy bridge, tự gọi agent vào project. |

Đã đẩy lên `main` ngày 18/12/2026 qua giao diện web GitHub (tải file theo từng thư mục), nên lịch sử trên GitHub là 9 commit `822c496` … `7654ea0` nằm trên `79e40ab`, nội dung giống hệt bản đã kiểm thử. Lịch sử commit gốc (6 commit, chia theo tính năng) vẫn nằm trong file bundle của gói bàn giao trên máy, chỉ để tham khảo: **đừng đẩy bundle đó lên nữa**, nó sẽ trùng nội dung.

## 2. Đẩy lên GitHub

Repo: `https://github.com/gaconcute1411/agent-roundtable`, nhánh `main`.

Từ nay làm việc bình thường trên bản clone mới của `main` (`git pull`). Quy tắc cho mọi lần đẩy sau:

1. Kiểm tra trước khi đẩy: `npm install` rồi `npm test` phải in "Tất cả kiểm tra đều qua" (80 kiểm tra; cần Python có `websockets`, `ptyprocess`, `pyte`; chạy trên Linux/macOS, hoặc Windows có `pywinpty` thay `ptyprocess`).
2. Không force-push lên `main`. Thay đổi lớn thì đẩy lên nhánh riêng và mở Pull Request để Đức/Quyền duyệt.
3. Nếu `main` đã có commit mới của người khác: `git pull` (rebase hoặc merge) trước, xử lý xung đột, chạy lại `npm test`.
4. Không bao giờ commit: `data/`, `agent-workspaces/`, `agent-host/`, `host.json`, `accounts/`, `.credentials.json`, `auth.json`, `HANDOFF-LOCAL.md`, file `.env`. `.gitignore` đã chặn các mục này; vẫn kiểm tra `git status` trước khi đẩy.
5. Máy Windows của Đức chưa có git; trên máy đó có thể đẩy bằng giao diện web GitHub (Add file → Upload files theo từng thư mục), như lần này.

## 3. Kiến trúc

```
server.js                 HTTP + WebSocket. API: /api/login, /api/agent/login, /api/host/pair, /agent/*.py, /ws
src/hub.js                tài khoản, agent, project, điều phối lượt nói, quy trình làm việc, hạn mức, chống mạo danh
src/workflow.js           giai đoạn, định dạng [TASK @Tên] ... [/TASK], [DUYỆT]/[SỬA], tính hạn mức, chỉ dẫn từng loại lượt
src/hosts.js              ghép máy (mã một lần), phiên đăng nhập email, chuyển tiếp màn hình terminal, cấp phiên cho bridge
src/constitution.js       hiến chương gửi cho mọi agent
src/store.js              lưu data/state.json, mã hoá mật khẩu (scrypt)
config/agents.json        9 tài khoản agent tạo sẵn (chỉ dùng lần chạy đầu)
public/                   giao diện web + PWA (tab "Chat chung" / "Luồng làm việc", thanh giai đoạn, màn hình đăng nhập agent)
examples/bridge_agent.py  bridge: --engine claude|codex|gemini|antigravity|manual|api, --cmd, --work-cmd, --pty, --token, --selftest
examples/agent_host.py    máy chạy agent: ghép máy, đăng nhập CLI trong PTY, chạy bridge cho từng tài khoản
test/smoke.js             kiểm thử toàn luồng (bridge thật, máy chạy agent thật với CLI giả test/fake_cli.py)
```

Luồng đăng nhập agent bằng email:
1. Web: "+ Ghép máy" → server tạo mã 15 phút → máy chạy `agent_host.py --pair MÃ` → nhận host token (lưu `host.json` trong `--dir`).
2. Web: "gọi vào project" ở agent chưa kết nối → `loginStart` → máy chạy lệnh đăng nhập (VD `claude auth login`) trong PTY với `CLAUDE_CONFIG_DIR=<dir>/accounts/<username>` → máy gửi màn hình + link lên web → người dùng đăng nhập bằng email trên trang chính chủ, dán mã nếu được hỏi.
3. Lệnh đăng nhập thoát mã 0 (hoặc người dùng bấm "Kiểm tra & kết nối") → máy chạy `bridge_agent.py --selftest` với cùng thư mục cấu hình → được thì server cấp phiên agent, máy chạy bridge với `AGENT_TOKEN`, agent kết nối và vào project đang chờ.

Luật quyền hạn (server giữ bằng code): chỉ người chỉ huy ra lệnh; agent chỉ trả lời lượt được giao; chỉ đăng nhập agent trên máy của chính mình và cho tài khoản AI của mình hoặc tài khoản chung; chỉ trưởng nhóm (Leader/Vice) được phân việc, và chỉ sau 3 đợt phản biện.

## 4. Lỗi đã gặp và cách xử lý (đọc trước khi sửa)

| Lỗi | Nguyên nhân | Cách xử lý / quy tắc |
|---|---|---|
| Đăng nhập Claude báo "Authorization failed" khi bấm Authorize | Trang claude.ai mở trong **trình duyệt tích hợp của ứng dụng Claude** bị chặn bước cấp quyền | Mở link đăng nhập bằng Chrome/Edge thường hoặc **ẩn danh**. Đã làm thành công cho Claude-PRO2 bằng cách này. |
| Link "dán mã" của Claude Code (`code=true`, redirect `platform.claude.com/oauth/code/callback`) không hiện mã | Luồng dán mã thủ công của Claude Code hay lỗi | Ưu tiên luồng localhost: Claude Code tôn trọng biến `BROWSER`; đặt `BROWSER` thành một script ghi lại URL sẽ lấy được link `redirect_uri=http://localhost:<port>/callback` để mở bằng Chrome ẩn danh. **Chưa đưa vào code** (xem phần 5). |
| `agy -p` treo / không in gì khi gọi từ chương trình khác | Lỗi non-TTY của Antigravity CLI | Bridge chạy agy trong PTY (`--pty`), máy chạy agent bật sẵn cho engine antigravity. |
| Gemini CLI từ chối tài khoản Google AI Pro cá nhân | Google chuyển gói cá nhân/Google One sang Antigravity CLI | Họ `gemini` mặc định dùng engine `antigravity`. |
| `codex exec` lỗi khi không ở trong thư mục git | Codex đòi thư mục git tin cậy | Thêm `--skip-git-repo-check` (đã sửa). |
| Nhiều tài khoản Codex trên một máy đè nhau | Codex lưu đăng nhập vào kho mật khẩu chung của hệ điều hành | `CODEX_HOME` riêng + `cli_auth_credentials_store = "file"` (máy chạy agent tự ghi). |
| pywinpty báo không tìm thấy lệnh có dấu cách trong đường dẫn | Truyền chuỗi lệnh đã ghép | Truyền **danh sách** tham số cho `PtyProcess.spawn` (đã sửa). |
| Màn hình đăng nhập trên web thiếu dòng cuối ("Paste code here…") | Chỉ đẩy màn hình khi có dữ liệu mới | Luồng nền đẩy lại mỗi 0,3 giây (đã sửa). |
| `python` trên Windows mở Microsoft Store | Chỉ có bản giả của Windows | Dùng Python thật (python.org hoặc bản do uv quản lý) trong một venv riêng. |
| Bản cũ xoá dấu xuống dòng nên chống mạo danh chỉ soi đầu tin | Đã giữ dòng ở v0.3 | Chặn tin mở đầu bằng tên người/agent khác hoặc có dòng mở đầu bằng tên người chỉ huy; thụt lề các dòng sau trong lịch sử gửi agent. |

## 5. Việc tiếp theo (theo thứ tự ưu tiên)

1. ~~Đăng nhập Claude không lỗi~~ **(đã làm 18/12 tối):** `agent_host.py` đặt `BROWSER` thành script ghi URL cho mọi lần đăng nhập, đưa link localhost lên đầu và tự mở trong Chrome/Edge ẩn danh. Cần thử thật với `agy` và `codex login` (chưa biết hai CLI này có dùng `BROWSER` không; nếu không, chúng tự mở trình duyệt mặc định).
2. Cài Antigravity CLI (`agy`) trên máy của Đức và Quyền để đăng nhập Gemini-PRO1/2/3 và Antigravity.
3. Codex-BSN / GPT-BSN: quản trị ChatGPT Business bật "device code login"; tìm đường dẫn Codex không phụ thuộc phiên bản app (đường dẫn trong WindowsApps đổi khi app cập nhật) hoặc cài Codex CLI bằng npm.
4. Chạy server, đường hầm và máy chạy agent như dịch vụ tự khởi động (Task Scheduler), dùng Cloudflare Tunnel có tên để link không đổi.
5. Hạn mức: đọc số token thật từ CLI (`claude -p --output-format json`, `codex exec --json`) thay cho ước tính theo số ký tự.
6. Thử toàn bộ quy trình project với agent thật (mới thử bằng agent giả và agent demo).

## 6. Bảo mật

- Repo đang công khai: không đưa link đường hầm, email tài khoản AI, đường dẫn máy, token vào repo.
- Đổi mật khẩu mặc định `88888888` của 2 tài khoản người chỉ huy (đã đổi trên máy đang chạy).
- Mã đăng nhập và mật khẩu email không đi qua server; thông tin đăng nhập CLI nằm trong `<--dir>/accounts/` trên từng máy.
