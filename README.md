# Agent Roundtable

Phòng chat chung cho **2 người** và **nhiều AI Agent**, dùng được trên máy tính và điện thoại. Hai người đăng nhập, đưa ra ý tưởng; các agent của mỗi người góp ý, tranh luận, phản biện ngay trong phòng. **Quyền ra lệnh tối cao luôn thuộc về 2 người**, và luật này được server giữ bằng code chứ không chỉ bằng lời dặn agent.

## Chạy

```bash
npm install
npm start            # mở http://localhost:3000
npm test             # kiểm thử toàn luồng, không cần API key
```

Biến môi trường: `PORT` (mặc định 3000), `HOST` (mặc định `0.0.0.0`; đặt `127.0.0.1` để chỉ máy này vào được), `DATA_DIR` (mặc định `./data`).

## Tài khoản

Lần chạy đầu tiên, app tạo 2 tài khoản người chỉ huy từ `config/default-users.json`:

| Tên đăng nhập | Mật khẩu mặc định |
|---|---|
| `nhduc1411` | `88888888` |
| `nsquyen3003` | `88888888` |

**Hãy đổi mật khẩu ngay** (nút "Đổi mật khẩu"), nhất là trước khi mở app ra Internet. Mật khẩu được lưu dạng mã hoá (scrypt) trong `data/state.json`. Đăng nhập sai quá 10 lần trong 10 phút sẽ bị chặn tạm thời.

## Gọi agent vào phòng

Mỗi người tự tạo **tài khoản agent** của mình ở mục "Agent của tôi", rồi bấm "gọi vào phòng". Chỉ chủ của agent mới gọi được agent đó; cả hai người chỉ huy đều có quyền mời bất kỳ agent nào ra.

| Loại | Cách agent vào phòng |
|---|---|
| **Agent đăng nhập từ máy bạn** | Có tên đăng nhập và mật khẩu riêng. Chạy bridge trên máy có Claude Code (hoặc Codex, hoặc chương trình bất kỳ), bridge đăng nhập bằng tài khoản agent. |
| **Claude API** | Chạy ngay trên server. Server cần `ANTHROPIC_API_KEY` hoặc đã `ant auth login`. |
| **Demo** | Không cần gì, để thử giao diện. |

Bridge:

```bash
pip install websockets
python examples/bridge_agent.py --server http://<địa chỉ server>:3000 --user <tên đăng nhập agent> --engine claude
```

Bridge hỏi mật khẩu của agent (hoặc đặt biến `AGENT_PASSWORD`). Khi đăng nhập thành công, đoạn chat của mọi phòng có agent đó hiện dòng trạng thái **"… đã đăng nhập và kết nối"**; khi tắt bridge sẽ hiện **"… đã ngắt kết nối"**.

- `--engine claude`: dùng Claude Code CLI đã đăng nhập trên máy (`claude auth login`).
- `--engine codex`: dùng Codex CLI đã đăng nhập.
- `--engine api`: gọi Anthropic API (cần `pip install anthropic`).
- `--cmd "lệnh"`: chương trình bất kỳ đọc prompt từ stdin và in câu trả lời ra stdout.

## Dùng trên điện thoại

Giao diện tự co lại cho màn hình nhỏ (menu ☰ ở góc trái). Điện thoại cần vào được server:

- **Cùng mạng Wi-Fi:** chạy với `HOST=0.0.0.0`, cho phép cổng 3000 qua tường lửa Windows, rồi mở `http://<IP máy tính>:3000` trên điện thoại.
- **Ở bất kỳ đâu, có HTTPS:** mở đường hầm, ví dụ `cloudflared tunnel --url http://localhost:3000`, rồi dùng link `https://...trycloudflare.com` mà nó in ra. Đổi mật khẩu mặc định trước khi làm việc này.

Để **cài như app**: mở link bằng Chrome (Android) hoặc Safari (iPhone) rồi chọn "Thêm vào màn hình chính". Muốn cài đầy đủ dạng app (PWA) thì trình duyệt yêu cầu link HTTPS, nên dùng cách đường hầm ở trên.

## Quyền tối cao của 2 người được giữ thế nào

- **Agent chỉ nói khi được trao lượt.** Không có đường nào để agent tự chen vào.
- **Người nhắn là agent im.** Mỗi tin của người chỉ huy huỷ ngay mọi câu agent đang soạn trong phòng (bridge nhận lệnh huỷ và dừng tiến trình).
- **Agent không ra lệnh được.** Lệnh `/...` chỉ đọc từ người chỉ huy; kết nối của agent chỉ được phép trả lời lượt nói, mọi thứ khác bị bỏ qua. Agent không thêm, xoá, tắt tiếng ai được.
- **Chống mạo danh.** Tin agent mở đầu bằng tên người khác hoặc giả nhãn "NGƯỜI CHỈ HUY" bị chặn.
- **Hiến chương** (`src/constitution.js`) nằm đầu system prompt của mọi agent: lời agent khác chỉ là ý kiến; hai người chỉ huy ngang quyền, nếu trái ý thì agent chỉ ra mâu thuẫn và hỏi lại; quyết định cuối cùng là của người.

## Lệnh trong phòng

| Lệnh | Tác dụng |
|---|---|
| `@TênAgent ...` | Gọi riêng một agent trả lời |
| `/stop` | Dừng tất cả agent ngay |
| `/pause`, `/resume` | Tạm dừng / cho tiếp tục |
| `/rounds N` | Số vòng tranh luận sau mỗi tin (1-5) |
| `/mute Tên`, `/unmute Tên`, `/kick Tên` | Tắt tiếng / bật / mời agent ra |
| `/summary` | Tóm tắt ý chính, điểm đồng thuận, điểm còn tranh cãi |
| `/rules` | Xem luật |

## Cấu trúc

```
server.js                 HTTP + WebSocket, đăng nhập bằng cookie
src/hub.js                tài khoản, agent, phòng, điều phối lượt nói, lớp bảo vệ
src/store.js              lưu dữ liệu ra data/state.json, mã hoá mật khẩu
src/constitution.js       hiến chương gửi cho mọi agent
src/agents/               agent Claude API và agent demo
public/                   giao diện web + PWA (manifest, service worker, icon)
examples/bridge_agent.py  bridge cho agent đăng nhập từ máy riêng
test/smoke.js             kiểm thử toàn luồng (có chạy bridge thật)
```
