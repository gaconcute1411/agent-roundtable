# Cloudflare Workers + Durable Objects Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Chạy server Agent Roundtable trên Cloudflare (một Durable Object) để web và MCP của Dot sống 24/7 ở link cố định, giữ nguyên dữ liệu.

**Architecture:** Tách lõi API/WebSocket khỏi `server.js` thành `src/app.js`, dùng chung cho Node (test, chạy dự phòng) và Durable Object `Roundtable` (`worker/`). Lưu trữ cắm được: `Store` (file) cho Node, `SqlStore` (SQLite của DO) cho Cloudflare. File project gửi xuống máy chạy agent qua WebSocket.

**Tech Stack:** Node 24, `ws`, Cloudflare Workers (`nodejs_compat`, Static Assets, SQLite Durable Objects), wrangler 4, Python `agent_host.py`.

**Spec:** `docs/superpowers/specs/2026-12-19-cloudflare-design.md`

## Global Constraints
- Repo công khai: không ghi link, email, token, secret, đường dẫn máy thật vào repo; secret qua `wrangler secret put`.
- Gói Workers Free: 100.000 yêu cầu/ngày (cả tài khoản), DO 13.000 GB-s/ngày, 100.000 dòng ghi/ngày, mỗi dòng SQLite ≤ 2 MB.
- WebSocket trong DO dùng `accept()` thường (không ngủ đông).
- `test/smoke.js` phải qua sau mỗi task.
- Đã thử trên workerd: `scryptSync`, `randomBytes`, `timingSafeEqual`, `Buffer`, `process.env` (từ `[vars]`), `node:path`, `node:fs` (chỉ /tmp, mất khi khởi động lại), `WebSocketPair` có `readyState`; `child_process.spawn` báo lỗi khi gọi.

## Review Focus
1. Object khởi động lại (deploy, Cloudflare dời máy): dữ liệu còn nguyên, tác vụ đang chạy về hàng chờ, trình duyệt và bridge tự nối lại.
2. Một phần dữ liệu (một project) lớn hơn 1 MB: vẫn lưu và đọc lại đúng.
3. Không máy chạy agent nào online khi cần ghi file project: không lỗi, chỉ bỏ qua (nội dung vẫn có trong `get_task`).
4. Trình duyệt điện thoại ngủ: sau ≤ 75 giây bị coi là offline trên Cloudflare.
5. Đường import dữ liệu: sai secret hoặc không có secret thì từ chối.

---

### Task 1: Tách lõi `src/app.js`
**Files:** Create `src/app.js`; Modify `server.js`.
**Interfaces — Produces:**
- `createApp({ hub, store })` → `{ api(req): Promise<{status, body, headers?}>, socket(sock, {url, cookie}), mcp(token, method, text): Promise<{status, body}> }`
- `req = { method, path, headers (chữ thường), body (object|null), ip, secure }`
- `sock` có `send(str)`, `readyState`, `close(code, reason)`, `on("message"|"close", fn)` (như thư viện `ws`).
- [ ] Chuyển nguyên logic `/api/login`, `/api/agent/login`, `/api/host/pair`, `/api/logout`, `/api/me`, chống dò mật khẩu, cookie, `/mcp/<token>` và switch tin WebSocket vào `app.js`; `server.js` chỉ còn đọc body, phục vụ file tĩnh, heartbeat ping, gọi `app`.
- [ ] Thêm tin `{type:"ping"}` từ trình duyệt: server ghi `viewer.lastSeen`, trả `{type:"pong"}`.
- [ ] `node test/smoke.js` → "Tất cả kiểm tra đều qua". Commit.

### Task 2: Lưu trữ và file cắm được
**Files:** Modify `src/store.js`, `src/files.js`, `src/hub.js`, `src/mcp.js`, `src/hosts.js`, `examples/agent_host.py`; Create `worker/sql-store.js`.
**Interfaces — Produces:**
- `store.archive(roomId, lines: string[])` (Node: ghi `data/archive/<id>.jsonl`; Sql: bảng `archive`).
- `setFileSink(fn(room, dirName, rel, content))` trong `files.js`; mặc định ghi ổ đĩa khi có `PROJECT_FILES_DIR`.
- `hub.hosts.sendFile(dirName, rel, content)` → gửi `{type:"writeFile", dir, rel, content}` tới mọi máy chạy agent online; trả số máy đã gửi.
- `t.files: string[]` — danh sách file đã ghi cho nhiệm vụ (mcp dùng thay `fs.readdirSync`).
- `SqlStore(sql)`: `.data`, `.save()` (gộp 2 giây), `.flush()` (chỉ ghi phần đổi, chia khúc 1 MB), `.archive()`.
- [ ] Test (smoke): `writeProjectFile` ghi vào `t.files`; `get_task` liệt kê báo cáo từ `t.files`; máy chạy agent giả nhận `writeFile` khi đặt sink gửi qua hosts.
- [ ] `agent_host.py`: nhận `writeFile`, ghi `<dir>/workspaces/<dir>/<rel>`, chặn `..` và đường tuyệt đối.
- [ ] smoke qua. Commit.

### Task 3: Durable Object và Worker
**Files:** Create `worker/index.js`, `worker/roundtable.js`, `worker/cf-socket.js`, `wrangler.toml`.
- [ ] `index.js`: `/api/*`, `/ws`, `/mcp/*` → DO `main`; còn lại do Static Assets (`public/`).
- [ ] `roundtable.js`: dựng `SqlStore`, `Hub`, `createApp`; sink file → `hub.hosts.sendFile`; `setInterval` 30 giây đóng kết nối trình duyệt im lặng > 75 giây; `POST /api/admin/import` (header `x-import-secret` = `env.IMPORT_SECRET`, không có secret thì 404) ghi đè dữ liệu rồi dựng lại Hub.
- [ ] `cf-socket.js`: bọc WebSocket của Cloudflare thành giao diện `sock`.
- [ ] Commit.

### Task 4: Kiểm thử trên workerd
**Files:** Create `test/worker-e2e.py`.
- [ ] `wrangler dev --persist-to` + Playwright: hai người đăng nhập, chat, lời nhờ, agent giả qua bridge trả lời, MCP `tools/list` 9 công cụ và `wait_for_work`, máy chạy agent giả nhận `writeFile`, import dữ liệu (sai secret bị từ chối), dừng rồi chạy lại `wrangler dev` → dữ liệu còn, một project > 1 MB đọc lại đúng.
- [ ] Commit.

### Task 5: Đưa lên Cloudflare (cần chủ tài khoản)
- [ ] Trên máy: `wrangler login` (chủ tài khoản bấm cho phép), `wrangler deploy`, `wrangler secret put IMPORT_SECRET`.
- [ ] Import `state.json`, kiểm tra trên link thật, xoá secret import.
- [ ] Đổi địa chỉ server của máy chạy agent sang link mới, khởi động lại; tắt server cục bộ, đường hầm và tác vụ "giữ app luôn chạy".
- [ ] Đổi link MCP của Dot trong plugin ChatGPT (hỏi chủ tài khoản trước).
