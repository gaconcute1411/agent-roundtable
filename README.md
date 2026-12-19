# Agent Roundtable v0.4

> Tiếp quản dự án: đọc [HANDOFF.md](HANDOFF.md) trước (đã làm gì, cách đẩy lên GitHub, lỗi đã gặp, việc tiếp theo).

Đức và Quyền cùng làm project với nhiều AI Agent, trên máy tính và điện thoại. Agent tranh luận và phản biện; trưởng nhóm (Claude hoặc Antigravity) phân việc; agent thực thi (ChatGPT, Codex, Gemini, Dot) làm việc ở một luồng riêng; trưởng nhóm duyệt rồi báo cáo; Đức và Quyền review. **Quyền ra lệnh tối cao luôn thuộc về 2 người**, và server giữ luật này bằng code chứ không chỉ bằng lời dặn agent.

## Chạy

```bash
npm install
npm start            # mở http://localhost:3000
npm test             # kiểm thử toàn quy trình, không cần API key
```

Biến môi trường: `PORT` (mặc định 3000), `HOST` (mặc định `0.0.0.0`), `DATA_DIR` (mặc định `./data`; trên Windows nên đặt ở ổ D, VD `set DATA_DIR=D:\AgentRoundtable\data`), `TASK_TIMEOUT_MIN` (thời gian tối đa cho một nhiệm vụ, mặc định 30 phút).

Cập nhật từ v0.2: dữ liệu cũ (`data/state.json`) được giữ nguyên. Phòng cũ thành project, agent cũ có vai "Thực thi" và vẫn đăng nhập bằng mật khẩu cũ.

## Quy trình một project

```
Thảo luận ──(đủ 3 đợt phản biện)──> /assign Claude-PRO1 ──> Phân việc
    ▲                                                            │
    │                                                            ▼
/discuss                                          Làm việc (tab "Luồng làm việc")
    │                                             agent thực thi làm → trưởng nhóm duyệt
    │                                             [DUYỆT] xong, [SỬA] làm lại (tối đa 2 lần)
    │                                                            │
Review <── trưởng nhóm báo cáo vào chat chung <──(mọi nhiệm vụ xong)
  │  Đức/Quyền góp ý, hỏi → GPT/Codex/Gemini trả lời
  └─> /evaluate Claude-PRO1 → trưởng nhóm đánh giá; nếu cần cải thiện thì giao việc mới (quay lại Làm việc)
```

1. **Thảo luận.** Nhắn ý tưởng vào chat chung. Mỗi tin chạy 3 đợt phản biện (chỉnh ở "Số vòng tranh luận"). Trưởng nhóm nói cuối mỗi đợt để tổng hợp. Thanh trên cùng hiện "phản biện 2/3".
2. **Phân việc.** Chỉ khi đủ 3 đợt, nút "Phân việc" mới mở (hoặc gõ `/assign Tên`). Chỉ agent vai Leader/Vice Leader được gọi. Trưởng nhóm viết kế hoạch và các nhiệm vụ theo định dạng `[TASK @Tên] ... [/TASK]`. Server kiểm tra từng nhiệm vụ: bỏ nhiệm vụ giao cho trưởng nhóm hay cho agent không có trong project. Trưởng nhóm có thể viết tên chung (`@Gemini`, `@GPT`, `@Codex`) để server tự chọn tài khoản còn rảnh và còn hạn mức, không phân biệt của Đức hay của Quyền.
3. **Làm việc.** Mỗi agent làm một nhiệm vụ một lúc, trong thư mục riêng của project trên máy chạy bridge. Kết quả và lời duyệt nằm ở tab "Luồng làm việc", không làm rối chat chung. Nếu tài khoản được giao ngắt kết nối hoặc chạm 90% hạn mức, nhiệm vụ tự chuyển sang tài khoản cùng họ (VD Gemini-PRO1 → Gemini-PRO2). Không còn tài khoản nào thì nhiệm vụ chờ, và luồng làm việc báo rõ lý do.
4. **Báo cáo.** Xong hết nhiệm vụ, trưởng nhóm viết báo cáo vào chat chung. Báo cáo được lưu vào bộ nhớ của project.
5. **Review.** Đức/Quyền góp ý hoặc hỏi ngay trong chat. GPT, Codex, Gemini (ưu tiên agent đã làm việc trong chu kỳ) trả lời bằng phần hạn mức dự phòng. Trưởng nhóm và Dot không trả lời ở bước này.
6. **Đánh giá và cải thiện.** Nút "Đánh giá & cải thiện" (hoặc `/evaluate Tên`). Nếu trưởng nhóm giao thêm việc, project sang chu kỳ mới. "Chủ đề mới" (`/discuss`) quay về thảo luận và đếm lại 3 đợt.

**Dot** có vai "Đang thử". Trưởng nhóm được dặn giao cho Dot việc nhỏ, dễ kiểm tra. Kết quả từng lần của mọi agent (đạt / phải sửa / không đạt) được ghi lại và đưa vào prompt của trưởng nhóm, để lần sau giao việc phù hợp hơn. Luật này áp dụng cho cả 4 tài khoản ra lệnh (Claude-PRO1, Claude-PRO2, Antigravity-PRO1, Antigravity-PRO2).

**Trưởng nhóm dự phòng.** Nếu trưởng nhóm đang làm ngắt kết nối hoặc chạm 90% hạn mức, vai trưởng nhóm tự chuyển theo thứ bậc: Claude-PRO1 → Claude-PRO2 → Antigravity-PRO1 → Antigravity-PRO2 (chỉ tính những ai có trong project). Muốn Antigravity không tham gia tranh luận thì `/mute Antigravity-PRO1` (vẫn gọi `/assign Antigravity-PRO1` được).

**Mỗi người một bộ agent.** Không còn agent dùng chung: số 1 là của Đức, số 2 là của Quyền (Claude-PRO1/2, Antigravity-PRO1/2, GPT-BSN1/2, Codex-BSN1/2, Dot1/2; Gemini-PRO1 của Đức, PRO2/PRO3 của Quyền). Dữ liệu bản cũ tự tách khi server khởi động: agent dùng chung cũ thành của Quyền (giữ project và đăng nhập), Đức có agent mới cùng loại trong các project đó. Antigravity CLI lưu đăng nhập chung cho cả máy, nên Antigravity/Gemini của mỗi người phải chạy trên máy (hoặc tài khoản Windows) riêng.

## Tag agent bằng @ và sổ tay nhật ký

- Gõ `@` trong ô chat để hiện bảng chọn agent của project (chấm xanh = đang kết nối, kèm vai trò và % hạn mức), gõ tiếp vài chữ để lọc (không phân biệt dấu), chọn bằng ↑ ↓ + Enter hoặc chạm. Agent được tag phải đọc bối cảnh trước khi trả lời: sổ tay, bộ nhớ project, bảng nhiệm vụ, luồng làm việc gần đây và chat chung. Tag agent chưa kết nối hoặc chưa vào project thì app báo rõ.
- **Tự nén ngữ cảnh:** khi lịch sử một project vượt khoảng **350k token** (đổi bằng biến `COMPACT_TOKENS`), các tin cũ được một agent còn hạn mức tóm tắt thành một mục trong tab **Sổ tay** (không có agent thì app tự rút gọn), tin gốc được cất nguyên văn vào `data/archive/<project>.jsonl`. Sau khi nén, ngữ cảnh còn khoảng 35% ngưỡng; agent đọc sổ tay thay cho phần đã nén. Bấm "Nén ngay" hoặc gõ `/compact` để nén thủ công. Thanh giai đoạn hiện "ngữ cảnh ~Xk/350k".

## Hạn mức

- Mỗi agent có hạn mức ước tính (token mỗi 5 giờ, chỉnh bằng nút "hạn mức"). Server cộng dồn token ước tính từ độ dài prompt và câu trả lời. **Đây chỉ là ước tính**: agent dùng công cụ (đọc file, chạy lệnh) tốn nhiều hơn số server đếm được. Con số thật xem ở trang quản lý của từng dịch vụ, rồi bấm "% thật" hoặc gõ `/usage GPT-BSN1 85` để cập nhật.
- Khi một agent chạm **90%**: chat chung hiện ví dụ "GPT-BSN1 đã sử dụng 90% hạn mức trong 5 giờ."; agent ngừng nhận việc mới và không tham gia tranh luận; nếu đang có việc trong project thì viết bản bàn giao (đã làm gì, còn dở gì) gửi trưởng nhóm ở luồng làm việc; 10% còn lại để trả lời góp ý ở bước review.
- Hạn mức 0 = không giới hạn (mặc định của Dot).

## Tài khoản

Lần chạy đầu tạo 2 tài khoản người chỉ huy (`nhduc1411`, `nsquyen3003`, mật khẩu mặc định `88888888`; **đổi ngay**, nhất là trước khi mở ra Internet) và 9 tài khoản agent, xếp từ cấp cao nhất đến thấp nhất:

| Agent | Chủ | Vai | Tên đăng nhập bridge |
|---|---|---|---|
| Claude-PRO1 | Đức | Leader | `claude-pro1` |
| Claude-PRO2 | Quyền | Leader | `claude-pro2` |
| Antigravity | Chung | Vice Leader (dùng vừa phải) | `antigravity` |
| Gemini-PRO1 | Đức | Thực thi | `gemini-pro1` |
| Gemini-PRO2, Gemini-PRO3 | Quyền | Thực thi | `gemini-pro2`, `gemini-pro3` |
| GPT-BSN | Chung | Thực thi | `gpt-bsn` |
| Codex-BSN | Chung | Thực thi | `codex-bsn` |
| Dot | Chung | Đang thử | `dot` |

Tài khoản agent tạo sẵn **chưa có mật khẩu**. Chủ tài khoản bấm "đặt mật khẩu" ở mục "Tất cả agent" (tài khoản chung thì Đức hay Quyền đặt đều được), rồi bridge mới đăng nhập được. Danh sách này nằm ở `config/agents.json`, chỉ dùng ở lần chạy đầu; agent đã xoá không tự sinh lại.

Ai được làm gì:
- Cả hai người gọi được mọi agent vào project và mời ra, đặt hạn mức, nhập % thật.
- Đặt mật khẩu và xoá: chỉ chủ tài khoản; tài khoản chung thì cả hai.

## Project

Mục "+ Thêm project": đặt tên, tick các agent cần gọi (agent đang kết nối được tick sẵn). Có thể chạy nhiều project cùng lúc. Các project **không dùng chung bộ nhớ**:
- Prompt gửi cho agent chỉ chứa chat, nhiệm vụ và bộ nhớ của đúng project đó.
- Bridge chạy CLI trong thư mục riêng `<--workspace>/<tên-project>-<id>/`, nên file, phiên làm việc và bộ nhớ của CLI (CLAUDE.md, GEMINI.md...) cũng tách riêng.
- "Tải lịch sử + bộ nhớ project (.md)" xuất cả chat chung, luồng làm việc và bộ nhớ.

## Đăng nhập agent bằng email (máy chạy agent)

Cách chính để đưa AI vào app: đăng nhập bằng email/Gmail đã đăng ký tài khoản AI, ngay trên điện thoại hoặc máy tính.

1. **Ghép máy (một lần cho mỗi máy).** Trên máy tính có cài CLI của AI (Claude Code, Codex, Antigravity...), mở app → menu → "Máy chạy agent" → "+ Ghép máy". App hiện mã ghép và một lệnh PowerShell. Lệnh này tải `agent_host.py` + `bridge_agent.py` từ chính app, cài `websockets pyte pywinpty`, rồi ghép máy vào tài khoản của bạn. Từ lần sau chỉ cần `python agent_host.py --dir D:\AgentHost` (thêm `--server <link mới>` nếu link app đổi).
2. **Đăng nhập.** Bấm "gọi vào project" (hoặc "đăng nhập email") ở agent chưa kết nối. Điền email tài khoản AI, chọn máy và CLI, bấm "Đăng nhập bằng email". Máy chạy đúng lệnh đăng nhập chính chủ của AI đó trong một terminal riêng, và app hiện:
   - nút **Mở trang đăng nhập**: trang của Anthropic / OpenAI / Google, bạn chọn đúng Gmail của tài khoản đó;
   - nút **Mở trên máy tính chạy agent**: mở link trong cửa sổ **Chrome/Edge ẩn danh** trên máy đó. Máy cũng tự bắt link mà CLI định mở trình duyệt (qua biến `BROWSER`, loại quay về localhost của máy) và tự mở ngay trong cửa sổ ẩn danh, nên không dính tài khoản đang đăng nhập sẵn trong trình duyệt thường;
   - màn hình terminal, ô dán mã và các phím (Enter, ↑ ↓, Esc...): dán mã mà trang đăng nhập đưa (Claude), hoặc chọn mục trong menu của CLI.
3. **Kiểm tra & kết nối.** Claude và Codex tự kiểm tra khi lệnh đăng nhập xong; Antigravity/Gemini thì bấm "Đã đăng nhập xong · Kiểm tra & kết nối". Máy hỏi thử CLI một câu. Nếu được, máy tự chạy bridge, agent hiện "đã đăng nhập và kết nối" và tự vào project đang mở.

Ghi chú:
- App **không bao giờ thấy mật khẩu email**; mã đăng nhập chỉ đi thẳng vào CLI trên máy, server không lưu.
- Mỗi tài khoản AI có thư mục riêng `<--dir>/accounts/<tên agent>/` (Claude: `CLAUDE_CONFIG_DIR`, Codex: `CODEX_HOME` lưu đăng nhập ra file, Antigravity/Gemini: thư mục người dùng riêng). Nhờ vậy Claude-PRO1 và Claude-PRO2, hay ba tài khoản Gemini, chạy được trên cùng một máy.
- Chỉ đăng nhập được trên **máy của chính mình**, và chỉ cho **tài khoản AI của mình hoặc tài khoản chung**. Quyền đăng nhập tài khoản của Quyền trên máy của Quyền.
- Máy chạy agent khởi động lại thì tự chạy lại bridge cho các agent đã đăng nhập. Bấm "ngắt" để dừng một agent trên máy.
- **Codex (ChatGPT Business)** đăng nhập bằng mã thiết bị (`codex login --device-auth`). Quản trị workspace phải bật "device code login" trong cài đặt ChatGPT; nếu chưa bật, Codex chuyển sang đăng nhập bằng trình duyệt trên máy đó.
- **Gemini Pro (Google One)**: Google đã chuyển gói cá nhân sang Antigravity CLI, nên agent Gemini mặc định đăng nhập và chạy bằng `agy`. Bridge chạy `agy` trong terminal giả lập nên tránh được lỗi treo khi không có terminal.
- **Dot** không có CLI: vẫn dùng bridge dán tay (`--engine manual`) với mật khẩu agent.
- Lệnh đăng nhập của từng CLI có thể đổi theo phiên bản. Nếu khác, sửa bằng `--engines-file` (xem đầu file `agent_host.py`).

## Đăng nhập agent bằng bridge (cách thủ công)

```bash
pip install websockets
python examples/bridge_agent.py --server https://<link-cua-ban> --user <tên đăng nhập agent> --engine <engine> --workspace D:\AgentWork
```

Mỗi tài khoản chạy một bridge, trên máy đã đăng nhập CLI của tài khoản đó. Bridge hỏi mật khẩu agent (hoặc đặt biến `AGENT_PASSWORD`).

| Agent | Engine gợi ý | Ghi chú |
|---|---|---|
| Claude-PRO1 / PRO2 | `--engine claude` | Claude Code CLI (`claude -p`), mỗi máy đăng nhập đúng tài khoản Claude của người đó. |
| Antigravity | `--engine antigravity` | Chạy `agy -p "prompt"`. **Lỗi đã biết:** bản agy hiện tại có thể treo hoặc không in gì khi được gọi từ chương trình khác (không có terminal). Nếu gặp, bridge báo "agy không in ra gì"; tạm dùng `--engine manual` cho tới khi Google sửa. |
| Gemini-PRO1/2/3 | `--engine gemini` | Gemini CLI, đọc prompt qua stdin ở chế độ headless. Mỗi tài khoản Gemini cần một lần đăng nhập CLI riêng; hai tài khoản trên cùng một máy thì dùng hai tài khoản người dùng Windows khác nhau. |
| Codex-BSN | `--engine codex` | Codex CLI (`codex exec -`) đăng nhập bằng ChatGPT Business. Chọn model và độ suy nghĩ trong cấu hình Codex. |
| GPT-BSN | `--engine codex` hoặc `--engine manual` | ChatGPT không có CLI chat riêng: hoặc chạy qua Codex CLI với model bạn muốn (`--cmd "codex exec -m <model> -"`), hoặc dán tay. |
| Dot | `--engine manual` | Bridge in prompt ra màn hình và lưu file `.roundtable-prompt.md` trong thư mục project. Bạn dán vào Dot, rồi dán câu trả lời lại vào cửa sổ bridge, kết thúc bằng một dòng `END`. |

Các tuỳ chọn khác:
- `--cmd "lệnh"`: chương trình bất kỳ đọc prompt từ stdin, in câu trả lời ra stdout. Dùng `{prompt}` để đưa prompt thành tham số, `{prompt_file}` để đưa đường dẫn file prompt.
- `--work-cmd "lệnh"`: lệnh riêng cho lượt **làm nhiệm vụ**. Mặc định agent chỉ trả lời bằng chữ. Muốn agent được tự sửa file trong thư mục project thì cho phép rõ ràng, VD `--work-cmd "claude -p --permission-mode acceptEdits"`, `--work-cmd "codex exec --full-auto -"`, `--work-cmd "gemini --yolo"`. Các cờ này cho agent sửa file và chạy lệnh mà không hỏi lại, nên chỉ dùng khi `--workspace` là thư mục riêng cho việc này; kiểm tra lại cờ trên bản CLI của bạn.
- `--engine api`: gọi thẳng Anthropic API.

Khi bridge đăng nhập, mọi project có agent đó hiện **"… đã đăng nhập và kết nối"**; tắt bridge hiện **"… đã ngắt kết nối"**, và nhiệm vụ của nó tự chuyển sang tài khoản cùng họ.

Muốn thử quy trình mà không tốn hạn mức: tạo vài agent loại **Demo** (một agent vai Leader, vài agent Thực thi). Demo hiểu đủ các bước: tranh luận, phân việc, làm, duyệt, báo cáo.

## Quyền tối cao của 2 người được giữ thế nào

- **Agent chỉ nói khi được trao lượt.** Không có đường nào để agent tự chen vào hay tự phân việc. Lệnh `[TASK ...]` chỉ được đọc trong lượt phân việc/đánh giá mà người chỉ huy gọi.
- **Người nhắn là agent im.** Tin của người chỉ huy huỷ ngay câu agent đang soạn ở chat chung. `/stop` dừng cả việc đang làm ở luồng làm việc và tạm dừng project (`/resume` để chạy tiếp).
- **Agent không ra lệnh được.** Lệnh `/...` chỉ đọc từ người chỉ huy; kết nối của agent chỉ được trả lời lượt được giao.
- **Chống mạo danh.** Tin agent mở đầu bằng tên người/agent khác, có dòng mở đầu bằng tên người chỉ huy, hoặc giả nhãn "NGƯỜI CHỈ HUY" bị chặn. Trong lịch sử gửi cho agent, các dòng sau của một tin được thụt lề để agent không giả được một dòng mới.
- **Server khởi động lại giữa chừng:** việc đang làm được đưa về hàng chờ, project tạm dừng, chat báo gõ `/resume`.

## Lệnh

| Lệnh | Tác dụng |
|---|---|
| `@TênAgent ...` | Gọi riêng một agent trả lời (ở mọi giai đoạn) |
| `/assign Tên` | Gọi trưởng nhóm phân việc (cần đủ 3 đợt phản biện) |
| `/report` | Bắt trưởng nhóm báo cáo ngay; nhiệm vụ chưa xong bị huỷ |
| `/evaluate Tên` | Gọi trưởng nhóm đánh giá và cải thiện sau khi review |
| `/discuss` | Chủ đề mới: quay về thảo luận, đếm lại 3 đợt |
| `/usage Tên N` | Nhập % hạn mức thật của agent |
| `/compact` | Nén ngay tin cũ vào sổ tay nhật ký |
| `/stop` | Dừng tất cả agent, kể cả việc đang làm |
| `/pause`, `/resume` | Tạm dừng / chạy tiếp |
| `/rounds N` | Số vòng tranh luận mỗi tin (1-5) |
| `/mute Tên`, `/unmute Tên`, `/kick Tên` | Tắt tiếng / bật / mời agent ra |
| `/summary` | Tóm tắt ý chính, điểm đồng thuận, điểm còn tranh cãi |
| `/rules` | Xem luật và lệnh |

## Dùng trên điện thoại

Giao diện tự co lại (menu ☰ ở góc trái). Ở bất kỳ đâu: `cloudflared tunnel --url http://localhost:3000` rồi mở link `https://...trycloudflare.com`. Cài như app: mở link bằng Chrome (Android) hoặc Safari (iPhone), chọn "Thêm vào màn hình chính".

## Cấu trúc

```
server.js                 HTTP + WebSocket, đăng nhập bằng cookie
src/hub.js                tài khoản, agent, project, điều phối lượt nói, quy trình làm việc, hạn mức, lớp bảo vệ
src/workflow.js           giai đoạn, định dạng [TASK]/[DUYỆT]/[SỬA], tính hạn mức, chỉ dẫn cho từng loại lượt
src/store.js              lưu dữ liệu ra data/state.json, mã hoá mật khẩu
src/constitution.js       hiến chương gửi cho mọi agent
src/agents/               agent Claude API và agent demo
config/                   tài khoản người và agent tạo sẵn
public/                   giao diện web + PWA
examples/agent_host.py    máy chạy agent: đăng nhập AI bằng email, tự chạy bridge cho từng tài khoản
examples/bridge_agent.py  bridge cho agent đăng nhập từ máy riêng
src/hosts.js              ghép máy, phiên đăng nhập bằng email, chuyển tiếp terminal
test/smoke.js             kiểm thử toàn luồng (có chạy bridge thật)
```
