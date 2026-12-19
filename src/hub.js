// Trung tâm của app: tài khoản, agent, project, điều phối lượt nói, quy trình làm việc, hạn mức,
// và các lớp bảo vệ quyền tối cao của người chỉ huy.
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { constitution, RULES_TEXT } from "./constitution.js";
import { claudeRespond, describeClaudeError } from "./agents/claude.js";
import { demoRespond } from "./agents/demo.js";
import { hashPassword, verifyPassword } from "./store.js";
import { sameToken } from "./mcp.js";
import { projectDirFor, projectDirName, writeProjectFile } from "./files.js";
import { Hosts, DEFAULT_ENGINE, MODEL_CATALOG, EFFORTS, ALLOWED_ENGINES, catalogOf, pickOf, atLeast } from "./hosts.js";
import { COMPACT_TOKENS, KEEP_RATIO, COMPACT_INSTRUCTION, messageTokens, roomTokens, pickOld, chunk, renderPlain, digest, journalContext, trimJournal } from "./journal.js";
import {
  DEBATE_ROUNDS_NEEDED, QUOTA_WARN, MAX_REVISIONS, MAX_TASKS, PHASES, ROLES, INSTRUCTIONS,
  isLeader, familyOf, estimateTokens, usagePct, recordUsage, parseTasks, parseReview, parseCheck, stripTasks,
} from "./workflow.js";

const MAX_AGENTS_PER_ROOM = 12;
const CONTEXT_MESSAGES = 40;
const WORK_CONTEXT_MESSAGES = 30;
const CHAT_TIMEOUT_MS = 120_000;
const LEADER_TIMEOUT_MS = 10 * 60_000;
const TASK_TIMEOUT_MS = (Number(process.env.TASK_TIMEOUT_MIN) || 30) * 60_000;
// Số việc một Dot làm cùng lúc: mỗi việc một sub-agent (tối đa 6 sub-agent GPT-6.2 Astra Ultra); quá số này thì sang người kế tiếp.
const DOT_CAPACITY = Number(process.env.DOT_CAPACITY) || 6;
const MAX_DEBATE_ROUNDS = 3; // mỗi lần bật phản biện chạy tối đa 3 đợt
const isLuna = (a) => pickOf(a)?.model === "gpt-6-luna";
// Gemini-PRO chỉ tranh luận ở chat chung (đổi sang model nào cũng vậy); Antigravity-Helium (cũng chạy bằng agy) vẫn là công nhân.
const chatOnly = (a) => a.family === "gemini" && !/^antigravity/i.test(a.name);
const isWorker = (a) => !isLeader(a) && !chatOnly(a);
const MEMORY_MAX = 8000;
const SESSION_DAYS = 30;
const HUMAN_TAG = "NGƯỜI CHỈ HUY";
const SHARED = "shared";
const TERMINAL = new Set(["done", "failed", "cancelled"]);
const QA_FAMILIES = new Set(["gpt", "codex", "gemini"]);
const MENTION_INSTRUCTION = `Người chỉ huy vừa tag (@) bạn. TRƯỚC KHI TRẢ LỜI, đọc kỹ bối cảnh ở trên theo thứ tự: sổ tay nhật ký và bộ nhớ project (nếu có), bảng nhiệm vụ, luồng làm việc gần đây, rồi chat chung. Hiểu project đang ở đâu, ai đã nói/làm gì, rồi mới trả lời trực tiếp tin nhắn mới nhất của người chỉ huy. Nếu bối cảnh thiếu thông tin để trả lời chắc chắn, nói rõ còn thiếu gì thay vì đoán.`;
const LEADER_RELAY_NOTE = `\n\nBạn là trưởng nhóm: nếu người chỉ huy nhờ bạn gọi/giao cho các agent khác (VD điểm danh, hỏi ý từng người), hãy tag @Tên từng agent trong câu trả lời. App sẽ trao lượt cho đúng các agent bạn tag để họ trả lời ngay (chỉ một bước, họ không gọi tiếp được). Việc thực thi lớn vẫn giao bằng [TASK] khi người chỉ huy gọi /assign.`;
const STATUS_VI = { pending: "chờ làm", running: "đang làm", check: "Antigravity kiểm tra", review: "chờ duyệt", done: "đã duyệt", failed: "chưa đạt", cancelled: "đã huỷ" };

const newId = (n = 8) => crypto.randomBytes(n).toString("hex");
const clean = (s, max) => String(s ?? "").replace(/[\u0000-\u0008\u000b-\u001f]/g, " ").trim().slice(0, max);
const cleanLine = (s, max) => String(s ?? "").replace(/[\u0000-\u001f]/g, " ").trim().slice(0, max);
const USERNAME_RE = /^[a-z0-9_.-]{3,32}$/;
const aborted = () => new DOMException("aborted", "AbortError");
const isAbort = (e, signal) => signal?.aborted || e?.name === "AbortError" || e?.name === "APIUserAbortError";

export class Hub {
  constructor(store, defaultUsers = [], defaultAgents = []) {
    this.store = store;
    this.db = store.data;
    this.viewers = new Set(); // { ws, user, roomId }
    this.agentConns = new Map(); // agentId -> ws
    this.runs = new Map(); // roomId -> { controller, id }   (lượt nói ở chat chung)
    this.workCtl = new Map(); // roomId -> AbortController     (phân việc, làm việc, duyệt, báo cáo)
    this.leaderBusy = new Set(); // roomId: trưởng nhóm đang có một lượt trong project này
    this.busy = new Map(); // agentId -> { roomId, taskId }  (mỗi agent làm một nhiệm vụ một lúc)
    this.checking = new Set(); // taskId đang được Antigravity kiểm tra
    this.pending = new Map(); // turnId -> { agentId, resolve, reject }
    this.runCounter = 0;
    this.roomTok = new Map(); // roomId -> số token ước tính của lịch sử project
    this.compacting = new Set();
    this.defaultPasswords = new Set(defaultUsers.map((u) => String(u.password)));
    this.hosts = new Hosts(this);

    for (const u of defaultUsers) {
      const username = cleanLine(u.username, 32).toLowerCase();
      if (!USERNAME_RE.test(username) || this.db.users[username]) continue;
      this.db.users[username] = {
        username, displayName: cleanLine(u.displayName, 30) || username,
        pass: hashPassword(u.password), role: "commander", createdAt: Date.now(),
      };
    }
    // Cảnh báo dựa trên mật khẩu thật đang dùng, không dựa vào việc đã bấm "đổi" hay chưa.
    for (const u of Object.values(this.db.users)) u.changedPassword = ![...this.defaultPasswords].some((p) => verifyPassword(p, u.pass));

    // Tạo sẵn tài khoản agent một lần duy nhất (agent đã xoá thì không tự sinh lại).
    if (!this.db.seededAgents) defaultAgents.forEach((cfg, i) => {
      const username = cleanLine(cfg.name, 32).toLowerCase();
      if (!USERNAME_RE.test(username) || this.nameTaken(username, cfg.name)) return;
      if (cfg.owner !== SHARED && !this.db.users[cfg.owner]) return;
      const a = this.newAgentRecord({ ...cfg, kind: "bridge" }, cfg.owner, username);
      a.tier = i;
      a.pass = null; // chủ tài khoản đặt mật khẩu trong app trước khi bridge đăng nhập
      if (cfg.pick) a.pick = { ...cfg.pick };
      this.db.agents[a.id] = a;
    });

    this.db.seededAgents = true;
    // Một lần: Quyền nhờ thêm Antigravity-Helium2 (công nhân của Quyền) vào "Project chung".
    if (!this.db.heliumChung1) {
      const hel = Object.values(this.db.agents).find((a) => a.name === "Antigravity-Helium2");
      const chung = Object.values(this.db.rooms).find((r) => r.name === "Project chung");
      if (hel && chung && !chung.agentIds.includes(hel.id)) chung.agentIds.push(hel.id);
      this.db.heliumChung1 = true;
    }
    // Một lần: Quyền nhờ chuyển Gemini-PRO3 sang Gemini Helium · High (vẫn chỉ tranh luận ở chat).
    if (!this.db.pro3Helium1) {
      const pro3 = Object.values(this.db.agents).find((a) => a.name === "Gemini-PRO3");
      if (pro3) pro3.pick = { model: "gemini-helium", effort: "high" };
      this.db.pro3Helium1 = true;
    }
    // Agent thêm vào config sau lần chạy đầu ("addIfMissing"): tạo nếu chưa có và chưa từng bị xoá.
    const removed = new Set(this.db.removedAgents || []);
    defaultAgents.forEach((cfg, i) => {
      if (!cfg.addIfMissing || removed.has(cfg.name) || Object.values(this.db.agents).some((a) => a.name === cfg.name)) return;
      const username = cleanLine(cfg.name, 32).toLowerCase();
      if (!USERNAME_RE.test(username) || this.nameTaken(username, cfg.name)) return;
      if (cfg.owner !== SHARED && !this.db.users[cfg.owner]) return;
      const a = this.newAgentRecord({ ...cfg, kind: "bridge" }, cfg.owner, username);
      a.tier = i;
      a.pass = null;
      if (cfg.pick) a.pick = { ...cfg.pick };
      this.db.agents[a.id] = a;
    });
    this.splitShared(defaultAgents);
    this.mergeCodexIntoGpt();
    for (const a of Object.values(this.db.agents)) this.migrateAgent(a);
    // Tắt cho mượn (một lần): agent chỉ chạy theo lệnh của chủ tài khoản, không ai dùng tài khoản của người kia.
    if (!this.db.noLending) {
      for (const room of Object.values(this.db.rooms)) room.share = {};
      this.db.noLending = true;
    }
    // Cho mượn mặc định là KHÔNG, chỉ bật khi người chủ tick: tắt cho mượn GPT đã bật trước đây (một lần).
    if (!this.db.lendReset1) {
      for (const u of Object.values(this.db.users)) u.lendGpt = false;
      this.db.lendReset1 = true;
    }
    for (const room of Object.values(this.db.rooms)) this.recoverRoom(room);
    if (!Object.keys(this.db.rooms).length && Object.keys(this.db.users).length) this.createRoom(null, "Project chung");
    this.store.save();
  }

  // Bản cũ có agent dùng chung (Antigravity, GPT-BSN, Dot; Codex-BSN gộp vào GPT ở bước sau): tách thành mỗi người một con.
  // Con cũ (giữ project, lịch sử, đăng nhập trên máy) thành của Quyền (…2); tạo con mới cho Đức (…1).
  splitShared(defaultAgents) {
    const SPLITS = [["Antigravity", "Antigravity-PRO1", "Antigravity-PRO2"], ["GPT-BSN", "GPT-BSN1", "GPT-BSN2"], ["Dot", "Dot1", "Dot2"]];
    for (const [oldName, n1, n2] of SPLITS) {
      const old = Object.values(this.db.agents).find((a) => a.name === oldName && a.owner === SHARED);
      const c1 = defaultAgents.find((c) => c.name === n1), c2 = defaultAgents.find((c) => c.name === n2);
      if (!old || !c1 || !c2 || !this.db.users[c2.owner]) continue;
      const u2 = n2.toLowerCase();
      Object.assign(old, { name: n2, owner: c2.owner, model: c2.model });
      if (!this.nameTaken(u2, n2, old.id)) old.username = u2;
      const u1 = n1.toLowerCase();
      if (!this.db.users[c1.owner] || this.nameTaken(u1, n1)) continue;
      const a = this.newAgentRecord({ ...c1, kind: "bridge" }, c1.owner, u1);
      a.tier = old.tier;
      a.pass = null;
      old.tier += 0.5;
      this.db.agents[a.id] = a;
      for (const room of Object.values(this.db.rooms)) if (room.agentIds.includes(old.id) && !room.agentIds.includes(a.id)) room.agentIds.push(a.id);
    }
  }

  // ChatGPT và Codex chạy chung một tài khoản Business, chung hạn mức: gộp Codex vào con GPT cùng chủ.
  // GPT vào thay chỗ Codex trong project và nhận lại các việc của Codex. Chọn model code (GPT-6 Luna) ở ô model.
  mergeCodexIntoGpt() {
    for (const codex of Object.values(this.db.agents).filter((a) => a.family === "codex")) {
      // Codex dùng chung của bản cũ đi theo GPT dùng chung cũ, nay là của Quyền (GPT-BSN2).
      const owner = codex.owner === SHARED ? this.db.agents[Object.keys(this.db.agents).find((id) => this.db.agents[id].name === "GPT-BSN2")]?.owner : codex.owner;
      const gpt = Object.values(this.db.agents).find((a) => a.family === "gpt" && a.owner === owner);
      if (!gpt) continue;
      for (const room of Object.values(this.db.rooms)) {
        if (room.agentIds.includes(codex.id)) {
          room.agentIds = room.agentIds.filter((id) => id !== codex.id);
          if (!room.agentIds.includes(gpt.id)) room.agentIds.push(gpt.id);
        }
        for (const t of room.tasks || []) if (t.agentId === codex.id) t.agentId = gpt.id;
      }
      for (const [t, s] of Object.entries(this.db.sessions)) if (s.kind === "agent" && s.id === codex.id) delete this.db.sessions[t];
      delete this.db.agents[codex.id];
    }
  }

  // Dữ liệu từ bản cũ (v0.2) hoặc sau khi server khởi động lại giữa chừng.
  migrateAgent(a) {
    if (a.level && !a.pick) a.pick = { model: "gemini-4-neon", effort: a.level === "neon-high" ? "high" : "medium" };
    if (a.pick?.model === "gemini-4-hydrogen") a.pick.model = "gemini-helium"; // Hydrogen đã bị bỏ
    delete a.level;
    a.role ??= "worker";
    a.family ??= "other";
    a.tier ??= 50;
    a.limit ??= { tokens: 300000, hours: 5 };
    a.usageLog ??= [];
    a.stats ??= { approved: 0, revised: 0, failed: 0 };
  }

  recoverRoom(room) {
    room.settings ??= { rounds: 3, paused: false };
    room.phase ??= "discussion";
    room.debateRounds ??= 0;
    room.cycle ??= 0;
    room.tasks ??= [];
    room.memory ??= "";
    room.journal ??= [];
    let interrupted = false;
    for (const t of room.tasks) {
      if (t.status === "running") { t.status = "pending"; interrupted = true; }
      // Đã có kết quả (bước cuối là "làm xong") thì giữ để Antigravity kiểm tra tiếp, không bắt làm lại.
      // (Bản trước đưa việc "check" về "pending" khi khởi động lại: sửa lại luôn những việc đó.)
      const last = t.steps?.at(-1);
      if (t.status === "pending" && last?.stage === "work" && last.verdict === "ok" && t.result) { t.status = "check"; interrupted = true; }
    }
    const back = { planning: "discussion", reporting: "working", evaluating: "review" }[room.phase];
    if (back) { room.phase = back; interrupted = true; }
    if (room.phase === "working") {
      room.settings.paused = true;
      if (interrupted) this.system(room, "Server vừa khởi động lại khi đang làm việc. Công việc đang tạm dừng; gõ /resume để chạy tiếp.", "main", false);
    }
  }

  // ---------- đăng nhập ----------
  // Người chỉ huy đăng nhập được bằng tên đăng nhập (nsquyen3003) hoặc tên hiển thị (Quyền, quyen, QUYEN):
  // không phân biệt hoa thường, có dấu hay không dấu.
  findUser(name) {
    const key = foldName(name);
    if (!key) return null;
    return this.db.users[key] || Object.values(this.db.users).find((u) => foldName(u.username) === key || foldName(u.displayName) === key) || null;
  }

  login(username, password, kind) {
    username = cleanLine(username, 32).toLowerCase();
    const rec = kind === "agent"
      ? Object.values(this.db.agents).find((a) => a.username === username && a.kind === "bridge")
      : this.findUser(username);
    if (!rec || !verifyPassword(password, rec.pass)) return null;
    const token = newId(24);
    this.db.sessions[token] = { kind, id: kind === "agent" ? rec.id : rec.username, exp: Date.now() + SESSION_DAYS * 864e5 };
    this.store.save();
    return { token, rec };
  }

  session(token) {
    const s = token && this.db.sessions[token];
    if (!s) return null;
    if (s.exp < Date.now()) { delete this.db.sessions[token]; this.store.save(); return null; }
    const rec = s.kind === "agent" ? this.db.agents[s.id] : s.kind === "host" ? this.db.hosts[s.id] : this.db.users[s.id];
    return rec ? { kind: s.kind, rec } : null;
  }

  logout(token) {
    delete this.db.sessions[token];
    this.store.save();
  }

  changePassword(user, oldPw, newPw) {
    if (!verifyPassword(oldPw, user.pass)) throw new Error("Mật khẩu cũ không đúng.");
    if (String(newPw).length < 8) throw new Error("Mật khẩu mới cần ít nhất 8 ký tự.");
    if (newPw === oldPw || this.defaultPasswords.has(String(newPw))) throw new Error("Mật khẩu mới phải khác mật khẩu cũ và khác mật khẩu mặc định.");
    user.pass = hashPassword(newPw);
    user.changedPassword = true;
    this.store.save();
  }

  nameTaken(username, displayName, exceptAgentId) {
    const u = String(username).toLowerCase(), d = String(displayName).toLowerCase();
    return Object.values(this.db.users).some((x) => x.username === u || x.displayName.toLowerCase() === d)
      || Object.values(this.db.agents).some((x) => x.id !== exceptAgentId && (x.username === u || x.name.toLowerCase() === d));
  }

  ownerName(owner) {
    return owner === SHARED ? "Chung" : this.db.users[owner]?.displayName || owner;
  }

  // Tài khoản dùng chung thì cả hai người đều quản lý được.
  canManage(user, agent) {
    return agent.owner === user.username || agent.owner === SHARED;
  }

  // ---------- tài khoản agent ----------
  newAgentRecord(cfg, owner, username) {
    const kind = ["bridge", "claude", "demo"].includes(cfg.kind) ? cfg.kind : "bridge";
    const name = cleanLine(cfg.name, 30).replace(/[@\s]+/g, "-");
    const tokens = Number(cfg.limitTokens);
    return {
      id: newId(4), name, username, owner, kind,
      role: ROLES[cfg.role] ? cfg.role : "worker",
      family: familyOf(cfg.family) || "other",
      tier: 50,
      persona: clean(cfg.persona, 600),
      model: kind === "claude" ? cleanLine(cfg.model, 60) || "claude-opus-5-5" : cleanLine(cfg.model, 60),
      effort: ["low", "medium", "high"].includes(cfg.effort) ? cfg.effort : "low",
      limit: { tokens: Number.isFinite(tokens) && tokens >= 0 ? tokens : 300000, hours: Number(cfg.limitHours) || 5 },
      usageLog: [], stats: { approved: 0, revised: 0, failed: 0 },
      pass: null,
      seed: Object.keys(this.db.agents).length,
      createdAt: Date.now(),
    };
  }

  createAgent(owner, cfg) {
    const kind = ["bridge", "claude", "demo"].includes(cfg.kind) ? cfg.kind : "bridge";
    const username = kind === "bridge" ? cleanLine(cfg.username, 32).toLowerCase() : `agent-${newId(4)}`;
    if (!cleanLine(cfg.name, 30)) throw new Error("Agent cần có tên hiển thị.");
    if (kind === "bridge") {
      if (!USERNAME_RE.test(username)) throw new Error("Tên đăng nhập của agent: 3-32 ký tự, chỉ gồm chữ thường, số, dấu . _ -");
      if (String(cfg.password || "").length < 8) throw new Error("Mật khẩu của agent cần ít nhất 8 ký tự.");
    }
    const agent = this.newAgentRecord({ ...cfg, kind }, cfg.shared ? SHARED : owner.username, username);
    if (!agent.name) throw new Error("Agent cần có tên hiển thị.");
    if (this.nameTaken(username, agent.name)) throw new Error("Tên đăng nhập hoặc tên hiển thị này đã có người dùng.");
    if (kind === "bridge") agent.pass = hashPassword(cfg.password);
    this.db.agents[agent.id] = agent;
    this.store.save();
    this.broadcastGlobal();
    return agent;
  }

  agentFor(user, agentId) {
    const agent = this.db.agents[agentId];
    if (!agent) throw new Error("Không tìm thấy agent.");
    if (!this.canManage(user, agent)) throw new Error("Đây là tài khoản agent của người kia.");
    return agent;
  }

  setAgentPassword(user, agentId, password) {
    const agent = this.agentFor(user, agentId);
    if (agent.kind !== "bridge") throw new Error("Chỉ agent đăng nhập từ máy mới cần mật khẩu.");
    if (String(password || "").length < 8) throw new Error("Mật khẩu của agent cần ít nhất 8 ký tự.");
    agent.pass = hashPassword(password);
    for (const [t, s] of Object.entries(this.db.sessions)) if (s.kind === "agent" && s.id === agent.id) delete this.db.sessions[t];
    this.agentConns.get(agent.id)?.close(4003, "password changed");
    this.store.save();
    this.broadcastGlobal();
  }

  // Hạn mức là thông tin chung của nhóm: cả hai người chỉ huy đều chỉnh được.
  setAgentLimit(agentId, tokens, hours) {
    const agent = this.db.agents[agentId];
    if (!agent) throw new Error("Không tìm thấy agent.");
    tokens = Math.round(Number(tokens));
    hours = Number(hours) || agent.limit.hours;
    if (!Number.isFinite(tokens) || tokens < 0) throw new Error("Hạn mức phải là số token ≥ 0 (0 = không giới hạn).");
    if (hours < 1 || hours > 24 * 7) throw new Error("Khung thời gian từ 1 đến 168 giờ.");
    agent.limit = { tokens, hours };
    this.store.save();
    this.broadcastGlobal();
  }

  setAgentModel(user, agentId, model, effort) {
    const agent = this.db.agents[agentId];
    const cat = agent && catalogOf(agent);
    if (!cat) throw new Error("Agent này không chọn được model.");
    if (!this.canManage(user, agent)) throw new Error("Đây là tài khoản AI của người kia.");
    if (!MODEL_CATALOG[cat].some((m) => m.id === model) || !EFFORTS[effort]) throw new Error("Model hoặc mức không hợp lệ.");
    agent.pick = { model, effort: atLeast(model, effort) };
    this.store.save();
    for (const room of this.roomsOf(agent)) this.system(room, `${agent.name} chuyển sang ${pickOf(agent).label} (áp dụng từ lượt trả lời tiếp theo).`);
    this.broadcastGlobal();
  }

  // Đổi effort ngay ở hàng công nhân, giữ nguyên model đang chọn.
  setAgentEffort(user, agentId, effort) {
    const cur = pickOf(this.db.agents[agentId] || {});
    if (!cur) throw new Error("Agent này không chọn được effort.");
    this.setAgentModel(user, agentId, cur.model, effort);
  }

  // ---------- Dot nối qua MCP (ChatGPT gọi vào app) ----------
  mcpLink(user, agentId, reset = false) {
    const agent = this.db.agents[agentId];
    if (!agent || agent.family !== "dot") throw new Error("Chỉ Dot nối qua MCP.");
    if (!this.canManage(user, agent)) throw new Error("Đây là tài khoản AI của người kia.");
    if (!agent.mcpToken || reset) agent.mcpToken = newId(24); // đổi mã thì link cũ hết dùng
    this.store.save();
    this.broadcastGlobal();
    return agent.mcpToken;
  }

  // Gõ cửa Dot: Dot không tự biết có việc mới, nên server chạy lệnh DOT_WAKE_CMD (VD dot_waker.py mở ChatGPT
  // nhắn Dot "kiểm tra Agent Roundtable"). Chỉ cho agent có tên trong DOT_WAKE_AGENTS. Gộp các lần gõ gần nhau
  // (DOT_WAKE_GAP_MS, mặc định 3 phút): trong khoảng đó chỉ gõ thêm đúng một lần ở cuối khoảng. Chờ thêm
  // DOT_WAKE_SETTLE_MS (mặc định 5 giây) để các việc giao cùng lúc chỉ gõ một lần.
  canWakeDot(agent) {
    const names = String(process.env.DOT_WAKE_AGENTS || "").split(",").map((s) => s.trim());
    return this.hosts.canWake(agent) || (!!(process.env[`DOT_WAKE_CMD_${agent.name}`] || process.env.DOT_WAKE_CMD) && names.includes(agent.name));
  }

  wakeDot(agent) {
    const cmd = process.env[`DOT_WAKE_CMD_${agent.name}`] || process.env.DOT_WAKE_CMD; // mỗi Dot một trang/tài khoản riêng
    const names = String(process.env.DOT_WAKE_AGENTS || "").split(",").map((s) => s.trim()).filter(Boolean);
    // Máy chạy agent của chủ Dot đã đặt lệnh gõ cửa (--dot-wake): nhờ máy đó gõ, kể cả khi server ở Cloudflare.
    if (!this.hosts.canWake(agent) && (!cmd || !names.includes(agent.name))) return false;
    const gap = Number(process.env.DOT_WAKE_GAP_MS) || 180_000;
    const w = (this.wakes ||= new Map()).get(agent.id) || { last: 0, timer: null };
    this.wakes.set(agent.id, w);
    if (w.timer) return true; // đã hẹn gõ ở cuối khoảng
    const settle = Number(process.env.DOT_WAKE_SETTLE_MS) || 5000;
    const wait = Math.max(settle, w.last + gap - Date.now());
    const run = () => {
      w.timer = null;
      w.last = Date.now();
      if (this.hosts.wake(agent)) return console.log(new Date().toISOString(), "nhờ máy chạy agent gõ cửa", agent.name);
      if (!cmd || !names.includes(agent.name)) return;
      try {
        const p = spawn(cmd.replaceAll("{agent}", agent.name), { shell: true, detached: true, stdio: "ignore", windowsHide: true });
        p.on("error", (e) => console.error("gõ cửa Dot", e.message));
        p.unref();
        console.log(new Date().toISOString(), "gõ cửa", agent.name);
      } catch (e) {
        console.error("gõ cửa Dot", e.message);
      }
    };
    w.timer = setTimeout(run, wait);
    return true;
  }

  // Nhiệm vụ đang chờ Dot làm (qua MCP).
  mcpTasks(agent) {
    return this.roomsOf(agent).flatMap((room) => this.cycleTasks(room).filter((t) => t.agentId === agent.id && t.status === "running" && t.viaMcp).map((t) => ({ room, t })));
  }

  findMcpTask(agent, taskId) {
    for (const room of this.roomsOf(agent)) {
      const t = this.cycleTasks(room).find((x) => x.id === taskId && x.agentId === agent.id && ["running", "pending"].includes(x.status));
      if (t) return { room, t };
    }
    return null;
  }

  // Dot nộp kết quả: đi tiếp như kết quả của bridge (Antigravity kiểm tra → Claude duyệt).
  submitMcpTask(agent, taskId, result) {
    const found = this.findMcpTask(agent, taskId);
    if (!found) throw new Error("Không có nhiệm vụ này đang chờ bạn (có thể đã bị huỷ hoặc giao cho agent khác). Gọi check_inbox để xem lại.");
    const { room, t } = found;
    t.result = clean(result, 20000) || "(không có kết quả)";
    t.status = "check";
    t.viaMcp = false;
    this.step(t, "work", agent, "ok", t.result);
    this.postAgent(room, agent, `Kết quả "${t.title}":\n${t.result}`, "work", 20000);
    this.store.save();
    this.broadcastGlobal();
    this.pump(room);
    return { room, t };
  }

  agentByMcpToken(token) {
    if (!/^[a-f0-9]{48}$/.test(String(token))) return null;
    return Object.values(this.db.agents).find((a) => a.mcpToken && sameToken(a.mcpToken, token)) || null;
  }

  deleteAgent(user, agentId) {
    const agent = this.db.agents[agentId];
    if (!agent) return;
    if (!this.canManage(user, agent)) throw new Error("Bạn chỉ xoá được agent của bạn hoặc agent dùng chung.");
    if (agent.hostId) this.hosts.stopAgent(user, agentId);
    for (const room of Object.values(this.db.rooms)) if (room.agentIds.includes(agentId)) this.removeFromRoom(user, room.id, agentId);
    this.agentConns.get(agentId)?.close(4000, "deleted");
    for (const [t, s] of Object.entries(this.db.sessions)) if (s.kind === "agent" && s.id === agentId) delete this.db.sessions[t];
    delete this.db.agents[agentId];
    (this.db.removedAgents ||= []).push(agent.name); // không tự sinh lại từ config
    this.store.save();
    this.broadcastGlobal();
  }

  isOnline(agent) {
    return agent.kind !== "bridge" || this.agentConns.has(agent.id);
  }

  // ---------- project (bên trong vẫn gọi là room) ----------
  // Đổi tên project. Thư mục file project trên máy giữ tên cũ (ghi vào room.dirName) để không tách đôi file.
  renameRoom(user, roomId, name) {
    const room = this.room(roomId);
    const next = cleanLine(name, 60);
    if (!next) throw new Error("Tên project không được để trống.");
    if (next === room.name) return;
    room.dirName ??= projectDirName(room);
    const old = room.name;
    room.name = next;
    this.system(room, `${user.displayName} đổi tên project "${old}" thành "${next}".`);
    this.store.save();
    this.broadcastGlobal();
  }

  createRoom(user, name, agentIds = []) {
    const room = {
      id: newId(5), name: cleanLine(name, 60) || "Project mới", createdBy: user?.username || null,
      createdAt: Date.now(), agentIds: [], messages: [], settings: { rounds: DEBATE_ROUNDS_NEEDED, paused: false },
      phase: "discussion", debateRounds: 0, cycle: 0, tasks: [], memory: "", journal: [],
    };
    this.db.rooms[room.id] = room;
    if (user) this.system(room, `${user.displayName} đã tạo project "${room.name}".`);
    for (const id of agentIds || []) if (this.db.agents[id] && user) this.inviteToRoom(user, room.id, id);
    this.store.save();
    this.broadcastGlobal();
    return room;
  }

  // Cả hai người chỉ huy gọi được mọi agent (của mình, của người kia, hay dùng chung) vào project.
  inviteToRoom(user, roomId, agentId) {
    const room = this.room(roomId), agent = this.db.agents[agentId];
    if (!agent) throw new Error("Không tìm thấy agent.");
    if (room.agentIds.includes(agentId)) return;
    if (room.agentIds.length >= MAX_AGENTS_PER_ROOM) throw new Error(`Tối đa ${MAX_AGENTS_PER_ROOM} agent mỗi project.`);
    room.agentIds.push(agentId);
    this.status(room, agent, this.isOnline(agent)
      ? `${user.displayName} đã gọi ${agent.name} vào project · đã kết nối`
      : `${user.displayName} đã gọi ${agent.name} vào project · chưa kết nối (agent cần đăng nhập)`);
    this.store.save();
    this.broadcastGlobal();
    this.pump(room);
  }

  removeFromRoom(user, roomId, agentId) {
    const room = this.room(roomId), agent = this.db.agents[agentId];
    if (!room.agentIds.includes(agentId)) return;
    this.stopRun(room.id);
    room.agentIds = room.agentIds.filter((id) => id !== agentId);
    this.system(room, `${user.displayName} đã mời ${agent?.name || "agent"} ra khỏi project.`);
    this.store.save();
    this.broadcastGlobal();
    this.pump(room);
  }

  room(id) {
    const r = this.db.rooms[id];
    if (!r) throw new Error("Không tìm thấy project.");
    return r;
  }

  roomAgents(room) {
    return room.agentIds.map((id) => this.db.agents[id]).filter(Boolean);
  }

  // ---------- nhờ việc: người kia đồng ý thì lệnh chạy dưới tên họ, trên tài khoản của họ ----------
  createRequest(user, room, text, to) {
    const target = this.db.users[to];
    if (!target || to === user.username) return;
    const req = { id: newId(4), from: user.username, to, text: clean(text, 4000), ts: Date.now() };
    (room.requests ||= []).push(req);
    room.requests.splice(0, Math.max(0, room.requests.length - 30));
    this.system(room, `${user.displayName} nhờ ${target.displayName}: "${req.text}". Chờ ${target.displayName} đồng ý thì lệnh chạy dưới tên ${target.displayName}, bằng agent của ${target.displayName}.`);
    this.store.save();
    this.broadcastGlobal();
    return req;
  }

  answerRequest(user, roomId, requestId, accept) {
    const room = this.room(roomId);
    const req = (room.requests || []).find((r) => r.id === requestId);
    if (!req) throw new Error("Lời nhờ này không còn.");
    const from = this.db.users[req.from], to = this.db.users[req.to];
    if (user.username === req.from && !accept) {
      room.requests = room.requests.filter((r) => r !== req);
      this.system(room, `${from.displayName} huỷ lời nhờ "${req.text}".`);
    } else if (user.username !== req.to) {
      throw new Error(`Chỉ ${to.displayName} đồng ý hoặc từ chối được lời nhờ này.`);
    } else {
      room.requests = room.requests.filter((r) => r !== req);
      if (!accept) this.system(room, `${to.displayName} từ chối lời nhờ của ${from.displayName}: "${req.text}".`);
      else {
        this.system(room, `${to.displayName} đồng ý lời nhờ của ${from.displayName}. Lệnh chạy dưới tên ${to.displayName}.`);
        if (req.text.startsWith("/")) this.onCommand(to, room, req.text);
        else this.onHumanSay(to, room.id, req.text, from.displayName);
      }
    }
    this.store.save();
    this.broadcastGlobal();
  }

  // ---------- ai được dùng agent nào ----------
  // Mặc định không ai cho mượn: agent chỉ chạy theo lệnh của chủ tài khoản (actor = người nhắn / người gọi trưởng nhóm),
  // nhưng mọi agent trong project vẫn đọc chung chat, sổ tay và luồng làm việc. Cho mượn chỉ khi chủ bật tay.
  shareOf(room, owner) {
    return owner === SHARED || !!room.share?.[owner];
  }

  usable(room, agent, actor) {
    if (!agent) return false;
    if (this.shareOf(room, agent.owner)) return true;
    // Chủ bật "cho mượn GPT": người kia tag và giao việc được cho GPT/Luna của chủ (không gồm Claude, Antigravity, Dot).
    if (agent.family === "gpt" && this.db.users[agent.owner]?.lendGpt) return true;
    return actor ? agent.owner === actor : agent.owner === room.createdBy;
  }

  // Người đã giao việc: việc chỉ được làm bằng agent của người đó.
  actorOf(room, t) {
    return t?.by || room.cycleBy || room.createdBy || null;
  }

  setLendGpt(user, on) {
    const u = this.db.users[user.username];
    if (!u) return;
    u.lendGpt = !!on;
    const names = Object.values(this.db.agents).filter((a) => a.owner === u.username && a.family === "gpt").map((a) => a.name).join(", ");
    for (const room of Object.values(this.db.rooms)) if (room.agentIds.some((id) => this.db.agents[id]?.owner === u.username && this.db.agents[id]?.family === "gpt"))
      this.system(room, `${u.displayName} ${on ? "cho" : "ngừng cho"} mượn GPT (${names}): ${on ? "người kia tag và giao việc được cho các con này" : "chỉ " + u.displayName + " gọi được"}.`);
    this.store.save();
    this.broadcastGlobal();
    this.pumpAll();
  }

  setShare(user, roomId, on) {
    const room = this.room(roomId);
    (room.share ||= {})[user.username] = !!on;
    this.system(room, `${user.displayName} ${on ? "cho mượn" : "ngừng cho mượn"} agent trong project này.`);
    this.store.save();
    this.broadcastGlobal();
    this.pumpAll();
  }

  findAgentInRoom(room, name) {
    const n = String(name || "").replace(/^@/, "").toLowerCase();
    return this.roomAgents(room).find((a) => a.name.toLowerCase() === n);
  }

  // ---------- tin nhắn ----------
  post(room, msg, broadcast = true) {
    const full = { id: newId(6), ts: Date.now(), thread: "main", ...msg };
    room.messages.push(full);
    if (room.messages.length > 20000) room.messages.splice(0, room.messages.length - 20000); // chặn an toàn; bình thường sổ tay nén trước
    this.roomTok.set(room.id, this.tokensOf(room) + messageTokens(full));
    if (this.tokensOf(room) > COMPACT_TOKENS) this.scheduleCompact(room);
    this.store.save();
    if (broadcast) this.broadcastRoom(room.id, { type: "message", roomId: room.id, msg: full });
    return full;
  }

  system(room, text, thread = "main", broadcast = true) {
    return this.post(room, { kind: "system", authorName: "Hệ thống", text, thread }, broadcast);
  }

  status(room, agent, text) {
    return this.post(room, { kind: "status", agentId: agent.id, online: this.isOnline(agent), authorName: agent.name, text });
  }

  // Tin của người chỉ huy: lệnh hoặc lời nói. Lệnh và tin có @tag NGẮT agent đang nói ở chat chung;
  // tin thường (Đức và Quyền nói chuyện) không gọi agent nào, đợt phản biện đang chạy vẫn tiếp và đọc được tin mới.
  // Việc đang làm ở luồng làm việc chỉ dừng khi có /stop.
  onHumanSay(user, roomId, rawText, via = null) {
    const room = this.room(roomId);
    const text = clean(rawText, 4000);
    if (!text) return;
    if (text.startsWith("/") || /@[\p{L}\p{N}]/u.test(text)) this.stopRun(room.id);
    if (text.startsWith("/")) return this.onCommand(user, room, text);
    this.post(room, { kind: "human", authorId: user.username, authorName: user.displayName, text, ...(via ? { via } : {}) });
    if (room.settings.paused) return;
    const names = [...new Set([...text.matchAll(/@([\p{L}\p{N}_\-.]+)/gu)].map((m) => m[1]))];
    const mentioned = [];
    const askOwners = new Set();
    for (const n of names) {
      const a = this.findAgentInRoom(room, n);
      const anywhere = !a && Object.values(this.db.agents).find((x) => x.name.toLowerCase() === n.toLowerCase());
      // Tag để hỏi/bàn/phản biện: agent của ai cũng trả lời luôn. Chỉ "chạy hộ" (gọi trưởng nhóm của người kia
      // phân việc/đánh giá, giao nhiệm vụ) mới cần chủ đồng ý.
      if (a && this.isOnline(a)) mentioned.push(a);
      else if (a?.mcpToken) {
        // Dot chạy trong ChatGPT: cất tin vào hộp thư, Dot đọc qua MCP rồi tự trả lời vào chat.
        (a.inbox ||= []).push({ roomId: room.id, roomName: room.name, from: user.displayName, text, ts: Date.now() });
        a.inbox.splice(0, Math.max(0, a.inbox.length - 20));
        const woke = this.wakeDot(a);
        this.system(room, woke
          ? `Đã chuyển tin cho ${a.name} và tự gõ cửa ${a.name} trong ChatGPT. Khoảng 1-2 phút ${a.name} sẽ trả lời vào đây.`
          : `Đã chuyển tin cho ${a.name} (chạy trong ChatGPT). Nhắn ${a.name} trong ChatGPT: "kiểm tra Agent Roundtable", làm xong ${a.name} sẽ trả lời vào đây.`);
        this.store.save();
        this.broadcastGlobal();
      } else if (a) this.system(room, `${a.name} chưa kết nối nên chưa trả lời được. Đăng nhập agent này ở mục "Tất cả agent".`);
      else if (anywhere) this.system(room, `${anywhere.name} chưa có trong project này. Bấm "gọi vào project" ở mục "Tất cả agent" rồi tag lại.`);
    }
    for (const owner of askOwners) this.createRequest(user, room, text, owner);
    if (mentioned.length) return this.startRun(room, { mentioned, actor: user.username });
    if (askOwners.size) return;
    // Đã tag agent nhưng không agent nào trả lời được (chưa kết nối / chưa vào project): không tự mở tranh luận.
    if (names.some((n) => Object.values(this.db.agents).some((x) => x.name.toLowerCase() === n.toLowerCase()))) return;
    // Tin thường: agent không tự trả lời (không tốn hạn mức). Muốn agent tranh luận thì bấm "Phản biện" (/phanbien),
    // muốn hỏi riêng thì @tag, sau đợt làm việc muốn agent đã làm trả lời góp ý thì /qa.
  }

  // Bật phản biện: những agent được chọn (mặc định mọi agent đang kết nối) tranh luận với nhau, tối đa 3 đợt.
  // Dot chạy trong ChatGPT nên không nói theo lượt: nhận lời mời vào hộp thư, đọc chat rồi góp ý khi kiểm tra.
  startDebate(user, roomId, { agentIds, rounds } = {}) {
    const room = this.room(roomId);
    if (!["discussion", "review"].includes(room.phase)) throw new Error("Đang phân việc/làm việc. Chờ xong hoặc /stop rồi mới phản biện.");
    const n = Math.max(1, Math.min(MAX_DEBATE_ROUNDS, parseInt(rounds, 10) || room.settings.rounds || MAX_DEBATE_ROUNDS));
    const picked = Array.isArray(agentIds) && agentIds.length ? agentIds.map((id) => this.db.agents[id]).filter((a) => a && room.agentIds.includes(a.id)) : null;
    if (picked && !picked.length) throw new Error("Chọn ít nhất một agent trong project.");
    if (picked) room.debatePick = picked.map((a) => a.id);
    const pool = picked || this.roomAgents(room);
    for (const dot of pool.filter((a) => a.mcpToken && !this.isOnline(a))) {
      (dot.inbox ||= []).push({ roomId: room.id, roomName: room.name, from: user.displayName, ts: Date.now(),
        text: `Mời ${dot.name} vào đợt phản biện: đọc chat chung của project rồi góp ý, phản biện ý của các agent khác (post_reply).` });
      dot.inbox.splice(0, Math.max(0, dot.inbox.length - 20));
      this.wakeDot(dot);
    }
    const debaters = picked ? picked.filter((a) => this.isOnline(a)) : null;
    const names = (picked || this.activeAgents(room, user.username, true)).map((a) => a.name).join(", ");
    this.system(room, `${user.displayName} bật phản biện ${n} đợt: ${names || "chưa có agent nào kết nối"}.`);
    this.stopRun(room.id);
    this.startRun(room, { actor: user.username, debaters, rounds: n });
    this.store.save();
    this.broadcastGlobal();
  }

  onCommand(user, room, text) {
    const [cmd, ...rest] = text.slice(1).split(/\s+/);
    const arg = rest.join(" ");
    const err = (t) => this.sendToUser(user, { type: "error", text: t });
    const target = (name = arg) => {
      const a = this.findAgentInRoom(room, name);
      if (!a) err(`Không có agent "${name}" trong project.`);
      return a;
    };
    switch (cmd.toLowerCase()) {
      case "stop": {
        this.stopWork(room);
        if (room.phase === "working") room.settings.paused = true;
        this.system(room, `${user.displayName} đã dừng tất cả agent${room.phase === "working" ? " và tạm dừng công việc. Gõ /resume để chạy tiếp, /report để trưởng nhóm báo cáo phần đã xong" : ""}.`);
        break;
      }
      case "pause": room.settings.paused = true; this.system(room, `${user.displayName} đã tạm dừng. Agent im lặng và không nhận việc mới cho tới khi có /resume.`); break;
      case "resume":
        room.settings.paused = false;
        this.system(room, `${user.displayName} cho phép agent tiếp tục.`);
        this.pump(room);
        break;
      case "phanbien": case "debate": this.startDebate(user, room.id, { rounds: arg }); break;
      case "qa": this.startRun(room, { qa: true, actor: user.username }); break;
      case "rounds": {
        const n = Math.max(1, Math.min(MAX_DEBATE_ROUNDS, parseInt(arg, 10) || 1));
        room.settings.rounds = n;
        this.system(room, `${user.displayName} đặt số vòng tranh luận mỗi tin là ${n}.`);
        break;
      }
      case "mute": case "unmute": {
        const a = target();
        if (a) {
          room.muted = (room.muted || []).filter((id) => id !== a.id);
          if (cmd === "mute") room.muted.push(a.id);
          this.system(room, `${user.displayName} đã ${cmd === "mute" ? "tắt" : "bật"} tiếng ${a.name}.`);
        }
        break;
      }
      case "kick": { const a = target(); if (a) this.removeFromRoom(user, room.id, a.id); break; }
      case "summary": this.startRun(room, { summary: true }); break;
      case "assign": case "evaluate": {
        const a = target(arg.replace(/^@/, ""));
        if (a && isLeader(a) && !this.usable(room, a, user.username)) { this.createRequest(user, room, text, a.owner); break; }
        if (a) this.callLeader(user, room, a, cmd.toLowerCase() === "assign" ? "plan" : "evaluate");
        break;
      }
      case "report": {
        if (room.phase !== "working") { err("Chỉ dùng /report khi đang làm việc."); break; }
        this.stopWork(room);
        for (const t of this.cycleTasks(room)) if (!TERMINAL.has(t.status)) t.status = "cancelled";
        room.settings.paused = false;
        this.system(room, `${user.displayName} yêu cầu báo cáo ngay. Nhiệm vụ chưa xong được đánh dấu "đã huỷ".`);
        this.pump(room);
        break;
      }
      case "discuss": {
        const busyWork = ["planning", "reporting", "evaluating"].includes(room.phase) || (room.phase === "working" && !room.settings.paused);
        if (busyWork) { err("Đang làm việc. Gõ /stop trước rồi mới /discuss."); break; }
        this.stopWork(room);
        for (const t of this.cycleTasks(room)) if (!TERMINAL.has(t.status)) t.status = "cancelled";
        room.phase = "discussion";
        room.debateRounds = 0;
        room.settings.paused = false;
        this.system(room, `${user.displayName} mở chủ đề thảo luận mới. Cần ${DEBATE_ROUNDS_NEEDED} đợt phản biện trước khi phân việc.`);
        break;
      }
      case "usage": {
        const m = arg.match(/^@?(\S+)\s+(\d{1,3})\s*%?$/);
        const a = m && target(m[1]);
        if (!m) { err("Cú pháp: /usage Tên-agent 85"); break; }
        if (a) {
          a.usageOverride = { pct: Math.min(100, Number(m[2])), ts: Date.now() };
          this.system(room, `${user.displayName} cập nhật hạn mức thật của ${a.name}: ${a.usageOverride.pct}%.`);
          this.checkQuota(a);
        }
        break;
      }
      case "compact":
        if (this.compacting.has(room.id)) { err("Đang nén ngữ cảnh rồi, đợi một chút."); break; }
        this.system(room, `${user.displayName} yêu cầu nén ngữ cảnh: tin cũ sẽ được tóm tắt vào Sổ tay.`);
        this.scheduleCompact(room, true);
        break;
      case "rules": case "help": this.sendToUser(user, { type: "notice", text: RULES_TEXT }); break;
      default: err(`Lệnh không rõ: /${cmd}. Gõ /rules để xem danh sách.`);
    }
    this.store.save();
    this.broadcastGlobal();
  }

  // ---------- thảo luận ở chat chung ----------
  stopRun(roomId) {
    const run = this.runs.get(roomId);
    if (!run) return;
    run.controller.abort();
    this.runs.delete(roomId);
    this.broadcastRoom(roomId, { type: "typing", roomId, agentId: null });
  }

  startRun(room, opts) {
    const run = { controller: new AbortController(), id: ++this.runCounter };
    this.runs.set(room.id, run);
    this.discuss(room, run, opts)
      .catch((e) => { if (e?.name !== "AbortError") console.error("run error", e); })
      .finally(() => {
        if (this.runs.get(room.id) === run) { this.runs.delete(room.id); this.broadcastRoom(room.id, { type: "typing", roomId: room.id, agentId: null }); }
      });
  }

  // debate = true: đợt phản biện ở chat chung, mọi agent trong project cùng tham gia (agent của cả hai người).
  // Không cho mượn chỉ chặn việc ra lệnh: tag agent của người kia, gọi trưởng nhóm của người kia, giao nhiệm vụ.
  activeAgents(room, actor, debate = false) {
    const muted = new Set(room.muted || []);
    return this.roomAgents(room).filter((a) => !muted.has(a.id) && this.isOnline(a) && (debate || this.usable(room, a, actor)));
  }

  async discuss(room, run, { mentioned = [], summary = false, qa = false, actor, debaters: chosen = null, rounds = room.settings.rounds }) {
    const signal = run.controller.signal;
    const active = this.activeAgents(room, actor);

    if (summary) {
      const speaker = active.find((a) => a.kind !== "demo") || active[0];
      if (speaker) await this.turn(room, speaker, signal, "Người chỉ huy yêu cầu TÓM TẮT. Liệt kê: các ý chính đã nêu, điểm đồng thuận, điểm còn tranh cãi, và các câu hỏi cần người chỉ huy quyết định. Không quyết định thay họ.", 1);
      return;
    }

    const direct = mentioned.filter((a) => this.isOnline(a));
    if (direct.length) {
      const spoke = new Set(direct.map((a) => a.id));
      for (const agent of direct) {
        if (signal.aborted || room.settings.paused) return;
        const posted = await this.turn(room, agent, signal, this.canRelay(agent) ? MENTION_INSTRUCTION + LEADER_RELAY_NOTE : MENTION_INSTRUCTION, 1, "mention");
        // Người chỉ huy nhờ trưởng nhóm gọi các agent: trưởng nhóm tag ai thì người đó được trao lượt.
        // Chỉ một bước (agent được chuyển lời không chuyển tiếp nữa), nên agent không tự gọi nhau vòng vòng.
        if (posted && this.canRelay(agent)) await this.relayFromLeader(room, agent, actor, spoke, signal);
      }
      return;
    }

    if (qa) {
      // Agent thực thi (GPT, Codex, Gemini) trả lời góp ý bằng phần hạn mức dự phòng; trưởng nhóm để dành cho bước đánh giá.
      const answerers = active.filter((a) => QA_FAMILIES.has(a.family) && !isLeader(a) && usagePct(a) < 100);
      const worked = new Set(this.cycleTasks(room).map((t) => t.agentId));
      const pick = answerers.some((a) => worked.has(a.id)) ? answerers.filter((a) => worked.has(a.id)) : answerers;
      if (!pick.length) return this.system(room, "Không có agent GPT/Codex/Gemini nào đang kết nối để trả lời. Gọi tên agent bằng @Tên, hoặc /evaluate Tên để trưởng nhóm đánh giá.");
      for (const agent of pick) {
        if (signal.aborted || room.settings.paused) return;
        await this.turn(room, agent, signal, INSTRUCTIONS.qa(), 1, "qa");
      }
      return;
    }

    // Đang tranh luận: agent đã dùng từ 90% hạn mức thì giữ phần còn lại, không tham gia.
    const debaters = (chosen || this.activeAgents(room, actor, true)).filter((a) => usagePct(a) < QUOTA_WARN);
    if (!debaters.length) return;
    const workers = rotate(debaters.filter((a) => !isLeader(a)), run.id);
    const leaders = debaters.filter(isLeader).sort((a, b) => a.tier - b.tier);
    const participants = [...workers, ...leaders]; // trưởng nhóm nói cuối mỗi đợt để tổng hợp

    for (let r = 1; r <= Math.min(rounds, MAX_DEBATE_ROUNDS); r++) {
      let spoke = 0;
      for (const agent of participants) {
        if (signal.aborted || room.settings.paused) return;
        if (!this.activeAgents(room, actor, true).includes(agent) || usagePct(agent) >= QUOTA_WARN) continue;
        const instruction = r === 1 && room.debateRounds === 0
          ? "Đức/Quyền vừa bật phản biện. Đọc cuộc trao đổi của họ ở trên rồi đến lượt bạn: đóng góp ý tưởng, nêu rủi ro, hoặc phản biện ý của agent khác ở trên."
          : `Đợt phản biện ${room.debateRounds + 1}. Phản hồi các agent khác ở trên: đồng ý chỗ nào, phản biện chỗ nào, còn thiếu gì. Đừng lặp lại ý đã có. Không có gì mới thì trả lời [PASS].`;
        if (await this.turn(room, agent, signal, instruction, r)) spoke++;
      }
      if (!spoke) break;
      if (room.phase === "discussion") {
        room.debateRounds++;
        this.broadcastGlobal();
        if (room.debateRounds === DEBATE_ROUNDS_NEEDED) {
          const leaders = this.roomAgents(room).filter(isLeader).map((a) => a.name).join(", ") || "Claude/Antigravity (chưa có trong project)";
          this.system(room, `Đã đủ ${DEBATE_ROUNDS_NEEDED} đợt phản biện. Đức hoặc Quyền có thể gọi trưởng nhóm phân việc: /assign Tên (${leaders}).`);
        }
      }
    }
  }

  // Chỉ Claude trưởng nhóm (Claude-PRO1, Claude-PRO2) được gọi agent khác; Antigravity (duyệt) thì không.
  canRelay(agent) {
    return agent?.role === "leader" && agent.family === "claude";
  }

  async relayFromLeader(room, leader, actor, spoke, signal) {
    const msg = [...room.messages].reverse().find((m) => m.kind === "agent" && m.authorId === leader.id);
    if (!msg) return;
    const human = this.db.users[actor]?.displayName || "người chỉ huy";
    const names = [...new Set([...msg.text.matchAll(/@([\p{L}\p{N}_\-.]+)/gu)].map((m) => m[1]))];
    const instruction = `${leader.name} (trưởng nhóm) vừa chuyển yêu cầu của ${human} tới bạn. Đọc tin của ${human} và tin của ${leader.name} ở cuối chat, rồi làm đúng phần dành cho bạn và trả lời ngắn gọn.`;
    const queue = [];
    for (const n of names.slice(0, 20)) {
      const a = this.findAgentInRoom(room, n);
      if (!a || a.id === leader.id || spoke.has(a.id) || (room.muted || []).includes(a.id)) continue;
      spoke.add(a.id);
      if (this.isOnline(a)) queue.push(a);
      else if (a.mcpToken) {
        (a.inbox ||= []).push({ roomId: room.id, roomName: room.name, from: `${leader.name} (chuyển lời ${human})`, text: msg.text, ts: Date.now() });
        a.inbox.splice(0, Math.max(0, a.inbox.length - 20));
        this.wakeDot(a);
      }
    }
    this.store.save();
    for (const a of queue) {
      if (signal.aborted || room.settings.paused) return;
      await this.turn(room, a, signal, instruction, 1, "mention");
    }
  }

  // Một lượt nói ở chat chung: hỏi agent rồi đăng câu trả lời.
  async turn(room, agent, signal, instruction, round, mode = "chat") {
    this.broadcastRoom(room.id, { type: "typing", roomId: room.id, agentId: agent.id, name: agent.name });
    let text;
    try {
      text = await this.ask(room, agent, { mode, instruction, signal, round, timeoutMs: CHAT_TIMEOUT_MS });
    } catch (e) {
      if (isAbort(e, signal)) throw aborted();
      this.system(room, `${agent.name} gặp lỗi: ${this.describeError(agent, e)}`);
      return false;
    }
    return this.postAgent(room, agent, text);
  }

  describeError(agent, e) {
    return agent.kind === "claude" ? describeClaudeError(e) : e?.message || String(e);
  }

  // Lớp bảo vệ bằng code: agent không thể mạo danh người hay agent khác.
  postAgent(room, agent, raw, thread = "main", max = 6000) {
    let text = clean(raw, max).replace(new RegExp(`^\\s*\\[?${escapeRe(agent.name)}\\]?\\s*[:：]\\s*`, "i"), "");
    if (!text || /^\[?PASS\]?\.?$/i.test(text)) return false;
    // Mở đầu tin bằng "Tên người/agent khác:" hoặc chèn nhãn [NGƯỜI CHỈ HUY] giả = viết thay lời họ.
    // Dòng "Duc: ..." ở GIỮA tin (tóm tắt, phản biện trích ý từng người, báo cáo) là hợp lệ: tin vẫn hiện dưới tên agent.
    const humans = Object.values(this.db.users).map((u) => u.displayName);
    const others = [...humans, ...this.roomAgents(room).filter((a) => a.id !== agent.id).map((a) => a.name)];
    // So không dấu, không phân biệt hoa thường: "Đức:" vẫn bị chặn dù tên hiển thị là "Duc".
    const starts = (n, flags) => (flags.includes("m") ? text.split("\n") : [text]).some((line) => {
      const f = foldName(line.replace(/^\s*\[?/, "")), k = foldName(n);
      return f.startsWith(k) && /^\]?[:：]/.test(f.slice(k.length));
    });
    const impersonates = others.some((n) => starts(n, "i")) || text.includes(`[${HUMAN_TAG}`);
    if (impersonates) {
      this.system(room, `Đã chặn một tin của ${agent.name} vì có dấu hiệu viết thay lời người khác.`, thread);
      return false;
    }
    this.post(room, { kind: "agent", authorId: agent.id, authorName: agent.name, ownerName: this.ownerName(agent.owner), text, thread });
    return true;
  }

  // ---------- gọi agent (mọi loại lượt đều qua đây) ----------
  async ask(room, agent, { mode, instruction, signal, round = 1, timeoutMs, task, ctx: given }) {
    if (signal?.aborted) throw aborted();
    const ctx = given || this.contextFor(room, agent, mode);
    let reply;
    if (agent.kind === "claude") {
      reply = { text: await claudeRespond({ agent, system: ctx.system, transcript: ctx.transcript, instruction, signal }) };
    } else if (agent.kind === "bridge") {
      reply = await this.bridgeRespond(agent, {
        roomId: room.id, roomName: room.name, projectId: room.id, projectName: room.name,
        ...ctx, instruction, round, mode,
      }, signal, timeoutMs);
    } else {
      const lastHuman = [...room.messages].reverse().find((m) => m.kind === "human")?.text;
      const lastAgent = [...room.messages].reverse().find((m) => m.kind === "agent" && m.authorId !== agent.id);
      const workers = this.roomAgents(room).filter((a) => !isLeader(a)).map((a) => a.name);
      reply = { text: await demoRespond({ agent, lastHuman, lastSpeaker: lastAgent?.authorName, round, signal, mode, task, workers }) };
    }
    if (signal?.aborted) throw aborted();
    const text = String(reply.text ?? "");
    const reported = Number(reply.usage);
    recordUsage(agent, reported > 0 ? reported : estimateTokens(ctx.system, ctx.transcript, instruction, text));
    this.store.save();
    this.checkQuota(agent);
    return text;
  }

  describeAgent(a, detailed) {
    const base = `${a.name} (${ROLES[a.role]}, của ${this.ownerName(a.owner)}${a.model ? `, ${a.model}` : ""}${a.persona ? `, vai riêng: ${a.persona.slice(0, 80)}` : ""})`;
    if (!detailed) return base;
    const pct = usagePct(a);
    const s = a.stats;
    return `${base}: ${this.isOnline(a) ? "đang kết nối" : "CHƯA KẾT NỐI"}, đã dùng ~${pct}% hạn mức${pct >= QUOTA_WARN ? " (KHÔNG GIAO VIỆC)" : ""}, ` +
      `kết quả trước: ${s.approved} đạt / ${s.revised} phải sửa / ${s.failed} không đạt${this.busy.has(a.id) ? ", đang bận một nhiệm vụ" : ""}`;
  }

  contextFor(room, agent, mode) {
    const leaderMode = ["plan", "review", "report", "evaluate"].includes(mode);
    const others = this.roomAgents(room).filter((a) => a.id !== agent.id).map((a) => this.describeAgent(a, leaderMode)).join(leaderMode ? "\n- " : "; ");
    const system = constitution({
      commanders: Object.values(this.db.users).filter((u) => u.role === "commander").map((u) => u.displayName),
      agentName: agent.name, agentOwner: this.ownerName(agent.owner), roster: leaderMode ? `\n- ${others}` : others,
      project: room.name, role: ROLES[agent.role],
    })
      + (agent.persona ? `\n\nVAI TRÒ RIÊNG CỦA BẠN (do ${this.ownerName(agent.owner)} đặt, không được trái hiến chương):\n${agent.persona}` : "")
      + (room.memory ? `\n\nBỘ NHỚ CỦA PROJECT "${room.name}" (chỉ dùng trong project này):\n${room.memory}` : "")
      + (room.journal?.length ? `\n\nSỔ TAY NHẬT KÝ CỦA PROJECT (tóm tắt phần chat cũ đã nén; đọc để hiểu bối cảnh trước):\n${journalContext(room.journal)}` : "");

    const header = `PROJECT "${room.name}" · giai đoạn: ${PHASES[room.phase]} · chu kỳ ${room.cycle}`;
    if (mode === "task" || mode === "handoff") {
      const mine = this.cycleTasks(room).filter((t) => t.agentId === agent.id).map((t) => `- "${t.title}": ${STATUS_VI[t.status]}`).join("\n");
      return { system, transcript: `${header}\n${mine ? `Nhiệm vụ của bạn trong chu kỳ này:\n${mine}` : ""}` };
    }
    const sections = [header];
    if (mode === "mention" && this.cycleTasks(room).length) sections.push("BẢNG NHIỆM VỤ HIỆN TẠI:\n" + this.taskTable(room));
    if (mode !== "review" && mode !== "check") sections.push("CHAT CHUNG (mới nhất ở dưới):\n" + this.renderThread(room, agent, "main", CONTEXT_MESSAGES));
    if (mode === "mention" && room.messages.some((m) => m.thread === "work")) sections.push("LUỒNG LÀM VIỆC GẦN ĐÂY:\n" + this.renderThread(room, agent, "work", 15));
    if (["review", "report", "evaluate"].includes(mode)) sections.push("BẢNG NHIỆM VỤ:\n" + this.taskTable(room));
    if (["report", "evaluate"].includes(mode)) sections.push("LUỒNG LÀM VIỆC (mới nhất ở dưới):\n" + this.renderThread(room, agent, "work", WORK_CONTEXT_MESSAGES));
    return { system, transcript: sections.join("\n\n") };
  }

  renderThread(room, agent, thread, n) {
    return room.messages.filter((m) => m.kind !== "status" && (m.thread || "main") === thread).slice(-n).map((m) => {
      if (m.kind === "human") return `[${HUMAN_TAG}] ${m.authorName}: ${m.text}`;
      // Thụt lề các dòng sau để agent không giả được một dòng mới trong lịch sử.
      const safe = m.text.replaceAll(`[${HUMAN_TAG}`, "[giả-mạo").replace(/\n/g, "\n    ");
      if (m.kind === "agent") return `[AGENT${m.authorId === agent.id ? " - chính bạn" : ` của ${m.ownerName}`}] ${m.authorName}: ${safe}`;
      return `[HỆ THỐNG] ${safe}`;
    }).join("\n") || "(trống)";
  }

  taskTable(room) {
    const tasks = this.cycleTasks(room);
    return tasks.map((t, i) => `#${i + 1} "${t.title}" → ${this.db.agents[t.agentId]?.name || "?"}: ${STATUS_VI[t.status]}${t.revisions ? `, đã sửa ${t.revisions} lần` : ""}`).join("\n") || "(chưa có nhiệm vụ)";
  }

  // ---------- quy trình làm việc ----------
  cycleTasks(room) {
    return room.tasks.filter((t) => t.cycle === room.cycle);
  }

  workSignal(room) {
    let c = this.workCtl.get(room.id);
    if (!c || c.signal.aborted) { c = new AbortController(); this.workCtl.set(room.id, c); }
    return c.signal;
  }

  stopWork(room) {
    this.workCtl.get(room.id)?.abort();
    this.workCtl.delete(room.id);
    this.broadcastRoom(room.id, { type: "typing", roomId: room.id, agentId: null });
  }

  canWork(agent) {
    return !!agent && (this.isOnline(agent) || this.isMcpWorker(agent)) && usagePct(agent) < QUOTA_WARN;
  }

  // Dot chạy trong ChatGPT: không kết nối như bridge mà tự vào lấy việc qua MCP, nên luôn nhận việc được.
  isMcpWorker(agent) {
    return !!agent && agent.family === "dot" && !!agent.mcpToken && !this.agentConns.has(agent.id);
  }

  // Trưởng nhóm hiện tại. Nếu người đang giữ vai ngắt kết nối hoặc chạm 90% hạn mức,
  // chuyển cho trưởng nhóm kế tiếp theo thứ bậc (Claude-PRO1 → Claude-PRO2 → Antigravity-PRO1 → Antigravity-PRO2).
  leaderFor(room) {
    const actor = this.actorOf(room);
    const cur = this.db.agents[room.leaderId];
    if (cur && room.agentIds.includes(cur.id) && this.canWork(cur) && this.usable(room, cur, actor)) return cur;
    // Ưu tiên trưởng nhóm của người tạo project, rồi theo thứ bậc.
    const mine = (a) => (a.owner === room.createdBy ? 0 : 1);
    const next = this.roomAgents(room).filter((a) => isLeader(a) && this.canWork(a) && this.usable(room, a, actor)).sort((a, b) => mine(a) - mine(b) || a.tier - b.tier)[0];
    if (next) {
      if (cur) this.system(room, `${cur.name} ${this.isOnline(cur) ? `đã dùng ${usagePct(cur)}% hạn mức` : "đã ngắt kết nối"}. ${next.name} tiếp quản vai trưởng nhóm.`);
      room.leaderId = next.id;
      this.broadcastGlobal();
    }
    return next || null;
  }

  callLeader(user, room, agent, mode) {
    if (!isLeader(agent)) throw new Error(`${agent.name} không phải trưởng nhóm. Chỉ Claude (Leader) hoặc Antigravity (Vice Leader) được phân việc.`);
    if (!this.usable(room, agent, user.username)) throw new Error(`${this.ownerName(agent.owner)} chưa cho mượn ${agent.name}: chỉ ${this.ownerName(agent.owner)} gọi được trưởng nhóm này. Hãy gọi trưởng nhóm của bạn.`);
    if (!this.isOnline(agent)) throw new Error(`${agent.name} chưa kết nối.`);
    if (usagePct(agent) >= QUOTA_WARN) throw new Error(`${agent.name} đã dùng ${usagePct(agent)}% hạn mức. Gọi trưởng nhóm khác.`);
    if (this.leaderBusy.has(room.id)) throw new Error("Trưởng nhóm đang có một lượt khác trong project này.");
    if (mode === "plan") {
      if (room.phase !== "discussion") throw new Error(`Chỉ phân việc được ở giai đoạn Thảo luận (hiện tại: ${PHASES[room.phase]}).`);
      if (room.debateRounds < DEBATE_ROUNDS_NEEDED) throw new Error(`Mới có ${room.debateRounds}/${DEBATE_ROUNDS_NEEDED} đợt phản biện. Nhắn thêm để các agent tranh luận tiếp.`);
    } else if (room.phase !== "review") {
      throw new Error(`Chỉ gọi đánh giá được sau khi trưởng nhóm đã báo cáo (hiện tại: ${PHASES[room.phase]}).`);
    }
    room.leaderId = agent.id;
    room.cycleBy = user.username;
    room.settings.paused = false;
    this.system(room, mode === "plan"
      ? `${user.displayName} gọi ${agent.name} làm trưởng nhóm phân việc.`
      : `${user.displayName} gọi ${agent.name} đánh giá và cải thiện.`);
    this.leaderTurn(room, agent, mode);
  }

  // Lượt phân việc (plan) hoặc đánh giá (evaluate): đăng vào chat chung, tạo nhiệm vụ nếu có.
  async leaderTurn(room, leader, mode) {
    const before = room.phase;
    const signal = this.workSignal(room);
    room.phase = mode === "plan" ? "planning" : "evaluating";
    this.leaderBusy.add(room.id);
    this.broadcastGlobal();
    this.broadcastRoom(room.id, { type: "typing", roomId: room.id, agentId: leader.id, name: leader.name });
    let text;
    try {
      text = await this.ask(room, leader, {
        mode, signal, timeoutMs: LEADER_TIMEOUT_MS,
        instruction: mode === "plan" ? INSTRUCTIONS.plan(room.debateRounds) : INSTRUCTIONS.evaluate(),
      });
    } catch (e) {
      room.phase = before;
      if (!isAbort(e, signal)) this.system(room, `${leader.name} gặp lỗi khi ${mode === "plan" ? "phân việc" : "đánh giá"}: ${this.describeError(leader, e)}`);
      return;
    } finally {
      this.leaderBusy.delete(room.id);
      this.broadcastRoom(room.id, { type: "typing", roomId: room.id, agentId: null });
      this.store.save();
      this.broadcastGlobal();
    }
    this.postAgent(room, leader, text, "main", 12000);
    if (mode === "evaluate") this.remember(room, `Đánh giá của ${leader.name} (chu kỳ ${room.cycle})`, stripTasks(text));

    const { tasks, problems } = this.resolveTasks(room, parseTasks(text));
    if (problems.length) this.system(room, "Bỏ qua: " + problems.join(" · "));
    if (!tasks.length) {
      room.phase = before;
      this.system(room, mode === "plan"
        ? `Không đọc được nhiệm vụ hợp lệ nào từ ${leader.name}. Gõ /assign Tên để thử lại, hoặc tiếp tục thảo luận.`
        : "Trưởng nhóm không giao thêm việc. Gõ /discuss để mở chủ đề mới, hoặc tiếp tục góp ý.");
      this.store.save();
      this.broadcastGlobal();
      return;
    }
    room.cycle++;
    for (const t of tasks) {
      const task = { id: newId(4), cycle: room.cycle, by: this.actorOf(room), ...t, status: "pending", revisions: 0, errors: 0, result: "", feedback: "", steps: [], createdAt: Date.now() };
      this.step(task, "plan", leader, "ok", `${t.title}\n${t.prompt}`);
      room.tasks.push(task);
    }
    room.tasks = room.tasks.filter((t) => t.cycle > room.cycle - 5); // giữ 5 chu kỳ gần nhất
    room.phase = "working";
    this.system(room, `Chu kỳ ${room.cycle}: ${tasks.length} nhiệm vụ. Các agent làm việc ở tab "Luồng làm việc". ${leader.name} duyệt từng kết quả.`);
    this.system(room, `Bắt đầu chu kỳ ${room.cycle}, trưởng nhóm ${leader.name}:\n` + tasks.map((t, i) => `#${i + 1} ${t.title} → ${this.db.agents[t.agentId].name}`).join("\n"), "work");
    this.store.save();
    this.broadcastGlobal();
    this.pump(room);
  }

  // Đổi tên trong [TASK @...] thành agent thật của project. Tên chung (@Gemini) thì chọn tài khoản còn hạn mức.
  resolveTasks(room, parsed) {
    const tasks = [], problems = [], planned = new Map(); // agentId -> số việc vừa giao trong lượt này
    for (const p of parsed.slice(0, MAX_TASKS)) {
      const actor = this.actorOf(room);
      let agent = this.findAgentInRoom(room, p.target);
      const group = !agent && this.groupOf(room, p.target, actor);
      // Tên chung (@Worker, @GPT, @Dot, @Gemini) hoặc tên nhóm (@GPT-Luna): chia theo thứ tự công nhân của project.
      const fam = group?.length ? group[0].family : familyOf(p.target);
      if (!agent && fam) agent = this.pickByOrder(room, actor, planned, fam);
      // Tên riêng nhưng không dùng được (chưa cho mượn) hoặc Dot đã đủ việc: chuyển theo thứ tự công nhân.
      const full = agent && ((this.isMcpWorker(agent) && this.dotLoad(agent, planned) >= DOT_CAPACITY) || (room.workersOff || []).includes(agent.id));
      if (agent && chatOnly(agent)) { // gọi đích danh Gemini: chuyển sang công nhân theo thứ tự (Gemini chỉ ở chat)
        const alt = this.pickByOrder(room, actor, planned, "gemini") || this.pickByOrder(room, actor, planned, "worker");
        if (!alt) { problems.push(`${agent.name} chỉ tranh luận ở chat, không có công nhân nào đang chạy để nhận việc`); continue; }
        agent = alt;
      }
      if (agent && !isLeader(agent) && (!this.usable(room, agent, actor) || full)) {
        const alt = this.pickByOrder(room, actor, planned, agent.family);
        if (!alt && !full) { problems.push(`${agent.name} là của ${this.ownerName(agent.owner)} (chưa cho mượn)`); continue; }
        agent = alt || agent;
      }
      if (agent) planned.set(agent.id, (planned.get(agent.id) || 0) + 1);
      if (!agent) { problems.push(`@${p.target} không có trong project`); continue; }
      if (isLeader(agent)) { problems.push(`${agent.name} là trưởng nhóm, không nhận việc thực thi`); continue; }
      tasks.push({ title: cleanLine(p.title, 120), prompt: clean(p.prompt, 8000), agentId: agent.id, originalAgentId: agent.id });
    }
    if (parsed.length > MAX_TASKS) problems.push(`chỉ nhận ${MAX_TASKS} nhiệm vụ đầu`);
    return { tasks, problems };
  }

  // Chọn tài khoản thực thi cùng họ: ưu tiên đang rảnh, còn hạn mức, cấp cao hơn.
  dotLoad(dot, planned = new Map()) {
    return (planned.get(dot.id) || 0) + Object.values(this.db.rooms).reduce((n, r) => n + this.cycleTasks(r).filter((t) => t.agentId === dot.id && (t.status === "pending" || t.status === "running")).length, 0);
  }

  // Dot của người giao việc (nối qua MCP), sắp theo số việc đang làm.
  dotsOf(room, actor, planned = new Map()) {
    return this.roomAgents(room).filter((a) => this.isMcpWorker(a) && this.usable(room, a, actor) && usagePct(a) < QUOTA_WARN)
      .sort((a, b) => this.dotLoad(a, planned) - this.dotLoad(b, planned));
  }

  // Thứ tự công nhân của project: người chỉ huy tự xếp (room.workers), mặc định Dot → Antigravity/Gemini → Luna → còn lại.
  // Cả hàng (kể cả con đang tắt công tắc) để hiển thị; workerOrder chỉ gồm con đang bật để chia việc.
  workerList(room, actor) {
    const all = this.roomAgents(room).filter((a) => isWorker(a) && (actor === undefined || this.usable(room, a, actor)));
    if (room.workers?.length) return room.workers.map((id) => this.db.agents[id]).filter((a) => a && all.includes(a));
    const rank = (a) => (a.family === "dot" ? 0 : a.family === "gemini" || a.family === "antigravity" ? 1 : isLuna(a) ? 2 : 3);
    return all.sort((a, b) => rank(a) - rank(b) || a.tier - b.tier);
  }

  workerOrder(room, actor) {
    const off = new Set(room.workersOff || []);
    return this.workerList(room, actor).filter((a) => !off.has(a.id));
  }

  setWorkerOn(user, roomId, agentId, on) {
    const room = this.room(roomId);
    const agent = this.db.agents[agentId];
    if (!agent || !room.agentIds.includes(agent.id) || !isWorker(agent)) throw new Error("Chỉ bật/tắt được công nhân trong project.");
    const off = new Set(room.workersOff || []);
    if (on) off.delete(agent.id); else off.add(agent.id);
    room.workersOff = [...off];
    this.system(room, `${user.displayName} ${on ? "bật" : "tắt"} công nhân ${agent.name}${on ? "" : " (vẫn giữ chỗ trong hàng, tạm không nhận việc)"}.`, "work");
    this.store.save();
    this.broadcastGlobal();
  }

  capOf(a) {
    return this.isMcpWorker(a) ? DOT_CAPACITY : 1;
  }

  loadOf(room, a, planned) {
    if (this.isMcpWorker(a)) return this.dotLoad(a, planned);
    return (planned.get(a.id) || 0) + this.cycleTasks(room).filter((t) => t.agentId === a.id && !TERMINAL.has(t.status)).length;
  }

  // Người đầu hàng còn sức nhận trước; ai cũng đủ việc thì người ít việc nhất (so theo sức).
  // fam: "worker" = mọi công nhân; gpt/dot = nhóm ChatGPT (Dot, GPT, Luna); còn lại theo họ.
  pickByOrder(room, actor, planned, fam) {
    const fit = (a) => fam === "worker" || ((fam === "gpt" || fam === "dot") ? a.family === "gpt" || a.family === "dot" : a.family === fam || (fam === "gemini" && a.family === "antigravity"));
    const list = this.workerOrder(room, actor).filter((a) => fit(a) && this.canWork(a));
    return list.find((a) => this.loadOf(room, a, planned) < this.capOf(a))
      || [...list].sort((a, b) => this.loadOf(room, a, planned) / this.capOf(a) - this.loadOf(room, b, planned) / this.capOf(b) || this.capOf(b) - this.capOf(a))[0] || null;
  }

  setWorkers(user, roomId, ids) {
    const room = this.room(roomId);
    const list = [...new Set((ids || []).map(String))].map((id) => this.db.agents[id]);
    if (list.some((a) => !a || !room.agentIds.includes(a.id))) throw new Error("Chỉ xếp được agent đang có trong project.");
    if (list.some(isLeader)) throw new Error("Claude/Antigravity trưởng nhóm không xếp vào hàng công nhân.");
    if (list.some(chatOnly)) throw new Error("Gemini chỉ tranh luận ở chat chung, không xếp vào hàng công nhân.");
    room.workers = list.length ? list.map((a) => a.id) : null;
    this.system(room, list.length ? `${user.displayName} xếp thứ tự công nhân: ${list.map((a) => a.name).join(" → ")}.` : `${user.displayName} trả thứ tự công nhân về mặc định.`, "work");
    this.store.save();
    this.broadcastGlobal();
  }

  groupOf(room, prefix, actor) {
    const k = String(prefix).toLowerCase();
    return this.roomAgents(room).filter((a) => !isLeader(a) && a.name.toLowerCase().startsWith(k) && /^\d+$/.test(a.name.slice(k.length)) && this.usable(room, a, actor));
  }

  pickWorker(room, family, exceptId, planned = new Map(), actor = this.actorOf(room), group = null) {
    // Chia đều cho hai bên: ưu tiên đang rảnh, rồi ít việc hơn trong chu kỳ, rồi cấp cao hơn.
    const load = (a) => (planned.get(a.id) || 0) + this.cycleTasks(room).filter((t) => t.agentId === a.id && !TERMINAL.has(t.status)).length;
    const off = new Set(room.workersOff || []);
    const workers = this.roomAgents(room).filter((a) => isWorker(a) && !off.has(a.id) && a.id !== exceptId && this.usable(room, a, actor));
    let pool = group ? this.groupOf(room, group, actor).filter((a) => a.id !== exceptId && !off.has(a.id)) : workers.filter((a) => a.family === family);
    // Không có agent cùng loại làm được: giao cho agent thực thi khác, ưu tiên Dot (không tốn hạn mức).
    if (!pool.some((a) => this.canWork(a))) pool = workers.filter((a) => this.canWork(a)).sort((a, b) => (b.family === "dot") - (a.family === "dot"));
    pool.sort((a, b) => load(a) - load(b) || a.tier - b.tier);
    return pool.find((a) => this.canWork(a) && !this.busy.has(a.id)) || pool.find((a) => this.canWork(a)) || pool[0] || null;
  }

  // Bộ điều phối: gọi lại mỗi khi có gì thay đổi (nhiệm vụ xong, agent kết nối, hạn mức đổi, /resume...).
  pump(room) {
    if (room.phase !== "working" || room.settings.paused) return;
    const tasks = this.cycleTasks(room);
    for (const t of tasks) if (t.status === "pending") this.dispatch(room, t);
    for (const t of tasks) {
      if (t.status !== "check" || this.checking.has(t.id) || t.checkVia) continue;
      // Kết quả của Luna: Dot kiểm tra lại (qua MCP) thay Antigravity.
      const worker = this.db.agents[t.agentId];
      const dot = worker && isLuna(worker) && !t.dotChecked && !t.recheck && this.dotsOf(room, this.actorOf(room, t))[0];
      if (dot) this.sendCheckToDot(room, t, dot, worker);
      else this.checkTask(room, t);
    }
    const toReview = tasks.find((t) => t.status === "review");
    if (toReview && !this.leaderBusy.has(room.id)) this.reviewTask(room, toReview);
    if (tasks.every((t) => TERMINAL.has(t.status)) && !this.leaderBusy.has(room.id)) this.report(room);
  }

  dispatch(room, t) {
    const agent = this.workerFor(room, t);
    if (!agent) return;
    if (this.busy.has(agent.id)) return; // agent đang làm việc khác, đợi
    this.runTask(room, t, agent);
  }

  // Ai làm nhiệm vụ (kể cả lần sửa): đúng con đã làm; con đó tắt công tắc, mất kết nối, hết hạn mức hoặc
  // ngừng cho mượn thì chuyển sang con khác (con tắt công tắc: theo thứ tự công nhân). Không có ai thì null.
  workerFor(room, t) {
    let agent = this.db.agents[t.agentId];
    if (!room.agentIds.includes(t.agentId)) agent = null;
    const actor = this.actorOf(room, t);
    const switchedOff = !!agent && (room.workersOff || []).includes(agent.id);
    if (!this.canWork(agent) || !this.usable(room, agent, actor) || switchedOff) {
      // Chuyển sang tài khoản cùng họ còn hạn mức, chỉ trong số agent của người giao việc.
      const fam = agent?.family || this.db.agents[t.originalAgentId]?.family;
      const alt = (switchedOff && (this.pickByOrder(room, actor, new Map(), fam) || this.pickByOrder(room, actor, new Map(), "worker")))
        || this.pickWorker(room, fam, agent?.id, new Map(), actor);
      if (alt && this.canWork(alt) && alt.id !== agent?.id) {
        const why = !agent ? "không còn trong project" : switchedOff ? "đã tắt công tắc ở hàng công nhân" : !this.usable(room, agent, actor) ? "chủ tài khoản ngừng cho mượn" : !this.isOnline(agent) ? "chưa kết nối" : `đã dùng ${usagePct(agent)}% hạn mức`;
        this.system(room, `Chuyển "${t.title}" từ ${agent?.name || "?"} sang ${alt.name} (${agent?.name || "agent cũ"} ${why}).`, "work");
        t.agentId = alt.id;
        t.blockedNote = false;
        return alt;
      }
      if (!t.blockedNote) {
        t.blockedNote = true;
        this.system(room, `"${t.title}" đang chờ: chưa có agent ${agent?.family || ""} nào kết nối, còn bật và dưới ${QUOTA_WARN}% hạn mức. Có thể bật lại công tắc, đăng nhập thêm tài khoản, /usage để cập nhật hạn mức, hoặc /report để báo cáo phần đã xong.`, "work");
      }
      return null;
    }
    return agent;
  }

  async runTask(room, t, agent) {
    if (this.isMcpWorker(agent)) {
      // Dot tự lấy việc bằng get_task và nộp bằng submit_task; không chặn agent (Dot làm nhiều việc song song).
      t.status = "running";
      t.viaMcp = true;
      setImmediate(() => this.wakeDot(agent));
      this.noteFile(room, t, `nhiem-vu/${t.id}.md`, `# ${t.title}\n\nNgười làm: ${agent.name} · chu kỳ ${t.cycle}${t.revisions ? ` · lần sửa ${t.revisions}` : ""}\n\n${INSTRUCTIONS.task(t)}\n`);
      this.system(room, `→ ${agent.name} nhận "${t.title}"${t.revisions ? ` (lần sửa ${t.revisions})` : ""}. ${this.canWakeDot(agent) ? `App tự gõ cửa ${agent.name} trong ChatGPT.` : `Nhắn ${agent.name} trong ChatGPT "kiểm tra Agent Roundtable" để Dot làm.`}`, "work");
      this.store.save();
      this.broadcastGlobal();
      return;
    }
    const signal = this.workSignal(room);
    t.status = "running";
    this.busy.set(agent.id, { roomId: room.id, taskId: t.id });
    this.system(room, `→ ${agent.name} nhận "${t.title}"${t.revisions ? ` (lần sửa ${t.revisions})` : ""}.`, "work");
    this.broadcastGlobal();
    try {
      const text = await this.ask(room, agent, { mode: "task", instruction: INSTRUCTIONS.task(t), signal, timeoutMs: TASK_TIMEOUT_MS, task: t });
      t.result = clean(text, 20000) || "(không có kết quả)";
      t.status = "check";
      this.step(t, "work", agent, "ok", t.result);
      this.postAgent(room, agent, `Kết quả "${t.title}":\n${t.result}`, "work", 20000);
    } catch (e) {
      if (t.status !== "running") return; // đã bị /report hoặc /discuss huỷ
      if (isAbort(e, signal)) { t.status = "pending"; return; }
      t.errors = (t.errors || 0) + 1;
      t.status = t.errors >= 3 ? "failed" : "pending";
      if (t.status === "failed") t.result = `Lỗi: ${this.describeError(agent, e)}`;
      this.system(room, `${agent.name} lỗi khi làm "${t.title}": ${this.describeError(agent, e)}${t.status === "failed" ? " (bỏ sau 3 lần)" : ". Thử lại."}`, "work");
    } finally {
      if (this.busy.get(agent.id)?.taskId === t.id) this.busy.delete(agent.id);
      this.store.save();
      this.broadcastGlobal();
      this.pumpAll();
    }
  }

  // Nhật ký bước của nhiệm vụ, để vẽ sơ đồ workflow.
  step(t, stage, agent, verdict, text) {
    (t.steps ||= []).push({ stage, agentId: agent?.id || null, agentName: agent?.name || "", ownerName: agent ? this.ownerName(agent.owner) : "", verdict, text: clean(text, 6000), ts: Date.now() });
    if (t.steps.length > 30) t.steps.splice(1, t.steps.length - 30);
  }

  // Antigravity kiểm tra hộ trước khi Claude duyệt. Không có Antigravity dùng được thì bỏ qua bước này.
  sendCheckToDot(room, t, dot, worker) {
    t.checkVia = dot.id;
    t.checkerId = dot.id;
    this.noteFile(room, t, `kiem-tra/${t.id}-yeu-cau-${dot.name}.md`, `# Cần kiểm tra: ${t.title}\n\nNgười làm: ${worker.name} · người kiểm tra: ${dot.name}\n\n${INSTRUCTIONS.check(t, worker.name)}\n`);
    this.system(room, `→ ${dot.name} kiểm tra lại "${t.title}" của ${worker.name}.`, "work");
    setImmediate(() => this.wakeDot(dot));
    this.store.save();
    this.broadcastGlobal();
  }

  // Ghi file project và nhớ tên file theo nhiệm vụ (MCP liệt kê cho Dot, không cần đọc ổ đĩa).
  noteFile(room, t, rel, content) {
    writeProjectFile(room, rel, content);
    if (!(t.files ||= []).includes(rel)) t.files.push(rel);
  }

  mcpChecks(agent) {
    return this.roomsOf(agent).flatMap((room) => this.cycleTasks(room).filter((t) => t.status === "check" && t.checkVia === agent.id).map((t) => ({ room, t })));
  }

  findMcpCheck(agent, taskId) {
    return this.mcpChecks(agent).find(({ t }) => t.id === taskId) || null;
  }

  submitMcpCheck(agent, taskId, ok, report) {
    const found = this.findMcpCheck(agent, taskId);
    if (!found) throw new Error("Không có việc kiểm tra này đang chờ bạn. Gọi check_inbox để xem lại.");
    const { room, t } = found;
    const text = `${ok ? "[ĐẠT]" : "[LỖI]"}\n${clean(report, 6000)}`;
    t.checkVia = null;
    this.postAgent(room, agent, text, "work");
    this.finishCheck(room, t, agent, ok, clean(report, 6000) || (ok ? "" : "có lỗi"), text, "dot");
    this.store.save();
    this.broadcastGlobal();
    this.pump(room);
    return { room, t };
  }

  // Ghi kết luận kiểm tra.
  // kind "dot": Dot kiểm tra Luna → đạt thì sang Antigravity Neon duyệt; lỗi thì Luna làm lại.
  // kind "neon": Antigravity Neon duyệt → đạt thì Claude xem nhanh (bắt chỗ Neon sót), hoặc xong luôn nếu đây là bản
  // Claude đã sửa; lỗi thì chuyển Claude sửa (kèm chỗ Neon sót) rồi Neon duyệt lại bản Claude sửa.
  finishCheck(room, t, checker, ok, issues, text, kind = "neon") {
    const worker = this.db.agents[t.agentId];
    this.step(t, "check", checker, ok ? "ok" : "fix", text);
    const n = t.steps.filter((x) => x.stage === "check" && x.verdict !== "skip").length;
    this.noteFile(room, t, `kiem-tra/${t.id}-lan${n}.md`, `# Kiểm tra: ${t.title}\n\nNgười kiểm tra: ${checker.name} · người làm: ${worker?.name || "?"} · lần ${n} · kết luận: ${ok ? "ĐẠT" : "LỖI"}\n\n## Báo cáo\n\n${text}\n\n## Đề bài\n\n${t.prompt}\n\n## Kết quả đã kiểm tra\n\n${t.result}\n`);
    if (kind === "dot") {
      if (ok) { t.dotChecked = true; t.status = "check"; return; }
      if (t.revisions < MAX_REVISIONS) {
        t.revisions++;
        t.feedback = `${checker.name} kiểm tra thấy lỗi:\n${clean(issues, 4000)}`;
        t.status = "pending";
        if (worker) worker.stats.revised++;
        return;
      }
      t.dotChecked = true; t.status = "check"; // hết lượt sửa: để Neon và Claude xử lý tiếp
      return;
    }
    t.checkNote = ok ? "đạt" : clean(issues, 3000);
    if (ok && t.recheck) {
      t.status = "done";
      t.recheck = false;
      if (worker) worker.stats.approved++;
      this.system(room, `✓ ${checker.name} duyệt bản cuối "${t.title}" (bản ${t.fixedBy || "Claude"} đã sửa).`, "work");
      return;
    }
    t.mustFix = !ok;
    t.status = "review";
  }

  async checkTask(room, t) {
    const pool = this.roomAgents(room).filter((a) => a.family === "antigravity" && this.usable(room, a, this.actorOf(room, t)) && this.canWork(a));
    if (!pool.length) {
      this.step(t, "check", null, "skip", "Không có Antigravity đang kết nối và còn hạn mức: bỏ qua kiểm tra.");
      t.status = t.recheck ? "done" : "review"; // bản Claude đã sửa mà không còn Neon duyệt lại: lấy bản của Claude
      t.recheck = false;
      return setImmediate(() => this.pump(room));
    }
    const checker = pool.find((a) => !this.busy.has(a.id));
    if (!checker) return; // Antigravity đang bận, đợi
    const signal = this.workSignal(room);
    const worker = this.db.agents[t.agentId];
    this.checking.add(t.id);
    this.busy.set(checker.id, { roomId: room.id, taskId: t.id });
    t.checkerId = checker.id;
    this.system(room, `→ ${checker.name} kiểm tra "${t.title}".`, "work");
    this.broadcastGlobal();
    try {
      const text = await this.ask(room, checker, { mode: "check", instruction: INSTRUCTIONS.check(t, worker?.name || "agent"), signal, timeoutMs: TASK_TIMEOUT_MS });
      if (t.status !== "check") return;
      const { ok, issues } = parseCheck(text);
      this.postAgent(room, checker, text, "work");
      this.finishCheck(room, t, checker, ok, issues, text);
    } catch (e) {
      if (!isAbort(e, signal)) {
        this.system(room, `${checker.name} lỗi khi kiểm tra "${t.title}": ${this.describeError(checker, e)}. Chuyển thẳng cho trưởng nhóm duyệt.`, "work");
        this.step(t, "check", checker, "skip", `Lỗi khi kiểm tra: ${this.describeError(checker, e)}`);
        if (t.status === "check") t.status = "review";
      }
    } finally {
      this.checking.delete(t.id);
      if (this.busy.get(checker.id)?.taskId === t.id) this.busy.delete(checker.id);
      this.store.save();
      this.broadcastGlobal();
      this.pumpAll();
    }
  }

  async reviewTask(room, t) {
    const leader = this.leaderFor(room);
    if (!leader) {
      if (!t.reviewNote) { t.reviewNote = true; this.system(room, `"${t.title}" chờ duyệt: chưa có trưởng nhóm nào kết nối và còn hạn mức.`, "work"); }
      return;
    }
    t.reviewNote = false;
    const signal = this.workSignal(room);
    const worker = this.db.agents[t.agentId];
    this.leaderBusy.add(room.id);
    try {
      const checker = this.db.agents[t.checkerId];
      const text = await this.ask(room, leader, { mode: "review", instruction: INSTRUCTIONS.review(t, worker?.name || "agent", checker?.name), signal, timeoutMs: LEADER_TIMEOUT_MS });
      if (t.status !== "review") return;
      const { approved, feedback, final } = parseReview(text);
      this.postAgent(room, leader, text, "work");
      this.step(t, "review", leader, final ? "final" : approved ? "ok" : t.revisions >= MAX_REVISIONS ? "fail" : "fix", final || text);
      if (final) { t.result = clean(final, 20000); t.fixedBy = leader.name; }
      const neonAgain = final && t.mustFix && (t.fixRounds || 0) < MAX_REVISIONS;
      t.mustFix = false;
      if (neonAgain) {
        // Neon đã báo lỗi và Claude vừa sửa: đưa bản Claude sửa cho Neon duyệt lại.
        t.fixRounds = (t.fixRounds || 0) + 1;
        t.recheck = true;
        t.status = "check";
      } else if (approved || final) {
        t.status = "done";
        if (worker) worker.stats.approved++;
      } else if (t.revisions >= MAX_REVISIONS) {
        t.status = "failed";
        if (worker) worker.stats.failed++;
        this.system(room, `"${t.title}" vẫn chưa đạt sau ${MAX_REVISIONS} lần sửa. Đưa vào báo cáo để Đức/Quyền quyết định.`, "work");
      } else {
        t.revisions++;
        t.feedback = clean(feedback, 4000);
        t.status = "pending";
        t.dotChecked = t.recheck = false;
        if (worker) worker.stats.revised++;
      }
    } catch (e) {
      if (!isAbort(e, signal)) this.system(room, `${leader.name} lỗi khi duyệt "${t.title}": ${this.describeError(leader, e)}`, "work");
    } finally {
      this.leaderBusy.delete(room.id);
      this.store.save();
      this.broadcastGlobal();
      setImmediate(() => this.pump(room));
    }
  }

  async report(room) {
    room.phase = "reporting";
    const leader = this.leaderFor(room);
    const summary = this.taskTable(room);
    if (!leader) {
      room.phase = "review";
      this.system(room, `Chu kỳ ${room.cycle} kết thúc nhưng chưa có trưởng nhóm khả dụng để viết báo cáo. Tình trạng nhiệm vụ:\n${summary}\nXem chi tiết ở "Luồng làm việc". Gõ /evaluate Tên khi Claude/Antigravity kết nối.`);
      this.store.save();
      this.broadcastGlobal();
      return;
    }
    const signal = this.workSignal(room);
    this.leaderBusy.add(room.id);
    this.broadcastGlobal();
    this.broadcastRoom(room.id, { type: "typing", roomId: room.id, agentId: leader.id, name: leader.name });
    try {
      const text = await this.ask(room, leader, { mode: "report", instruction: INSTRUCTIONS.report(), signal, timeoutMs: LEADER_TIMEOUT_MS });
      this.postAgent(room, leader, stripTasks(text), "main", 12000);
      this.remember(room, `Báo cáo chu kỳ ${room.cycle} của ${leader.name}`, stripTasks(text));
      room.phase = "review";
      this.system(room, `Tình trạng nhiệm vụ:\n${summary}\n\nĐức/Quyền: góp ý hoặc hỏi ngay ở đây, GPT/Codex/Gemini sẽ trả lời. Gõ /evaluate Tên để gọi trưởng nhóm đánh giá và cải thiện.`);
    } catch (e) {
      room.phase = "working";
      if (isAbort(e, signal)) room.settings.paused = true;
      else {
        room.settings.paused = true;
        this.system(room, `${leader.name} lỗi khi báo cáo: ${this.describeError(leader, e)}. Gõ /resume để thử lại.`);
      }
    } finally {
      this.leaderBusy.delete(room.id);
      this.broadcastRoom(room.id, { type: "typing", roomId: room.id, agentId: null });
      this.store.save();
      this.broadcastGlobal();
    }
  }

  // ---------- sổ tay nhật ký (nén ngữ cảnh) ----------
  tokensOf(room) {
    if (!this.roomTok.has(room.id)) this.roomTok.set(room.id, roomTokens(room));
    return this.roomTok.get(room.id);
  }

  scheduleCompact(room, force = false) {
    if (this.compacting.has(room.id)) return;
    this.compacting.add(room.id);
    setImmediate(() => this.compact(room, force)
      .catch((e) => { console.error("compact", e); this.system(room, `Nén ngữ cảnh lỗi: ${e.message}`); })
      .finally(() => { this.compacting.delete(room.id); this.broadcastGlobal(); }));
  }

  // Agent tóm tắt: ưu tiên agent thực thi còn hạn mức (để dành trưởng nhóm), không dùng demo.
  summarizer(room) {
    const ok = (a) => a.kind !== "demo" && this.canWork(a) && !this.busy.has(a.id);
    const pool = this.roomAgents(room).filter(ok);
    return pool.filter((a) => !isLeader(a) && a.family !== "dot").sort((a, b) => usagePct(a) - usagePct(b))[0] || pool.filter(isLeader).sort((a, b) => a.tier - b.tier)[0] || null;
  }

  async compact(room, force = false) {
    const keep = Math.floor(COMPACT_TOKENS * KEEP_RATIO);
    let n = pickOld(room.messages, keep);
    if (force) n = Math.max(n, room.messages.length - 30);
    if (n < 5) { if (force) this.system(room, "Chưa có đủ tin cũ để nén."); return; }
    const old = room.messages.slice(0, n);
    // Cất nguyên văn tin cũ ra file, không mất gì.
    this.store.archive?.(room.id, old.map((m) => JSON.stringify(m)));

    const agent = this.summarizer(room);
    const parts = [];
    let by = agent ? agent.name : "tóm tắt tự động";
    for (const part of chunk(old.filter((m) => m.kind !== "status"))) {
      let text = "";
      if (agent) {
        try {
          const ctx = { system: `Bạn là thư ký của project "${room.name}". Chỉ tóm tắt nội dung được đưa, không thêm thông tin.`, transcript: renderPlain(part) };
          text = clean(await this.ask(room, agent, { mode: "compact", instruction: COMPACT_INSTRUCTION, ctx, timeoutMs: LEADER_TIMEOUT_MS }), 6000);
        } catch (e) { by = `${agent.name} + tóm tắt tự động`; }
      }
      parts.push(text || digest(part));
    }
    const now = Date.now();
    room.journal.push({ id: newId(4), ts: now, from: old[0].ts, to: old.at(-1).ts, count: old.length, tokens: old.reduce((t, m) => t + messageTokens(m), 0), by, text: parts.join("\n").trim() || "(không có nội dung)" });
    trimJournal(room.journal);
    room.messages.splice(0, n);
    this.roomTok.set(room.id, roomTokens(room));
    const entry = room.journal.at(-1);
    this.system(room, `Đã nén ${entry.count} tin cũ (~${Math.round(entry.tokens / 1000)}k token) vào Sổ tay nhật ký (người tóm tắt: ${by}). Bản gốc vẫn được lưu trong thư mục archive trên máy chủ. Ngữ cảnh hiện còn ~${Math.round(this.tokensOf(room) / 1000)}k token.`);
    this.store.save();
    this.broadcastRoom(room.id, { type: "history", roomId: room.id, ...this.historyPayload(room) });
  }

  remember(room, title, text) {
    room.memory = `${room.memory}\n\n## ${title}\n${clean(text, 1500)}`.trim();
    if (room.memory.length > MEMORY_MAX) room.memory = "…" + room.memory.slice(-MEMORY_MAX);
  }

  pumpAll() {
    for (const room of Object.values(this.db.rooms)) this.pump(room);
  }

  // ---------- hạn mức ----------
  checkQuota(agent) {
    const pct = usagePct(agent);
    const windowStart = Date.now() - agent.limit.hours * 3600_000;
    if (pct < QUOTA_WARN) { if (agent.warnedAt && agent.warnedAt < windowStart) agent.warnedAt = 0; return; }
    if (agent.warnedAt > windowStart) return;
    agent.warnedAt = Date.now();
    for (const room of this.roomsOf(agent)) {
      this.system(room, `${agent.name} đã sử dụng ${pct}% hạn mức trong ${agent.limit.hours} giờ. Ngừng nhận việc mới, giữ phần còn lại để trả lời góp ý.`);
      if (!isLeader(agent) && this.cycleTasks(room).some((t) => t.agentId === agent.id) && ["working", "reporting"].includes(room.phase)) {
        setImmediate(() => this.handoff(room, agent, pct));
      }
    }
    this.broadcastGlobal();
    setImmediate(() => this.pumpAll());
  }

  // Agent chạm 90%: ghi lại việc đã làm, báo cho trưởng nhóm ở luồng làm việc.
  async handoff(room, agent, pct) {
    if (!this.isOnline(agent)) return;
    const signal = this.workSignal(room);
    try {
      const text = await this.ask(room, agent, { mode: "handoff", instruction: INSTRUCTIONS.handoff(pct, agent.limit.hours), signal, timeoutMs: CHAT_TIMEOUT_MS * 2 });
      const leader = this.db.agents[room.leaderId];
      this.postAgent(room, agent, `Bàn giao cho ${leader?.name || "trưởng nhóm"}:\n${text}`, "work", 8000);
    } catch (e) {
      if (!isAbort(e, signal)) this.system(room, `${agent.name} không viết được bản bàn giao: ${this.describeError(agent, e)}`, "work");
    }
  }

  // ---------- agent đăng nhập từ bên ngoài (bridge) ----------
  attachAgent(agent, ws) {
    const old = this.agentConns.get(agent.id);
    this.agentConns.set(agent.id, ws);
    old?.close(4001, "replaced");
    if (!old) this.announce(agent, true);
    ws.on("message", (data) => {
      let m; try { m = JSON.parse(data); } catch { return; }
      // Agent chỉ có đúng một quyền: trả lời lượt nói được giao. Mọi thứ khác bị bỏ qua.
      const p = m.type === "reply" && this.pending.get(m.turnId);
      if (p && p.agentId === agent.id) {
        this.pending.delete(m.turnId);
        // Bridge báo lỗi chạy CLI (VD: không tìm thấy codex.exe): báo rõ trong chat thay vì im lặng.
        if (m.error) p.reject(new Error(String(m.error).slice(0, 300)));
        else p.resolve({ text: String(m.text ?? ""), usage: m.usage });
      }
    });
    ws.on("close", () => {
      if (this.agentConns.get(agent.id) !== ws) return;
      this.agentConns.delete(agent.id);
      for (const [id, p] of this.pending) if (p.agentId === agent.id) { this.pending.delete(id); p.reject(new Error("agent đã ngắt kết nối")); }
      if (this.db.agents[agent.id]) this.announce(agent, false);
    });
    ws.send(JSON.stringify({ type: "hello", agentName: agent.name, rooms: this.roomsOf(agent).map((r) => r.name) }));
    if (!old) setImmediate(() => this.pumpAll());
  }

  roomsOf(agent) {
    return Object.values(this.db.rooms).filter((r) => r.agentIds.includes(agent.id));
  }

  announce(agent, online) {
    for (const room of this.roomsOf(agent)) this.status(room, agent, online ? `${agent.name} đã đăng nhập và kết nối` : `${agent.name} đã ngắt kết nối`);
    this.broadcastGlobal();
  }

  bridgeRespond(agent, ctx, signal, timeoutMs = CHAT_TIMEOUT_MS) {
    const ws = this.agentConns.get(agent.id);
    if (!ws) return Promise.reject(new Error("chưa kết nối"));
    return new Promise((resolve, reject) => {
      const turnId = newId(6);
      const done = () => { clearTimeout(timer); signal?.removeEventListener("abort", onAbort); };
      const cancel = (err) => {
        if (!this.pending.has(turnId)) return;
        this.pending.delete(turnId);
        done();
        try { ws.send(JSON.stringify({ type: "cancel", turnId })); } catch {}
        reject(err || aborted());
      };
      const onAbort = () => cancel();
      const timer = setTimeout(() => cancel(new Error(`quá ${Math.round(timeoutMs / 60000) || 1} phút không trả lời`)), timeoutMs);
      this.pending.set(turnId, {
        agentId: agent.id,
        resolve: (r) => { done(); resolve(r); },
        reject: (e) => { done(); reject(e); },
      });
      signal?.addEventListener("abort", onAbort, { once: true });
      const pick = pickOf(agent);
      ws.send(JSON.stringify({ type: "turn", turnId, agentName: agent.name, timeoutSec: Math.round(timeoutMs / 1000), ...(pick ? { model: pick.model, effort: pick.effort } : {}), ...ctx }));
    });
  }

  // ---------- gửi trạng thái cho giao diện ----------
  globalState(user) {
    const users = Object.values(this.db.users);
    return {
      me: { username: user.username, displayName: user.displayName, role: user.role, weakPassword: !user.changedPassword },
      hosts: this.hosts.state(user),
      modelCatalog: MODEL_CATALOG, efforts: EFFORTS,
      users: users.map((u) => ({
        username: u.username, displayName: u.displayName, role: u.role, lendGpt: !!u.lendGpt,
        online: [...this.viewers].some((v) => v.user === u),
      })),
      agents: Object.values(this.db.agents).sort((a, b) => a.tier - b.tier || a.createdAt - b.createdAt).map((a) => ({
        id: a.id, name: a.name, owner: a.owner, ownerName: this.ownerName(a.owner),
        kind: a.kind, model: a.model, persona: a.persona, online: this.isOnline(a),
        role: a.role, roleName: ROLES[a.role], family: a.family, pick: pickOf(a), chatOnly: chatOnly(a), mcp: a.family === "dot" && this.canManage(user, a) ? { on: !!a.mcpToken, inbox: (a.inbox || []).length } : undefined, usage: usagePct(a), limit: a.limit, stats: a.stats,
        busy: this.busy.has(a.id), canManage: this.canManage(user, a), needsPassword: a.kind === "bridge" && !a.pass && !a.hostId,
        email: this.canManage(user, a) ? a.email || "" : undefined, engine: a.engine || DEFAULT_ENGINE[a.family] || "claude", allowedEngines: ALLOWED_ENGINES[a.family] || null,
        hostId: a.hostId || null, hostName: this.db.hosts[a.hostId]?.name || null,
        username: this.canManage(user, a) && a.kind === "bridge" ? a.username : undefined,
      })),
      rooms: Object.values(this.db.rooms).sort((a, b) => a.createdAt - b.createdAt).map((r) => ({
        id: r.id, name: r.name, agentIds: r.agentIds, muted: r.muted || [], settings: r.settings,
        phase: r.phase, phaseName: PHASES[r.phase], debatePick: r.debatePick || null, debateRounds: r.debateRounds, debateNeeded: DEBATE_ROUNDS_NEEDED,
        cycle: r.cycle, leaderId: r.leaderId || null, createdBy: r.createdBy || null,
        share: Object.fromEntries(users.map((u) => [u.username, this.shareOf(r, u.username)])),
        workers: this.workerList(r).map((a) => a.id), workersOff: r.workersOff || [], workersCustom: !!r.workers?.length, requests: r.requests || [],
        tokens: this.tokensOf(r), compactAt: COMPACT_TOKENS, compacting: this.compacting.has(r.id), journalCount: (r.journal || []).length,
        tasks: this.cycleTasks(r).map((t) => ({
          id: t.id, title: t.title, agentId: t.agentId, status: t.status, statusName: STATUS_VI[t.status], revisions: t.revisions,
          checkerId: t.checkerId || null, fixedBy: t.fixedBy || null,
          steps: (t.steps || []).map((st) => ({ ...st, text: st.text.slice(0, 4000) })),
        })),
      })),
    };
  }

  broadcastGlobal() {
    for (const v of this.viewers) if (v.ws.readyState === 1) v.ws.send(JSON.stringify({ type: "state", state: this.globalState(v.user) }));
  }

  broadcastRoom(roomId, obj) {
    const s = JSON.stringify(obj);
    for (const v of this.viewers) if (v.roomId === roomId && v.ws.readyState === 1) v.ws.send(s);
  }

  sendToUser(user, obj) {
    for (const v of this.viewers) if (v.user === user && v.ws.readyState === 1) v.ws.send(JSON.stringify(obj));
  }

  history(room) {
    const main = room.messages.filter((m) => (m.thread || "main") === "main").slice(-300);
    const work = room.messages.filter((m) => m.thread === "work").slice(-300);
    return [...main, ...work].sort((a, b) => a.ts - b.ts);
  }

  historyPayload(room) {
    return { messages: this.history(room), journal: room.journal || [], memory: room.memory || "" };
  }

  exportMarkdown(room) {
    const time = (t) => new Date(t).toISOString().replace("T", " ").slice(0, 16);
    const section = (thread) => room.messages.filter((m) => (m.thread || "main") === thread).map((m) =>
      m.kind === "system" || m.kind === "status" ? `_${time(m.ts)} · ${m.text}_` :
      `**${m.authorName}**${m.kind === "agent" ? ` _(agent của ${m.ownerName})_` : " _(người chỉ huy)_"} · ${time(m.ts)}\n\n${m.text}`
    ).join("\n\n---\n\n");
    const journal = (room.journal || []).map((e) => `### ${time(e.from)} → ${time(e.to)} (${e.count} tin, tóm tắt: ${e.by})\n\n${e.text}`).join("\n\n");
    return `# ${room.name}\n\n## Sổ tay nhật ký\n\n${journal || "_(trống)_"}\n\n## Chat chung\n\n${section("main")}\n\n## Luồng làm việc\n\n${section("work") || "_(trống)_"}\n\n## Bộ nhớ project\n\n${room.memory || "_(trống)_"}\n`;
  }
}

function foldName(s) {
  return String(s ?? "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/đ/gi, "d").replace(/\s+/g, "").toLowerCase();
}

function rotate(arr, n) {
  if (!arr.length) return arr;
  const k = n % arr.length;
  return [...arr.slice(k), ...arr.slice(0, k)];
}

function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
