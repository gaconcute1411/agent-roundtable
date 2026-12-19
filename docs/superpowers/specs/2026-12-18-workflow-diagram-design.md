# Sơ đồ workflow + chia việc theo máy (v0.7)

## Ý định
Đức và Quyền muốn tab "Luồng làm việc" là một **sơ đồ workflow** nhìn vào biết việc nào đang ở bước nào (giống cây việc cha/lượt con trong công cụ họ đang dùng), và muốn đường chạy cố định:
**Claude chỉ đạo → GPT làm phần lớn → Antigravity kiểm tra → Claude duyệt và sửa lỗi cuối.**
Hai người chạy chung: khi cả hai máy bật và Đức cho phép thì việc chia cho agent của cả hai bên; Đức offline hoặc không cho phép thì dồn hết sang bên Quyền (và ngược lại).

## Mục tiêu
- Mỗi nhiệm vụ đi qua 4 bước: Kế hoạch (Claude) → Làm (GPT/Gemini/Dot) → Kiểm tra (Antigravity) → Duyệt & sửa cuối (Claude).
- Antigravity báo lỗi → trả về người làm làm lại (tối đa 2 lần). Qua kiểm tra (hoặc hết lượt) → Claude duyệt; lỗi nhỏ Claude tự sửa và đưa bản cuối, không trả lại.
- Công tắc "Cho mượn agent của tôi" theo từng project, mỗi người một công tắc.
- Claude chỉ đạo = Claude của người tạo project; người đó không có Claude dùng được thì dùng Claude của người kia (nếu người kia cho mượn).
- Việc chia xen kẽ cho agent cùng loại của hai bên (ưu tiên đang rảnh, ít việc hơn trong chu kỳ).
- Sơ đồ: mỗi nhiệm vụ một hàng 4 ô nối mũi tên; ô sáng theo tiến độ; dưới hàng là các lượt (lượt 2: Anti báo lỗi → GPT làm lại); bấm ô/lượt xem nguyên văn.

## Không làm
- Không vẽ sơ đồ tự do kéo thả (đường chạy cố định).
- Không đổi phần thảo luận 3 đợt phản biện, /assign, báo cáo, review, đánh giá.

## Không được để xảy ra
- Agent của một người chạy trong project mà người đó đã tắt "cho mượn".
- Việc bị kẹt vì không có Antigravity: không có Antigravity dùng được thì bỏ qua bước kiểm tra (ghi rõ trên sơ đồ).

## Các cách đã cân nhắc
1. **Thêm bước "kiểm tra" vào bộ điều phối hiện có + sơ đồ dựng từ dữ liệu nhiệm vụ** (chọn): ít thay đổi, giữ nguyên /assign, báo cáo, hạn mức, chuyển tài khoản khi hết hạn mức.
2. Viết lại thành engine workflow tổng quát (nút/cạnh cấu hình được): linh hoạt nhưng lớn và không cần cho đường chạy cố định.
3. Chỉ đổi giao diện, giữ quy trình cũ: không có bước Antigravity kiểm tra nên không đúng yêu cầu.

## Quyết định (của mình, đã được đồng ý)
- Quyền dùng agent: agent dùng được trong project khi chủ của nó **cho mượn** trong project đó. Mặc định: người tạo project cho mượn; người khác chưa cho mượn; project không có người tạo (Project chung) thì cả hai mặc định cho mượn. Áp dụng cho: trưởng nhóm, làm việc, kiểm tra, tranh luận, tag @.
- Trạng thái nhiệm vụ: pending → running → **check** → review → done/failed. Nhật ký bước `t.steps[]` (bước, agent, chủ, kết luận, nội dung, thời gian) để vẽ các lượt.
- Antigravity kiểm tra trả `[ĐẠT]` hoặc `[LỖI]` + danh sách lỗi.
- Claude duyệt: `[DUYỆT]`; lỗi nhỏ thì `[BẢN CUỐI]…[/BẢN CUỐI]` + `[DUYỆT]` (kết quả thay bằng bản cuối, ghi "Claude sửa cuối"); lỗi lớn và còn lượt thì `[SỬA]` trả lại người làm.

## Để người làm quyết
- Bố cục chi tiết, màu, hiệu ứng của sơ đồ (dùng biến màu sẵn có, chạy được trên điện thoại).
- Giữ cách xem dạng tin nhắn cũ như một nút phụ.
