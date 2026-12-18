// Quy trình làm việc của một project: các giai đoạn, cách đọc lệnh phân việc / duyệt của trưởng nhóm,
// và cách tính hạn mức. Chỉ là hàm thuần, không đụng tới mạng hay dữ liệu, để dễ kiểm thử.

export const DEBATE_ROUNDS_NEEDED = 3; // số đợt phản biện tối thiểu trước khi được gọi trưởng nhóm phân việc
export const QUOTA_WARN = 90;          // % hạn mức: dừng nhận việc, ghi bàn giao, giữ 10% để trả lời góp ý
export const MAX_REVISIONS = 2;        // số lần trưởng nhóm được bắt sửa một nhiệm vụ
export const MAX_TASKS = 12;

export const PHASES = {
  discussion: "Thảo luận",
  planning: "Trưởng nhóm đang phân việc",
  working: "Đang làm việc",
  reporting: "Trưởng nhóm đang báo cáo",
  review: "Đức/Quyền xem lại",
  evaluating: "Trưởng nhóm đang đánh giá",
};

export const ROLES = { leader: "Leader", vice: "Vice Leader", worker: "Thực thi", trial: "Đang thử" };
export const isLeader = (a) => a.role === "leader" || a.role === "vice";

// Tên gọi chung theo họ agent: trưởng nhóm có thể viết @Gemini thay vì @Gemini-PRO2.
const FAMILY_ALIASES = {
  claude: "claude", gemini: "gemini", gpt: "gpt", chatgpt: "gpt", "chat-gpt": "gpt",
  codex: "codex", dot: "dot", antigravity: "antigravity",
};
export const familyOf = (word) => FAMILY_ALIASES[String(word).toLowerCase()];

// ---------- hạn mức ----------
// Ước lượng token từ số ký tự (tiếng Việt ~3.5 ký tự/token). Chỉ là ước lượng; con số thật lấy từ
// trang quản lý của từng dịch vụ rồi nhập bằng /usage để ghi đè.
export const estimateTokens = (...texts) => Math.ceil(texts.reduce((n, t) => n + String(t || "").length, 0) / 3.5);

export function usagePct(agent, now = Date.now()) {
  const limit = agent.limit?.tokens || 0;
  if (!limit) return 0;
  const since = now - (agent.limit.hours || 5) * 3600_000;
  const ov = agent.usageOverride && agent.usageOverride.ts > since ? agent.usageOverride : null;
  const after = ov ? ov.ts : since;
  const used = (agent.usageLog || []).filter((u) => u.ts > after).reduce((n, u) => n + u.tokens, 0);
  return Math.min(100, Math.round((ov ? ov.pct : 0) + (used / limit) * 100));
}

export function recordUsage(agent, tokens, now = Date.now()) {
  const since = now - (agent.limit?.hours || 5) * 3600_000;
  agent.usageLog = (agent.usageLog || []).filter((u) => u.ts > since);
  agent.usageLog.push({ ts: now, tokens: Math.max(0, Math.round(tokens)) });
}

// ---------- đọc kết quả của trưởng nhóm ----------
// Định dạng bắt buộc:
//   [TASK @Tên-agent] Tiêu đề ngắn
//   Nội dung prompt nhiệm vụ...
//   [/TASK]
export function parseTasks(text) {
  const out = [];
  const re = /\[TASK\s+@([^\]\s]+)\s*\]([^\n]*)\n?([\s\S]*?)\[\/TASK\]/gi;
  for (const m of String(text).matchAll(re)) {
    const prompt = m[3].trim();
    const title = (m[2].trim() || prompt.split("\n")[0]).slice(0, 120);
    if (prompt || title) out.push({ target: m[1].trim(), title, prompt: prompt || title });
  }
  return out;
}

// Trưởng nhóm duyệt: [DUYỆT] hoặc [SỬA] góp ý. Thiếu nhãn thì coi như phải sửa (an toàn hơn là duyệt nhầm).
export function parseReview(text) {
  const t = String(text);
  if (/\[DUY[ỆE]T\]/i.test(t) && !/\[S[ỬU]A\]/i.test(t)) return { approved: true, feedback: "" };
  const fb = t.split(/\[S[ỬU]A\]/i).pop().trim();
  return { approved: false, feedback: fb || t.trim() };
}

export const stripTasks = (text) => String(text).replace(/\[TASK\s+@[^\]]*\][\s\S]*?\[\/TASK\]/gi, "").trim();

// ---------- chỉ dẫn cho từng loại lượt ----------
export const INSTRUCTIONS = {
  plan: (n) => `NGƯỜI CHỈ HUY GỌI BẠN PHÂN VIỆC. Dựa trên ${n} đợt phản biện ở trên, chia việc cho các agent thực thi.
Quy tắc:
- Chỉ giao cho agent có vai "Thực thi" hoặc "Đang thử" trong danh sách, đang kết nối và dưới ${QUOTA_WARN}% hạn mức. Không giao cho trưởng nhóm.
- Không cần phân biệt agent của Đức hay của Quyền. Có thể viết tên chung (@Gemini, @GPT, @Codex) để hệ thống tự chọn tài khoản còn hạn mức.
- Dot đang được thử năng lực: chỉ giao việc nhỏ, dễ kiểm tra, hoặc việc hợp với kết quả thử trước đó.
- Mỗi nhiệm vụ là một prompt đầy đủ, tự hiểu được mà không cần đọc lại đoạn chat, có tiêu chí hoàn thành rõ ràng.
- Tối đa ${MAX_TASKS} nhiệm vụ.
Viết 2-4 câu tóm tắt kế hoạch, rồi mỗi nhiệm vụ đúng định dạng:
[TASK @Tên-agent] Tiêu đề ngắn
Nội dung prompt nhiệm vụ
[/TASK]`,
  task: (t) => `BẠN ĐƯỢC GIAO NHIỆM VỤ "${t.title}".
${t.prompt}${t.feedback ? `\n\nĐÂY LÀ LẦN SỬA ${t.revisions}. Trưởng nhóm yêu cầu sửa:\n${t.feedback}\n\nKết quả lần trước của bạn:\n${String(t.result || "").slice(0, 3000)}` : ""}

Làm nhiệm vụ rồi trả lời bằng báo cáo kết quả: đã làm gì, kết quả cụ thể (nội dung, code, file đã tạo/sửa), còn thiếu gì. Không hỏi lại; chỗ nào chưa rõ thì tự chọn cách hợp lý nhất và ghi rõ giả định.`,
  review: (t, agentName) => `DUYỆT KẾT QUẢ. ${agentName} vừa nộp nhiệm vụ "${t.title}".
Prompt đã giao:
${t.prompt}

Kết quả nộp:
${t.result}

Nếu đạt tiêu chí, trả lời bắt đầu bằng [DUYỆT] và một câu nhận xét.
Nếu chưa đạt, trả lời bắt đầu bằng [SỬA] rồi ghi cụ thể cần sửa gì (đây là lần sửa ${t.revisions + 1}/${MAX_REVISIONS}).`,
  report: () => `BÁO CÁO CHO NGƯỜI CHỈ HUY. Mọi nhiệm vụ của chu kỳ này đã xong (xem bảng nhiệm vụ và luồng làm việc).
Viết báo cáo để Đức và Quyền review: đã làm được gì, kết quả chính, nhiệm vụ nào chưa đạt và vì sao, rủi ro còn lại, câu hỏi cần họ quyết định. Ngắn gọn, có cấu trúc. Không giao việc mới.`,
  evaluate: () => `NGƯỜI CHỈ HUY GỌI BẠN ĐÁNH GIÁ VÀ CẢI THIỆN. Đọc báo cáo trước, các góp ý/thắc mắc của Đức và Quyền, và câu trả lời của các agent.
Đánh giá thẳng thắn: phần nào ổn, phần nào chưa, góp ý nào hợp lý. Nếu cần làm thêm để cải thiện, giao nhiệm vụ mới đúng định dạng:
[TASK @Tên-agent] Tiêu đề ngắn
Nội dung prompt nhiệm vụ
[/TASK]
(cùng quy tắc như khi phân việc). Nếu không cần làm thêm, đừng viết [TASK].`,
  qa: () => `Người chỉ huy đang review kết quả và vừa góp ý / hỏi. Trả lời phần liên quan tới việc bạn đã làm. Bạn đang dùng phần hạn mức dự phòng: trả lời ngắn, đúng trọng tâm. Nếu không liên quan tới bạn, trả lời đúng một từ: [PASS]`,
  handoff: (pct, hours) => `Bạn đã dùng khoảng ${pct}% hạn mức trong ${hours} giờ. Bạn sẽ ngừng nhận việc mới và giữ phần còn lại để trả lời góp ý.
Viết bản bàn giao ngắn gửi trưởng nhóm: những việc bạn đã làm trong project này, việc còn dở, ghi chú để agent khác làm tiếp.`,
};
