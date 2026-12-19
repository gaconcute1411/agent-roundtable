// Sổ tay nhật ký: khi ngữ cảnh của một project vượt ngưỡng (mặc định ~350k token), các tin cũ được nén
// thành một mục sổ tay ngắn, tin gốc được cất vào data/archive/<project>.jsonl. Agent đọc sổ tay thay cho
// toàn bộ lịch sử, nên prompt luôn nhẹ. Chỉ là hàm thuần để dễ kiểm thử.
import { estimateTokens } from "./workflow.js";

export const COMPACT_TOKENS = Number(process.env.COMPACT_TOKENS) || 350_000; // ngưỡng tự nén
export const KEEP_RATIO = 0.35; // sau khi nén giữ lại khoảng 35% ngưỡng (tin mới nhất)
export const CHUNK_TOKENS = 40_000; // mỗi lần nhờ AI tóm tắt tối đa chừng này
export const JOURNAL_CONTEXT_CHARS = 9000; // phần sổ tay đưa vào prompt của agent
export const JOURNAL_MAX_CHARS = 60_000; // tổng sổ tay lưu trong project

export const messageTokens = (m) => estimateTokens(m.authorName, m.text) + 8;
export const roomTokens = (room) => (room.messages || []).reduce((n, m) => n + messageTokens(m), 0) + estimateTokens(room.memory);

// Chọn các tin cũ nhất cần nén để phần còn lại xuống dưới keepTokens. Không cắt giữa chừng một tin.
export function pickOld(messages, keepTokens) {
  let total = messages.reduce((n, m) => n + messageTokens(m), 0);
  let i = 0;
  while (i < messages.length && total > keepTokens) total -= messageTokens(messages[i++]);
  return i; // số tin đầu danh sách cần nén
}

// Chia các tin cần nén thành từng khúc vừa một lần tóm tắt.
export function chunk(messages, maxTokens = CHUNK_TOKENS) {
  const out = [];
  let cur = [], n = 0;
  for (const m of messages) {
    const t = messageTokens(m);
    if (cur.length && n + t > maxTokens) { out.push(cur); cur = []; n = 0; }
    cur.push(m); n += t;
  }
  if (cur.length) out.push(cur);
  return out;
}

export const renderPlain = (msgs) => msgs.map((m) =>
  `[${new Date(m.ts).toISOString().slice(5, 16).replace("T", " ")}] ${m.kind === "human" ? "NGƯỜI CHỈ HUY " : m.kind === "agent" ? "AGENT " : ""}${m.authorName}${m.thread === "work" ? " (luồng làm việc)" : ""}: ${m.text}`
).join("\n");

// Bản tóm tắt dự phòng không cần AI: giữ lời người chỉ huy, mốc quy trình, và dòng đầu mỗi ý của agent.
export function digest(msgs) {
  const cut = (s, n) => { s = String(s).replace(/\s+/g, " ").trim(); return s.length > n ? s.slice(0, n) + "…" : s; };
  const lines = [];
  for (const m of msgs) {
    if (m.kind === "status") continue;
    if (m.kind === "human") lines.push(`- ${m.authorName}: ${cut(m.text, 300)}`);
    else if (m.kind === "system") { if (/chu kỳ|phân việc|báo cáo|đánh giá|đủ \d+ đợt|hạn mức|tiếp quản|chủ đề mới/i.test(m.text)) lines.push(`- (hệ thống) ${cut(m.text, 200)}`); }
    else lines.push(`- ${m.authorName}${m.thread === "work" ? " [làm việc]" : ""}: ${cut(m.text.split("\n")[0], 160)}`);
  }
  return lines.join("\n");
}

export const COMPACT_INSTRUCTION = `NÉN NGỮ CẢNH: viết một mục SỔ TAY NHẬT KÝ cho đoạn chat cũ ở trên, để các agent sau này đọc thay cho toàn bộ lịch sử.
Giữ lại: quyết định của người chỉ huy, yêu cầu và ý tưởng chính, ai làm việc gì và kết quả, điểm còn tranh cãi, câu hỏi còn mở, số liệu/tên file/link quan trọng.
Bỏ: chào hỏi, lặp ý, [PASS], chi tiết đã lỗi thời. Viết gạch đầu dòng, tiếng Việt, tối đa khoảng 500 từ. Không thêm thông tin không có trong đoạn chat.`;

// Phần sổ tay đưa vào prompt: các mục mới nhất, tối đa JOURNAL_CONTEXT_CHARS ký tự.
export function journalContext(journal = []) {
  const out = [];
  let n = 0;
  for (const e of [...journal].reverse()) {
    const block = `### ${new Date(e.from).toISOString().slice(0, 16).replace("T", " ")} → ${new Date(e.to).toISOString().slice(0, 16).replace("T", " ")} (${e.count} tin)\n${e.text}`;
    if (n + block.length > JOURNAL_CONTEXT_CHARS) break;
    out.unshift(block);
    n += block.length;
  }
  return out.join("\n\n");
}

// Giữ tổng sổ tay dưới JOURNAL_MAX_CHARS: gộp các mục cũ nhất thành một mục rút gọn.
export function trimJournal(journal) {
  const size = () => journal.reduce((n, e) => n + e.text.length, 0);
  while (journal.length > 2 && size() > JOURNAL_MAX_CHARS) {
    const [a, b] = journal.splice(0, 2);
    journal.unshift({ ...a, to: b.to, count: a.count + b.count, by: "gộp", text: (a.text + "\n" + b.text).slice(0, Math.max(a.text.length, b.text.length)) });
  }
  return journal;
}
