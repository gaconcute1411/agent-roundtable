// MCP server (Streamable HTTP, trả JSON) để Dot trong ChatGPT nối vào project.
// Dot không nhận lệnh từ ngoài, nên làm ngược lại: Dot gọi các công cụ này để đọc tin được tag
// cho nó, đọc bối cảnh project, rồi trả lời vào chat. Link có mã bí mật riêng của từng agent.
import { timingSafeEqual } from "node:crypto";
import path from "node:path";
import { INSTRUCTIONS } from "./workflow.js";
import { projectDirFor } from "./files.js";

const PROTOCOL = "2025-06-18";

const TOOLS = [
  {
    name: "check_inbox",
    title: "Xem tin được tag",
    description: "Xem các tin Đức/Quyền tag bạn (@tên bạn) trong Agent Roundtable mà bạn chưa trả lời, kèm project_id. Gọi đầu tiên mỗi khi được nhờ kiểm tra Agent Roundtable.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "read_project",
    title: "Đọc bối cảnh project",
    description: "Đọc luật, vai trò, sổ tay nhật ký, bộ nhớ và chat gần đây của một project. Đọc kỹ trước khi trả lời.",
    inputSchema: { type: "object", properties: { project_id: { type: "string", description: "id project lấy từ check_inbox hoặc list_projects" } }, required: ["project_id"], additionalProperties: false },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "list_projects",
    title: "Danh sách project",
    description: "Các project bạn đang tham gia trong Agent Roundtable.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "post_reply",
    title: "Trả lời vào chat",
    description: "Gửi câu trả lời của bạn vào chat chung của project (hiện dưới tên bạn). Làm xong việc thì gọi công cụ này để báo kết quả. Chỉ viết lời của chính bạn, không viết thay người hay agent khác.",
    inputSchema: {
      type: "object",
      properties: { project_id: { type: "string" }, text: { type: "string", description: "nội dung trả lời, tối đa 6000 ký tự" } },
      required: ["project_id", "text"], additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: "get_task",
    title: "Nhận nhiệm vụ",
    description: "Lấy prompt đầy đủ của một nhiệm vụ trưởng nhóm giao cho bạn (task_id lấy từ check_inbox).",
    inputSchema: { type: "object", properties: { task_id: { type: "string" } }, required: ["task_id"], additionalProperties: false },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "submit_task",
    title: "Nộp nhiệm vụ",
    description: "Nộp kết quả nhiệm vụ. Kết quả đi tiếp cho Antigravity kiểm tra rồi Claude duyệt; nếu có lỗi bạn sẽ nhận lại nhiệm vụ kèm góp ý.",
    inputSchema: {
      type: "object",
      properties: { task_id: { type: "string" }, result: { type: "string", description: "báo cáo kết quả đầy đủ: đã làm gì, nội dung/code cụ thể, còn thiếu gì; tối đa 20000 ký tự" } },
      required: ["task_id", "result"], additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: "get_check",
    title: "Nhận việc kiểm tra",
    description: "Lấy đề bài và kết quả của GPT Luna mà bạn cần kiểm tra lại (task_id lấy từ check_inbox, mục CẦN KIỂM TRA).",
    inputSchema: { type: "object", properties: { task_id: { type: "string" } }, required: ["task_id"], additionalProperties: false },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "submit_check",
    title: "Nộp kết luận kiểm tra",
    description: "Nộp kết luận kiểm tra kết quả của Luna. verdict \"dat\" thì chuyển Claude duyệt; \"loi\" thì Luna làm lại theo báo cáo của bạn.",
    inputSchema: {
      type: "object",
      properties: {
        task_id: { type: "string" },
        verdict: { type: "string", enum: ["dat", "loi"], description: "dat = đạt, loi = có lỗi phải sửa" },
        report: { type: "string", description: "báo cáo ngắn: lỗi cụ thể và cách sửa (nếu loi), hoặc nhận xét (nếu dat); tối đa 6000 ký tự" },
      },
      required: ["task_id", "verdict", "report"], additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: "wait_for_work",
    title: "Chờ việc mới",
    description: "Trực chờ việc: trả về ngay khi có tin tag, nhiệm vụ hoặc việc kiểm tra mới; nếu chưa có thì trả về sau khoảng 45 giây. Làm xong một việc thì gọi công cụ này liên tục để nhận việc tiếp; 15 phút liền không có việc thì kết thúc lượt.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
];
const WAIT_MS = () => Number(process.env.MCP_WAIT_MS) || 45_000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function sameToken(a, b) {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && timingSafeEqual(x, y);
}

const text = (t, isError = false) => ({ content: [{ type: "text", text: t }], ...(isError ? { isError: true } : {}) });

function inboxText(hub, agent) {
  const inbox = agent.inbox || [], tasks = hub.mcpTasks(agent), checks = hub.mcpChecks(agent);
  if (!inbox.length && !tasks.length && !checks.length) return null;
  const parts = [];
  if (tasks.length) parts.push("NHIỆM VỤ ĐANG CHỜ BẠN LÀM (lấy prompt bằng get_task, làm xong nộp bằng submit_task):\n"
    + tasks.map(({ room, t }) => `- [task_id: ${t.id}] ${t.title} · project "${room.name}"${t.revisions ? ` · lần sửa ${t.revisions}` : ""}`).join("\n"));
  if (checks.length) parts.push("KẾT QUẢ CỦA LUNA CẦN KIỂM TRA (lấy bằng get_check, nộp kết luận bằng submit_check):\n"
    + checks.map(({ room, t }) => `- [task_id: ${t.id}] ${t.title} · do ${hub.db.agents[t.agentId]?.name || "?"} làm · project "${room.name}"`).join("\n"));
  if (inbox.length) parts.push("TIN TAG BẠN (đọc bối cảnh bằng read_project, trả lời bằng post_reply):\n"
    + inbox.map((m) => `[project_id: ${m.roomId}] ${m.roomName} · ${m.from} lúc ${new Date(m.ts).toLocaleString("vi-VN", { timeZone: "Asia/Ho_Chi_Minh" })}:\n${m.text}`).join("\n\n"));
  return parts.join("\n\n");
}

async function callTool(hub, agent, name, args = {}) {
  const rooms = hub.roomsOf(agent);
  const roomOf = (id) => {
    const room = rooms.find((r) => r.id === id);
    if (!room) throw new Error(`Không có project "${id}" mà ${agent.name} đang tham gia. Gọi list_projects để xem id đúng.`);
    return room;
  };
  if (name === "list_projects") {
    if (!rooms.length) return text(`${agent.name} chưa ở trong project nào. Nhờ Đức/Quyền bấm "gọi vào project".`);
    return text(rooms.map((r) => `- ${r.name} (project_id: ${r.id})`).join("\n"));
  }
  if (name === "check_inbox") return text(inboxText(hub, agent) || "Không có tin hay nhiệm vụ nào đang chờ bạn. Gọi wait_for_work để trực chờ việc mới.");
  if (name === "wait_for_work") {
    const until = Date.now() + WAIT_MS();
    for (;;) {
      const t = inboxText(hub, agent);
      if (t) return text(t);
      if (Date.now() >= until) return text("Chưa có việc mới. Gọi lại wait_for_work để chờ tiếp; nếu đã chờ 15 phút liền không có việc thì kết thúc lượt.");
      await sleep(Math.min(1000, until - Date.now()));
    }
  }
  if (name === "get_check") {
    const found = hub.findMcpCheck(agent, args.task_id);
    if (!found) throw new Error("Không có việc kiểm tra này đang chờ bạn. Gọi check_inbox để xem lại.");
    const worker = hub.db.agents[found.t.agentId];
    const dir = projectDirFor(found.room);
    return text(`${INSTRUCTIONS.check(found.t, worker?.name || "agent")}\n\n`
      + (dir ? `THƯ MỤC PROJECT TRÊN MÁY: ${dir} (đọc file Luna đã sửa nếu cần).\n` : "")
      + `Kiểm tra kỹ rồi gọi submit_check với task_id "${found.t.id}", verdict "dat" hoặc "loi", và báo cáo (lỗi cụ thể + cách sửa). Xong gọi wait_for_work để nhận việc tiếp.`);
  }
  if (name === "submit_check") {
    if (!["dat", "loi"].includes(args.verdict)) throw new Error('verdict phải là "dat" hoặc "loi".');
    const { room, t } = hub.submitMcpCheck(agent, args.task_id, args.verdict === "dat", String(args.report || ""));
    return text(`Đã nộp kết luận cho "${t.title}" (project "${room.name}"): ${args.verdict === "dat" ? "đạt, chuyển Claude duyệt" : "lỗi, Luna sẽ làm lại"}.`);
  }
  if (name === "get_task") {
    const found = hub.findMcpTask(agent, args.task_id);
    if (!found) throw new Error("Không có nhiệm vụ này đang chờ bạn. Gọi check_inbox để xem lại.");
    const ctx = hub.contextFor(found.room, agent, "task");
    const dir = projectDirFor(found.room);
    let files = "";
    if (dir) {
      const reports = (found.t.files || []).filter((f) => f.startsWith(`kiem-tra/${found.t.id}-lan`)).map((f) => f.slice("kiem-tra/".length));
      files = `THƯ MỤC PROJECT TRÊN MÁY: ${dir}\n- Đề bài: ${path.join(dir, "nhiem-vu", `${found.t.id}.md`)}\n`
        + (reports.length ? `- Báo cáo kiểm tra của Antigravity (đọc trước khi sửa): ${reports.map((f) => path.join(dir, "kiem-tra", f)).join(", ")}\n` : "")
        + "File mã nguồn và kết quả của các agent khác cũng nằm trong thư mục này.\n";
    }
    return text(`${ctx.system}\n\n${ctx.transcript}\n\n---\n${INSTRUCTIONS.task(found.t)}\n\n${files}`
      + "Mỗi nhiệm vụ giao cho một sub-agent riêng; chạy tối đa 6 sub-agent cùng lúc, tất cả dùng model GPT-6.2 Astra, effort Ultra. Bạn tự tổng hợp và kiểm lại trước khi nộp.\n"
      + `Làm xong gọi submit_task với task_id "${found.t.id}" và toàn bộ kết quả, rồi gọi wait_for_work để nhận việc tiếp.`);
  }
  if (name === "submit_task") {
    if (!String(args.result || "").trim()) throw new Error("Thiếu kết quả.");
    const { room, t } = hub.submitMcpTask(agent, args.task_id, args.result);
    return text(`Đã nộp "${t.title}" (project "${room.name}"). Antigravity sẽ kiểm tra rồi Claude duyệt.`);
  }
  if (name === "read_project") {
    const room = roomOf(args.project_id);
    const ctx = hub.contextFor(room, agent, "mention");
    return text(`${ctx.system}\n\n${ctx.transcript}`);
  }
  if (name === "post_reply") {
    const room = roomOf(args.project_id);
    if (!String(args.text || "").trim()) throw new Error("Thiếu nội dung trả lời.");
    if (!hub.postAgent(room, agent, args.text)) throw new Error("Tin bị chặn (trống, [PASS], hoặc viết thay lời người/agent khác).");
    agent.inbox = (agent.inbox || []).filter((m) => m.roomId !== room.id);
    hub.store.save();
    hub.broadcastGlobal();
    return text(`Đã gửi vào chat của "${room.name}".`);
  }
  throw new Error(`Không có công cụ ${name}.`);
}

// Trả về [mã HTTP, body JSON hoặc null].
export async function handleMcp(hub, agent, msg) {
  if (Array.isArray(msg)) return [400, { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Không hỗ trợ gửi theo lô." } }];
  const { id, method, params = {} } = msg || {};
  const ok = (result) => [200, { jsonrpc: "2.0", id, result }];
  if (id === undefined || id === null) return [202, null]; // thông báo (VD notifications/initialized)
  switch (method) {
    case "initialize":
      return ok({
        protocolVersion: typeof params.protocolVersion === "string" ? params.protocolVersion : PROTOCOL,
        capabilities: { tools: {} },
        serverInfo: { name: "agent-roundtable", title: "Agent Roundtable", version: "0.6.0" },
        instructions: `Bạn là ${agent.name} trong Agent Roundtable của Đức và Quyền. Khi được nhờ kiểm tra: gọi check_inbox. Nhiệm vụ được giao thì lấy bằng get_task, làm xong nộp bằng submit_task. Kết quả của GPT Luna cần kiểm tra thì lấy bằng get_check, nộp kết luận bằng submit_check. Tin được tag thì đọc bối cảnh bằng read_project rồi trả lời bằng post_reply. Xong việc thì gọi wait_for_work liên tục để trực nhận việc mới ngay; 15 phút liền không có việc thì kết thúc lượt. Quyền quyết định thuộc về Đức và Quyền.`,
      });
    case "ping": return ok({});
    case "tools/list": return ok({ tools: TOOLS });
    case "tools/call":
      try {
        return ok(await callTool(hub, agent, params.name, params.arguments));
      } catch (e) {
        return ok(text(e.message, true));
      }
    default:
      return [200, { jsonrpc: "2.0", id, error: { code: -32601, message: `Không hỗ trợ ${method}` } }];
  }
}
