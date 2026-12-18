// Trung tâm của app: tài khoản, agent, project, điều phối lượt nói, quy trình làm việc, hạn mức,
// và các lớp bảo vệ quyền tối cao của người chỉ huy.
import crypto from "node:crypto";
import { constitution, RULES_TEXT } from "./constitution.js";
import { claudeRespond, describeClaudeError } from "./agents/claude.js";
import { demoRespond } from "./agents/demo.js";
import { hashPassword, verifyPassword } from "./store.js";
import { Hosts, DEFAULT_ENGINE } from "./hosts.js";
import {
  DEBATE_ROUNDS_NEEDED, QUOTA_WARN, MAX_REVISIONS, MAX_TASKS, PHASES, ROLES, INSTRUCTIONS,
  isLeader, familyOf, estimateTokens, usagePct, recordUsage, parseTasks, parseReview, stripTasks,
} from "./workflow.js";

const MAX_AGENTS_PER_ROOM = 12;
const CONTEXT_MESSAGES = 40;
const WORK_CONTEXT_MESSAGES = 30;
const CHAT_TIMEOUT_MS = 120_000;
const LEADER_TIMEOUT_MS = 10 * 60_000;
const TASK_TIMEOUT_MS = (Number(process.env.TASK_TIMEOUT_MIN) || 30) * 60_000;
const MEMORY_MAX = 8000;
const SESSION_DAYS = 30;
const HUMAN_TAG = "NGƯỜI CHỈ HUY";
const SHARED = "shared";
const TERMINAL = new Set(["done", "failed", "cancelled"]);
const QA_FAMILIES = new Set(["gpt", "codex", "gemini"]);
const STATUS_VI = { pending: "chờ làm", running: "đang làm", review: "chờ duyệt", done: "đã duyệt", failed: "chưa đạt", cancelled: "đã huỷ" };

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
    this.pending = new Map(); // turnId -> { agentId, resolve, reject }
    this.runCounter = 0;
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
      this.db.agents[a.id] = a;
    });

    this.db.seededAgents = true;
    for (const a of Object.values(this.db.agents)) this.migrateAgent(a);
    for (const room of Object.values(this.db.rooms)) this.recoverRoom(room);
    if (!Object.keys(this.db.rooms).length && Object.keys(this.db.users).length) this.createRoom(null, "Project chung");
    this.store.save();
  }

  // Dữ liệu từ bản cũ (v0.2) hoặc sau khi server khởi động lại giữa chừng.
  migrateAgent(a) {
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
    let interrupted = false;
    for (const t of room.tasks) if (t.status === "running") { t.status = "pending"; interrupted = true; }
    const back = { planning: "discussion", reporting: "working", evaluating: "review" }[room.phase];
    if (back) { room.phase = back; interrupted = true; }
    if (room.phase === "working") {
      room.settings.paused = true;
      if (interrupted) this.system(room, "Server vừa khởi động lại khi đang làm việc. Công việc đang tạm dừng; gõ /resume để chạy tiếp.", "main", false);
    }
  }

  // ---------- đăng nhập ----------
  login(username, password, kind) {
    username = cleanLine(username, 32).toLowerCase();
    const rec = kind === "agent"
      ? Object.values(this.db.agents).find((a) => a.username === username && a.kind === "bridge")
      : this.db.users[username];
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

  deleteAgent(user, agentId) {
    const agent = this.db.agents[agentId];
    if (!agent) return;
    if (!this.canManage(user, agent)) throw new Error("Bạn chỉ xoá được agent của bạn hoặc agent dùng chung.");
    if (agent.hostId) this.hosts.stopAgent(user, agentId);
    for (const room of Object.values(this.db.rooms)) if (room.agentIds.includes(agentId)) this.removeFromRoom(user, room.id, agentId);
    this.agentConns.get(agentId)?.close(4000, "deleted");
    for (const [t, s] of Object.entries(this.db.sessions)) if (s.kind === "agent" && s.id === agentId) delete this.db.sessions[t];
    delete this.db.agents[agentId];
    this.store.save();
    this.broadcastGlobal();
  }

  isOnline(agent) {
    return agent.kind !== "bridge" || this.agentConns.has(agent.id);
  }

  // ---------- project (bên trong vẫn gọi là room) ----------
  createRoom(user, name, agentIds = []) {
    const room = {
      id: newId(5), name: cleanLine(name, 60) || "Project mới", createdBy: user?.username || null,
      createdAt: Date.now(), agentIds: [], messages: [], settings: { rounds: DEBATE_ROUNDS_NEEDED, paused: false },
      phase: "discussion", debateRounds: 0, cycle: 0, tasks: [], memory: "",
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

  findAgentInRoom(room, name) {
    const n = String(name || "").replace(/^@/, "").toLowerCase();
    return this.roomAgents(room).find((a) => a.name.toLowerCase() === n);
  }

  // ---------- tin nhắn ----------
  post(room, msg, broadcast = true) {
    const full = { id: newId(6), ts: Date.now(), thread: "main", ...msg };
    room.messages.push(full);
    if (room.messages.length > 3000) room.messages.splice(0, room.messages.length - 3000);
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

  // Tin của người chỉ huy: lệnh hoặc lời nói. Mỗi tin NGẮT mọi agent đang nói ở chat chung.
  // Việc đang làm ở luồng làm việc chỉ dừng khi có /stop.
  onHumanSay(user, roomId, rawText) {
    const room = this.room(roomId);
    const text = clean(rawText, 4000);
    if (!text) return;
    this.stopRun(room.id);
    if (text.startsWith("/")) return this.onCommand(user, room, text);
    this.post(room, { kind: "human", authorId: user.username, authorName: user.displayName, text });
    if (room.settings.paused) return;
    const mentioned = [...new Set([...text.matchAll(/@([\p{L}\p{N}_\-.]+)/gu)].map((m) => this.findAgentInRoom(room, m[1])).filter(Boolean))];
    if (mentioned.length) return this.startRun(room, { mentioned });
    if (room.phase === "discussion") return this.startRun(room, {});
    if (room.phase === "review") return this.startRun(room, { qa: true });
    // Đang phân việc / làm việc / báo cáo: agent không tự trả lời ở chat chung, trừ khi được gọi tên.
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
      case "rounds": {
        const n = Math.max(1, Math.min(5, parseInt(arg, 10) || 1));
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

  activeAgents(room) {
    const muted = new Set(room.muted || []);
    return this.roomAgents(room).filter((a) => !muted.has(a.id) && this.isOnline(a));
  }

  async discuss(room, run, { mentioned = [], summary = false, qa = false }) {
    const signal = run.controller.signal;
    const active = this.activeAgents(room);

    if (summary) {
      const speaker = active.find((a) => a.kind !== "demo") || active[0];
      if (speaker) await this.turn(room, speaker, signal, "Người chỉ huy yêu cầu TÓM TẮT. Liệt kê: các ý chính đã nêu, điểm đồng thuận, điểm còn tranh cãi, và các câu hỏi cần người chỉ huy quyết định. Không quyết định thay họ.", 1);
      return;
    }

    const direct = mentioned.filter((a) => this.isOnline(a));
    if (direct.length) {
      for (const agent of direct) {
        if (signal.aborted || room.settings.paused) return;
        await this.turn(room, agent, signal, "Người chỉ huy gọi tên bạn. Trả lời trực tiếp tin nhắn mới nhất của họ.", 1);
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
    const debaters = active.filter((a) => usagePct(a) < QUOTA_WARN);
    if (!debaters.length) return;
    const workers = rotate(debaters.filter((a) => !isLeader(a)), run.id);
    const leaders = debaters.filter(isLeader).sort((a, b) => a.tier - b.tier);
    const participants = [...workers, ...leaders]; // trưởng nhóm nói cuối mỗi đợt để tổng hợp

    for (let r = 1; r <= room.settings.rounds; r++) {
      let spoke = 0;
      for (const agent of participants) {
        if (signal.aborted || room.settings.paused) return;
        if (!this.activeAgents(room).includes(agent) || usagePct(agent) >= QUOTA_WARN) continue;
        const instruction = r === 1 && room.debateRounds === 0
          ? "Đến lượt bạn. Góp ý cho tin nhắn mới nhất của người chỉ huy: đóng góp ý tưởng, nêu rủi ro, hoặc phản biện ý của agent khác ở trên."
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
    // Mở đầu bằng tên người/agent khác, hoặc có dòng nào mở đầu bằng tên người chỉ huy = viết thay lời họ.
    // (Báo cáo của trưởng nhóm được phép có dòng "Gemini-PRO1: ..." ở giữa tin.)
    const humans = Object.values(this.db.users).map((u) => u.displayName);
    const others = [...humans, ...this.roomAgents(room).filter((a) => a.id !== agent.id).map((a) => a.name)];
    const starts = (n, flags) => new RegExp(`^\\s*\\[?${escapeRe(n)}\\]?\\s*[:：]`, flags).test(text);
    const impersonates = others.some((n) => starts(n, "i")) || humans.some((n) => starts(n, "im")) || text.includes(`[${HUMAN_TAG}`);
    if (impersonates) {
      this.system(room, `Đã chặn một tin của ${agent.name} vì có dấu hiệu viết thay lời người khác.`, thread);
      return false;
    }
    this.post(room, { kind: "agent", authorId: agent.id, authorName: agent.name, ownerName: this.ownerName(agent.owner), text, thread });
    return true;
  }

  // ---------- gọi agent (mọi loại lượt đều qua đây) ----------
  async ask(room, agent, { mode, instruction, signal, round = 1, timeoutMs, task }) {
    if (signal?.aborted) throw aborted();
    const ctx = this.contextFor(room, agent, mode);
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
      + (room.memory ? `\n\nBỘ NHỚ CỦA PROJECT "${room.name}" (chỉ dùng trong project này):\n${room.memory}` : "");

    const header = `PROJECT "${room.name}" · giai đoạn: ${PHASES[room.phase]} · chu kỳ ${room.cycle}`;
    if (mode === "task" || mode === "handoff") {
      const mine = this.cycleTasks(room).filter((t) => t.agentId === agent.id).map((t) => `- "${t.title}": ${STATUS_VI[t.status]}`).join("\n");
      return { system, transcript: `${header}\n${mine ? `Nhiệm vụ của bạn trong chu kỳ này:\n${mine}` : ""}` };
    }
    const sections = [header];
    if (mode !== "review") sections.push("CHAT CHUNG (mới nhất ở dưới):\n" + this.renderThread(room, agent, "main", CONTEXT_MESSAGES));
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
    return agent && this.isOnline(agent) && usagePct(agent) < QUOTA_WARN;
  }

  // Trưởng nhóm hiện tại. Nếu người đang giữ vai ngắt kết nối hoặc chạm 90% hạn mức,
  // chuyển cho trưởng nhóm kế tiếp theo thứ bậc (Claude-PRO1 → Claude-PRO2 → Antigravity).
  leaderFor(room) {
    const cur = this.db.agents[room.leaderId];
    if (cur && room.agentIds.includes(cur.id) && this.canWork(cur)) return cur;
    const next = this.roomAgents(room).filter((a) => isLeader(a) && this.canWork(a)).sort((a, b) => a.tier - b.tier)[0];
    if (next) {
      if (cur) this.system(room, `${cur.name} ${this.isOnline(cur) ? `đã dùng ${usagePct(cur)}% hạn mức` : "đã ngắt kết nối"}. ${next.name} tiếp quản vai trưởng nhóm.`);
      room.leaderId = next.id;
      this.broadcastGlobal();
    }
    return next || null;
  }

  callLeader(user, room, agent, mode) {
    if (!isLeader(agent)) throw new Error(`${agent.name} không phải trưởng nhóm. Chỉ Claude (Leader) hoặc Antigravity (Vice Leader) được phân việc.`);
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
    for (const t of tasks) room.tasks.push({ id: newId(4), cycle: room.cycle, ...t, status: "pending", revisions: 0, errors: 0, result: "", feedback: "", createdAt: Date.now() });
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
    const tasks = [], problems = [];
    for (const p of parsed.slice(0, MAX_TASKS)) {
      let agent = this.findAgentInRoom(room, p.target);
      if (!agent && familyOf(p.target)) agent = this.pickWorker(room, familyOf(p.target));
      if (!agent) { problems.push(`@${p.target} không có trong project`); continue; }
      if (isLeader(agent)) { problems.push(`${agent.name} là trưởng nhóm, không nhận việc thực thi`); continue; }
      tasks.push({ title: cleanLine(p.title, 120), prompt: clean(p.prompt, 8000), agentId: agent.id, originalAgentId: agent.id });
    }
    if (parsed.length > MAX_TASKS) problems.push(`chỉ nhận ${MAX_TASKS} nhiệm vụ đầu`);
    return { tasks, problems };
  }

  // Chọn tài khoản thực thi cùng họ: ưu tiên đang rảnh, còn hạn mức, cấp cao hơn.
  pickWorker(room, family, exceptId) {
    const pool = this.roomAgents(room).filter((a) => a.family === family && !isLeader(a) && a.id !== exceptId).sort((a, b) => a.tier - b.tier);
    return pool.find((a) => this.canWork(a) && !this.busy.has(a.id)) || pool.find((a) => this.canWork(a)) || pool[0] || null;
  }

  // Bộ điều phối: gọi lại mỗi khi có gì thay đổi (nhiệm vụ xong, agent kết nối, hạn mức đổi, /resume...).
  pump(room) {
    if (room.phase !== "working" || room.settings.paused) return;
    const tasks = this.cycleTasks(room);
    for (const t of tasks) if (t.status === "pending") this.dispatch(room, t);
    const toReview = tasks.find((t) => t.status === "review");
    if (toReview && !this.leaderBusy.has(room.id)) this.reviewTask(room, toReview);
    if (tasks.every((t) => TERMINAL.has(t.status)) && !this.leaderBusy.has(room.id)) this.report(room);
  }

  dispatch(room, t) {
    let agent = this.db.agents[t.agentId];
    if (!room.agentIds.includes(t.agentId)) agent = null;
    if (!this.canWork(agent)) {
      // Không phân biệt tài khoản của Đức hay của Quyền: chuyển sang tài khoản cùng họ còn hạn mức.
      const alt = this.pickWorker(room, agent?.family || this.db.agents[t.originalAgentId]?.family, agent?.id);
      if (alt && this.canWork(alt)) {
        const why = !agent ? "không còn trong project" : !this.isOnline(agent) ? "chưa kết nối" : `đã dùng ${usagePct(agent)}% hạn mức`;
        this.system(room, `Chuyển "${t.title}" từ ${agent?.name || "?"} sang ${alt.name} (${agent?.name || "agent cũ"} ${why}).`, "work");
        t.agentId = alt.id;
        t.blockedNote = false;
        agent = alt;
      } else {
        if (!t.blockedNote) {
          t.blockedNote = true;
          this.system(room, `"${t.title}" đang chờ: chưa có agent ${agent?.family || ""} nào kết nối và còn dưới ${QUOTA_WARN}% hạn mức. Có thể đăng nhập thêm tài khoản, /usage để cập nhật hạn mức, hoặc /report để báo cáo phần đã xong.`, "work");
        }
        return;
      }
    }
    if (this.busy.has(agent.id)) return; // agent đang làm việc khác, đợi
    this.runTask(room, t, agent);
  }

  async runTask(room, t, agent) {
    const signal = this.workSignal(room);
    t.status = "running";
    this.busy.set(agent.id, { roomId: room.id, taskId: t.id });
    this.system(room, `→ ${agent.name} nhận "${t.title}"${t.revisions ? ` (lần sửa ${t.revisions})` : ""}.`, "work");
    this.broadcastGlobal();
    try {
      const text = await this.ask(room, agent, { mode: "task", instruction: INSTRUCTIONS.task(t), signal, timeoutMs: TASK_TIMEOUT_MS, task: t });
      t.result = clean(text, 20000) || "(không có kết quả)";
      t.status = "review";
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
      const text = await this.ask(room, leader, { mode: "review", instruction: INSTRUCTIONS.review(t, worker?.name || "agent"), signal, timeoutMs: LEADER_TIMEOUT_MS });
      if (t.status !== "review") return;
      const { approved, feedback } = parseReview(text);
      this.postAgent(room, leader, text, "work");
      if (approved) {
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
      if (p && p.agentId === agent.id) { this.pending.delete(m.turnId); p.resolve({ text: String(m.text ?? ""), usage: m.usage }); }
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
      ws.send(JSON.stringify({ type: "turn", turnId, agentName: agent.name, timeoutSec: Math.round(timeoutMs / 1000), ...ctx }));
    });
  }

  // ---------- gửi trạng thái cho giao diện ----------
  globalState(user) {
    const users = Object.values(this.db.users);
    return {
      me: { username: user.username, displayName: user.displayName, role: user.role, weakPassword: !user.changedPassword },
      hosts: this.hosts.state(user),
      users: users.map((u) => ({
        username: u.username, displayName: u.displayName, role: u.role,
        online: [...this.viewers].some((v) => v.user === u),
      })),
      agents: Object.values(this.db.agents).sort((a, b) => a.tier - b.tier || a.createdAt - b.createdAt).map((a) => ({
        id: a.id, name: a.name, owner: a.owner, ownerName: this.ownerName(a.owner),
        kind: a.kind, model: a.model, persona: a.persona, online: this.isOnline(a),
        role: a.role, roleName: ROLES[a.role], family: a.family, usage: usagePct(a), limit: a.limit, stats: a.stats,
        busy: this.busy.has(a.id), canManage: this.canManage(user, a), needsPassword: a.kind === "bridge" && !a.pass && !a.hostId,
        email: this.canManage(user, a) ? a.email || "" : undefined, engine: a.engine || DEFAULT_ENGINE[a.family] || "claude",
        hostId: a.hostId || null, hostName: this.db.hosts[a.hostId]?.name || null,
        username: this.canManage(user, a) && a.kind === "bridge" ? a.username : undefined,
      })),
      rooms: Object.values(this.db.rooms).sort((a, b) => a.createdAt - b.createdAt).map((r) => ({
        id: r.id, name: r.name, agentIds: r.agentIds, muted: r.muted || [], settings: r.settings,
        phase: r.phase, phaseName: PHASES[r.phase], debateRounds: r.debateRounds, debateNeeded: DEBATE_ROUNDS_NEEDED,
        cycle: r.cycle, leaderId: r.leaderId || null,
        tasks: this.cycleTasks(r).map((t) => ({ id: t.id, title: t.title, agentId: t.agentId, status: t.status, statusName: STATUS_VI[t.status], revisions: t.revisions })),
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

  exportMarkdown(room) {
    const time = (t) => new Date(t).toISOString().replace("T", " ").slice(0, 16);
    const section = (thread) => room.messages.filter((m) => (m.thread || "main") === thread).map((m) =>
      m.kind === "system" || m.kind === "status" ? `_${time(m.ts)} · ${m.text}_` :
      `**${m.authorName}**${m.kind === "agent" ? ` _(agent của ${m.ownerName})_` : " _(người chỉ huy)_"} · ${time(m.ts)}\n\n${m.text}`
    ).join("\n\n---\n\n");
    return `# ${room.name}\n\n## Chat chung\n\n${section("main")}\n\n## Luồng làm việc\n\n${section("work") || "_(trống)_"}\n\n## Bộ nhớ project\n\n${room.memory || "_(trống)_"}\n`;
  }
}

function rotate(arr, n) {
  if (!arr.length) return arr;
  const k = n % arr.length;
  return [...arr.slice(k), ...arr.slice(0, k)];
}

function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
