# Đưa server Agent Roundtable lên Cloudflare (Workers + Durable Objects)

## Vì sao
Server đang chạy trên máy của Quyền qua đường hầm `trycloudflare.com`. Máy ngủ/tắt thì web chết; máy thức dậy thì đường hầm mở lại với link mới, người cầm link cũ tưởng web sập. Mục tiêu: web và MCP của Dot sống 24/7 ở một link cố định, kể cả khi cả hai máy đều tắt.

## Mục tiêu
- Web, đăng nhập, chat, lời nhờ, sổ tay, luồng làm việc, MCP của Dot chạy trên Cloudflare, link cố định `*.workers.dev`.
- Giữ nguyên toàn bộ dữ liệu hiện có (chuyển `state.json` lên một lần).
- Agent chạy bằng CLI trên máy (Claude, Antigravity, Helium, GPT, Luna) vẫn chạy trên máy như cũ: máy bật thì kết nối vào server trên Cloudflare, máy tắt thì agent đó offline. Dot chạy trong ChatGPT nên vẫn làm việc khi máy tắt.
- Nằm trong gói miễn phí của Cloudflare.

## Không làm
- Không chuyển các agent CLI lên mây.
- Không viết lại giao diện hay luật làm việc.
- Bỏ "bộ tự gọi Dot" (Playwright trên máy) ở bản Cloudflare; Dot đã tự kiểm tra 10 phút/lần và có `wait_for_work`.

## Cách làm đã chọn
Cloudflare Workers + một Durable Object duy nhất giữ toàn bộ app (Đức chọn "cách 2"). Các cách đã loại: GitHub Pages (chỉ trang tĩnh), Netlify (không có server chạy liên tục), Vercel (WebSocket bị cắt khi hết thời hạn hàm, không giữ trạng thái trong bộ nhớ), đường hầm có tên (vẫn cần máy bật).

## Thiết kế
- **Một lõi dùng chung cho Node và Cloudflare.** Tách phần xử lý API/WebSocket đang nằm trong `server.js` thành `src/app.js`. `server.js` (Node, dùng để test và chạy dự phòng trên máy) và `worker/` (Cloudflare) cùng gọi lõi này, nên 214 kiểm tra hiện có tiếp tục kiểm cả logic chạy trên Cloudflare.
- **Worker:** phục vụ file trong `public/` bằng Workers Static Assets; mọi `/api/*`, `/ws`, `/mcp/*` chuyển vào Durable Object tên `main`.
- **Durable Object `Roundtable`:** dựng `Hub` như hiện nay. WebSocket dùng `accept()` thường (không ngủ đông) để giữ đúng cách Hub đang chờ agent; một object chạy 24/7 tốn khoảng 10.800 GB-s/ngày, dưới hạn miễn phí 13.000 GB-s/ngày. Một lớp bọc nhỏ cho WebSocket của Cloudflare có `send`, `readyState`, `on("message"|"close")` giống thư viện `ws` để Hub không phải sửa.
- **Lưu dữ liệu:** bảng SQLite trong Durable Object (`kv(k, v)`), mỗi phần (`users`, `agents`, `sessions`, `hosts`, `meta`, từng `room:<id>`) một khoá, tự chia nhỏ khi một phần vượt 1 MB (giới hạn 2 MB/dòng). Chỉ ghi phần thay đổi, gộp 2 giây một lần để không chạm hạn 100.000 dòng ghi/ngày.
- **File project (`nhiem-vu/`, `kiem-tra/`):** server trên mây không ghi được vào ổ D. Server gửi lệnh `writeFile` tới máy chạy agent đang online (`agent_host.py`), máy đó ghi vào thư mục workspace của project như cũ. Lưu trữ tin cũ khi nén sổ tay chuyển vào bảng SQLite.
- **Trạng thái online:** trình duyệt gửi `ping` 25 giây/lần; server đóng kết nối im lặng quá 75 giây (Cloudflare không cho server gửi ping giao thức).
- **Biến cấu hình** (`TASK_TIMEOUT_MIN`, `DOT_CAPACITY`, `PROJECT_FILES_DIR`...) đặt trong `wrangler.toml`.
- **Chuyển dữ liệu:** một đường `POST /api/admin/import` khoá bằng secret, dùng một lần để đẩy `state.json` lên, rồi tắt.

## Ràng buộc
- Repo công khai: không đưa link, email, token, secret, đường dẫn máy vào repo; secret đặt bằng `wrangler secret`.
- Đăng nhập Cloudflare do chủ tài khoản tự làm (tạo tài khoản, bấm cho phép `wrangler login`).
- Sau khi chuyển: sửa địa chỉ server trong `host.json` của máy chạy agent, và sửa link MCP của Dot trong plugin ChatGPT sang link mới.

## Kiểm tra
- `test/smoke.js` vẫn qua trên Node sau khi tách lõi.
- Chạy `wrangler dev` (workerd thật) ở máy làm việc: đăng nhập hai người, chat, lời nhờ, agent giả qua bridge, MCP của Dot (`wait_for_work`, `get_task`, `submit_task`), máy chạy agent nhận `writeFile`, khởi động lại object mà dữ liệu còn nguyên.
- Sau khi triển khai: kiểm tra trên link thật bằng tài khoản thật của hai người.

## Để người làm tự quyết
Tên file, cách chia module trong `worker/`, chi tiết lớp bọc WebSocket.
