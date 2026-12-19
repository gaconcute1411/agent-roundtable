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
  codex: "gpt", dot: "dot", antigravity: "antigravity",
  worker: "worker", workers: "worker", "cong-nhan": "worker", congnhan: "worker", linh: "worker", "lính": "worker", // @Worker: chia theo thứ tự công nhân  // Codex đã gộp vào GPT (chung tài khoản Business)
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
// Antigravity kiểm tra: [ĐẠT] hoặc [LỖI] + danh sách lỗi.
export function parseCheck(text) {
  const t = String(text);
  const bad = /\[L[ỖO]I\]/i.test(t);
  if (!bad && /\[[ĐD][ẠA]T\]/i.test(t)) return { ok: true, issues: "" };
  return { ok: false, issues: (bad ? t.split(/\[L[ỖO]I\]/i).pop() : t).trim() };
}

export function parseReview(text) {
  const t = String(text);
  // Claude sửa lỗi nhỏ: bản hoàn chỉnh trong [BẢN CUỐI]…[/BẢN CUỐI] = duyệt với bản đó.
  const fin = t.match(/\[B[ẢA]N CU[ỐO]I\]([\s\S]*?)\[\/B[ẢA]N CU[ỐO]I\]/i);
  if (fin && fin[1].trim()) return { approved: true, feedback: "", final: fin[1].trim() };
  if (/\[DUY[ỆE]T\]/i.test(t) && !/\[S[ỬU]A\]/i.test(t)) return { approved: true, feedback: "", final: null };
  const fb = t.split(/\[S[ỬU]A\]/i).pop().trim();
  return { approved: false, feedback: fb || t.trim(), final: null };
}

export const stripTasks = (text) => String(text).replace(/\[TASK\s+@[^\]]*\][\s\S]*?\[\/TASK\]/gi, "").trim();

// ---------- chỉ dẫn cho từng loại lượt ----------
export const INSTRUCTIONS = {
  plan: (n) => `NGƯỜI CHỈ HUY GỌI BẠN PHÂN VIỆC. Dựa trên ${n} đợt phản biện ở trên, chia việc cho các agent thực thi.
Quy tắc:
- Chỉ giao cho agent có vai "Thực thi" hoặc "Đang thử" trong danh sách, đang kết nối và dưới ${QUOTA_WARN}% hạn mức. Không giao cho trưởng nhóm.
- Không cần phân biệt agent của Đức hay của Quyền. Có thể viết tên chung (@Gemini, @GPT, @Codex) để hệ thống tự chọn tài khoản còn hạn mức.
- Giao việc thực thi bằng [TASK @Worker]: app chia theo THỨ TỰ CÔNG NHÂN do Đức/Quyền xếp ở tab "Luồng làm việc" (mặc định: Dot → Antigravity Helium → GPT Luna). Người đứng đầu còn sức nhận trước (Dot nhận tối đa 6 việc cùng lúc, mỗi người khác 1 việc), đủ việc thì sang người kế tiếp. @GPT/@Dot/@GPT-Luna chỉ chia trong nhóm ChatGPT; @Gemini chỉ chia cho Antigravity Helium (Gemini-PRO chỉ tranh luận ở chat chung, không nhận việc). Con nào đang tắt máy/mất kết nối thì app tự bỏ qua, chuyển cho con kế tiếp đang chạy. Chỉ ghi tên riêng khi việc cần đúng người đó. Tách việc thành nhiều việc độc lập, rõ ràng, việc nặng xếp trước.
- Dot (chạy trong ChatGPT, không tốn hạn mức) mỗi việc một sub-agent, tối đa 6 sub-agent GPT-6.2 Astra effort Ultra; đọc được thư mục project trên máy. Antigravity Helium (Gemini Helium) tự chia được sub-agent: hợp với việc lớn nhiều phần. GPT Luna (model nhẹ, High) cho việc nhỏ; Dot kiểm tra lại kết quả của Luna. Sau cùng Antigravity Neon duyệt; lỗi thì bạn (Claude) sửa, kể cả chỗ Neon bỏ sót.
- Mỗi nhiệm vụ là một prompt đầy đủ, tự hiểu được mà không cần đọc lại đoạn chat, có tiêu chí hoàn thành rõ ràng.
- Tối đa ${MAX_TASKS} nhiệm vụ.
Viết 2-4 câu tóm tắt kế hoạch, rồi mỗi nhiệm vụ đúng định dạng:
[TASK @Tên-agent] Tiêu đề ngắn
Nội dung prompt nhiệm vụ
[/TASK]`,
  task: (t) => `BẠN ĐƯỢC GIAO NHIỆM VỤ "${t.title}".
${t.prompt}${t.feedback ? `\n\nĐÂY LÀ LẦN SỬA ${t.revisions}. Trưởng nhóm yêu cầu sửa:\n${t.feedback}\n\nKết quả lần trước của bạn:\n${String(t.result || "").slice(0, 3000)}` : ""}

Làm nhiệm vụ rồi trả lời bằng báo cáo kết quả: đã làm gì, kết quả cụ thể (nội dung, code, file đã tạo/sửa), còn thiếu gì. Không hỏi lại; chỗ nào chưa rõ thì tự chọn cách hợp lý nhất và ghi rõ giả định.`,
  review: (t, agentName, checkerName = "Antigravity") => `DUYỆT KẾT QUẢ. ${agentName} vừa nộp nhiệm vụ "${t.title}".
Prompt đã giao:
${t.prompt}

Kết quả nộp:
${t.result}
${t.mustFix ? `
${checkerName} (duyệt bản cuối) báo LỖI:
${t.checkNote}

Bạn sửa giúp: sửa hết các lỗi trên, đồng thời rà và sửa luôn những chỗ ${checkerName} bỏ sót. Viết bản hoàn chỉnh giữa [BẢN CUỐI] và [/BẢN CUỐI]; bản này sẽ được ${checkerName} duyệt lại. Chỉ trả về người làm ([SỬA]) khi lỗi quá lớn, phải làm lại từ đầu.
` : t.checkNote ? `
${checkerName} đã duyệt: ${t.checkNote}. Bạn xem nhanh để bắt chỗ ${checkerName} bỏ sót.
` : ""}
Bạn là người chỉ đạo và sửa lỗi cuối cùng.
- Đạt tiêu chí: trả lời bắt đầu bằng [DUYỆT] và một câu nhận xét.
- Chỉ còn lỗi nhỏ: tự sửa, viết bản hoàn chỉnh giữa [BẢN CUỐI] và [/BẢN CUỐI], rồi [DUYỆT]. Không trả lại.
- Sai lớn, cần làm lại: trả lời bắt đầu bằng [SỬA] rồi ghi cụ thể cần sửa gì (đây là lần sửa ${t.revisions + 1}/${MAX_REVISIONS}).`,
  check: (t, workerName) => `${t.recheck ? `DUYỆT LẠI BẢN ĐÃ SỬA. ${t.fixedBy || "Claude"} vừa sửa nhiệm vụ "${t.title}" (người làm: ${workerName}) theo báo cáo lỗi lần trước. Bạn duyệt bản cuối này.` : `DUYỆT KẾT QUẢ. ${workerName} vừa làm xong nhiệm vụ "${t.title}". Bạn duyệt trước; có lỗi thì Claude sẽ sửa.`}
Prompt đã giao:
${t.prompt}

Kết quả nộp:
${t.result}

Đối chiếu kết quả với prompt: thiếu gì, sai gì, lỗi code/logic/chính tả nào. Không tự làm lại.
- Không có lỗi đáng kể: trả lời bắt đầu bằng [ĐẠT] và một câu nhận xét.
- Có lỗi: trả lời bắt đầu bằng [LỖI] rồi liệt kê từng lỗi cụ thể và cách sửa.
Báo cáo này được lưu thành file .md trong thư mục project để người làm đọc khi sửa: ghi rõ từng lỗi ở đâu (file, dòng, mục) và sửa thế nào.`,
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
