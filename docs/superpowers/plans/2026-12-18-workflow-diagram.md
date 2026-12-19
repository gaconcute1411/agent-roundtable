# Sơ đồ workflow + chia việc theo máy — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Mỗi nhiệm vụ chạy Claude chỉ đạo → GPT làm → Antigravity kiểm tra → Claude duyệt & sửa cuối, chỉ dùng agent của người đã "cho mượn" trong project, và tab Luồng làm việc hiển thị thành sơ đồ.

**Architecture:** Thêm trạng thái `check` và nhật ký `t.steps[]` vào bộ điều phối sẵn có trong `src/hub.js`; một hàm `usable(room, agent)` quyết định agent nào được dùng; client vẽ sơ đồ từ `room.tasks` (đã gửi trong globalState) mở rộng thêm `steps`.

**Tech Stack:** Node 18+ (ESM, ws), JS thuần phía client, test bằng `node test/smoke.js`.

**Spec:** `docs/superpowers/specs/2026-12-18-workflow-diagram-design.md`

## Global Constraints
- Kiểm tra lại tối đa `MAX_REVISIONS` (= 2) lần, chung cho cả Antigravity báo lỗi và Claude `[SỬA]`.
- Thẻ: Antigravity `[ĐẠT]` / `[LỖI]`; Claude `[DUYỆT]`, `[SỬA]`, `[BẢN CUỐI]…[/BẢN CUỐI]`.
- Mặc định cho mượn: người tạo project = bật; người khác = tắt; project không có người tạo = cả hai bật.
- Chữ giao diện tiếng Việt; chạy được trên điện thoại 390px; không thêm thư viện.

## Review Focus
1. Không có Antigravity dùng được → bước kiểm tra bị bỏ qua, nhiệm vụ không kẹt ở `check`.
2. Người kia tắt "cho mượn" giữa lúc agent của họ đang làm → việc đang chạy làm xong, việc sau chuyển sang agent bên mình.
3. Server khởi động lại khi nhiệm vụ đang ở `check` → đưa về `pending` như `running` (làm lại cho an toàn), không kẹt.
4. Tag @ agent của người chưa cho mượn → báo rõ, không gọi agent.
5. Claude trả `[BẢN CUỐI]` mà không có `[DUYỆT]` → vẫn coi là duyệt với bản cuối.

---

### Task 1: Quyền dùng agent theo "cho mượn"

**Files:** Modify `src/hub.js`, `server.js`, `test/smoke.js`

**Interfaces:**
- Produces: `hub.shareOf(room, owner) -> boolean`; `hub.usable(room, agent) -> boolean` (shareOf của chủ agent; agent `shared` luôn true); `hub.setShare(user, roomId, on)`; message WS `{type:"setShare", roomId, on}`; globalState room thêm `share: {[username]: boolean}` (đã tính mặc định) và `createdBy`.

- [ ] Step 1: Test trong `test/smoke.js`, phần v0.3: trước `/assign`, thêm `send(quyen,{type:"setShare",roomId:P1,on:true})`; sau đó kiểm `room().share.nsquyen3003 === true && room().share.nhduc1411 === true`. Trong P2 (Quyền tạo, có GPT-BSN1 của Đức): trước tag, kiểm tag `@GPT-BSN1` khi Đức chưa cho mượn → system message chứa `"chưa cho mượn"` và GPT không nhận lượt; rồi `send(duc,{type:"setShare",roomId:P2,on:true})` và tag lại → GPT trả lời.
- [ ] Step 2: Chạy `node test/smoke.js` → các kiểm mới FAIL.
- [ ] Step 3: Cài `shareOf/usable/setShare`; dùng `usable` trong `activeAgents`, `leaderFor`, `pickWorker`, `dispatch`, xử lý tag ở `onHumanSay` (tin: `"${owner} chưa cho mượn ${agent} trong project này."`), `callLeader` (lỗi cùng câu). `setShare` ghi `room.share[user.username]`, system message `"${user.displayName} ${on?"cho mượn":"ngừng cho mượn"} agent trong project này."`, `pumpAll()`.
- [ ] Step 4: `leaderFor`: sắp xếp ứng viên `(owner === room.createdBy ? 0 : 1, tier)`. `pickWorker`: ưu tiên `canWork && !busy`, rồi ít nhiệm vụ trong chu kỳ hơn (`cycleTasks(room).filter(t=>t.agentId===a.id).length`), rồi `tier`.
- [ ] Step 5: Chạy test → PASS toàn bộ. Commit.

### Task 2: Bước Antigravity kiểm tra + Claude sửa cuối + nhật ký bước

**Files:** Modify `src/workflow.js`, `src/hub.js`, `test/smoke.js`

**Interfaces:**
- Consumes: `usable(room, agent)`.
- Produces: `STATUS_VI.check = "Antigravity kiểm tra"`; `INSTRUCTIONS.check(t, workerName)`; `parseCheck(text) -> {ok:boolean, issues:string}`; `parseReview(text)` trả thêm `final:string|null`; task có `steps: [{stage:"plan"|"work"|"check"|"review", agentId, agentName, ownerName, verdict:"ok"|"fix"|"fail"|"skip"|"final", text, ts}]`, `checkerId`; globalState task thêm `steps` (text cắt 4000 ký tự), `checkerId`, `fixedBy`.

- [ ] Step 1: Test mới "SƠ ĐỒ WORKFLOW" cuối phần workflow: project do Quyền tạo gồm Claude-PRO2, Antigravity-PRO2, GPT-BSN1, GPT-BSN2 (Đức cho mượn). Agent giả: Claude-PRO2 plan 2 task `@GPT`; Antigravity trả `[LỖI] thiếu tiêu đề` lần đầu cho task 1, `[ĐẠT]` sau đó; Claude review task 1 trả `[BẢN CUỐI]Bản đã sửa[/BẢN CUỐI][DUYỆT]`, task 2 `[DUYỆT]`. Kiểm:
  - hai task giao cho 2 GPT khác nhau (chia hai bên);
  - task 1 `steps` stage theo thứ tự `plan, work, check(fix), work, check(ok), review(final)`; `result === "Bản đã sửa"`; `fixedBy === "Claude-PRO2"`;
  - lượt `check` gửi mode `"check"` tới Antigravity, instruction chứa kết quả GPT;
  - ngắt GPT-BSN1 (đóng ws) rồi giao thêm việc → mọi việc mới sang GPT-BSN2.
  - P1 cũ (không có Antigravity): `steps` có `check` verdict `skip`.
- [ ] Step 2: Chạy → FAIL.
- [ ] Step 3: `workflow.js`: `INSTRUCTIONS.check` (đọc prompt + kết quả, trả `[ĐẠT]` hoặc `[LỖI]` + danh sách lỗi cụ thể); `INSTRUCTIONS.review` thêm: lỗi nhỏ thì tự sửa, viết bản hoàn chỉnh trong `[BẢN CUỐI]…[/BẢN CUỐI]` rồi `[DUYỆT]`; lỗi lớn `[SỬA]`. `parseCheck`: ok khi có `[ĐẠT]`/`[DAT]` và không có `[LỖI]`/`[LOI]`. `parseReview`: `final` lấy giữa `[BẢN CUỐI]` và `[/BẢN CUỐI]` (chấp nhận không dấu); có `final` thì `approved = true`.
- [ ] Step 4: `hub.js`: `runTask` xong → `status = "check"`, push step work. `pump`: task `check` → `checkTask(room, t)`; chọn `pickChecker(room)` = agent `family==="antigravity"`, usable, canWork, không busy; không có → push step `check/skip`, `status="review"`. `checkTask`: ask mode `"check"`, push step; `[LỖI]` và `revisions < MAX_REVISIONS` → `revisions++`, `feedback = "Antigravity kiểm tra: "+issues`, `pending`; còn lại → `review`. `reviewTask`: push step review (`final` → verdict `final`, đặt `t.result=final`, `t.fixedBy=leader.name`). `leaderTurn`: mỗi task tạo ra có `steps:[{stage:"plan", agent leader, verdict:"ok", text: tiêu đề + prompt}]`. `recoverRoom`: `check` → `pending`. Antigravity bận kiểm tra không nhận làm trưởng nhóm cùng lúc (dùng `busy`).
- [ ] Step 5: Chạy test → PASS. Commit.

### Task 3: Giao diện sơ đồ + công tắc cho mượn

**Files:** Modify `public/index.html`, `public/app.js`, `public/style.css`, `public/sw.js` (cache v11)

**Interfaces:**
- Consumes: `room.share`, `room.createdBy`, task `steps/status/agentId/checkerId/fixedBy`, `S.agents`.
- Produces: không.

- [ ] Step 1: Tab "Luồng làm việc": thay `#taskList` bằng `#flow`: mỗi task một thẻ: tiêu đề, 4 ô `Kế hoạch · Làm · Kiểm tra · Duyệt & sửa` nối `→`; mỗi ô ghi agent + chủ (Đức/Quyền); trạng thái ô: `done ✓`, `active ●` (nhấp nháy), `wait ○`, `skip –`, `fail ✕`; dưới thẻ danh sách lượt từ `steps` (ví dụ "Lượt 2 · Antigravity-PRO2 báo lỗi → GPT-BSN1 làm lại"); bấm ô/lượt mở nguyên văn. Nút nhỏ "xem dạng tin nhắn" bật/tắt danh sách tin work cũ.
- [ ] Step 2: Thanh trên của project: hai chip "Đức: cho mượn ✓/✕ · online/offline", "Quyền: …"; chip của mình bấm được để bật/tắt (`setShare`).
- [ ] Step 3: Kiểm bằng playwright (390px và 1280px, tối/sáng): tạo dữ liệu demo bằng agent demo, chụp màn hình, không lỗi JS. Commit.

### Task 4: Triển khai và chạy thật
- [ ] Sao lưu `data/state.json`, chép file lên máy, khởi động lại server + máy chạy agent, mở link kiểm sơ đồ hiện đúng với dữ liệu thật, báo lại.
