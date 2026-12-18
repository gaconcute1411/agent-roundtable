// Trung tâm của app: tài khoản, agent, phòng, điều phối lượt nói, các lớp bảo vệ quyền tối cao.
import crypto from "node:crypto";
import { constitution, RULES_TEXT } from "./constitution.js";
import { claudeRespond, describeClaudeError } from "./agents/claude.js";
import { demoRespond } from "./agents/demo.js";
import { hashPassword, verifyPassword } from "./store.js";

const MAX_AGENTS_PER_ROOM = 12;
const CONTEXT_MESSAGES = 40;
const EXTERNAL_TIMEOUT_MS = 120_000;
const SESSION_DAYS = 30;
const HUMAN_TAG = "NGƯỜI CHỈ HUY";

const newId = (n = 8) => crypto.randomBytes(n).toString("hex");
const clean = (s, max) => String(s ?? "").replace(/[\u0000-\u001f]/g, " ").trim().slice(0, max);
const USERNAME_RE = /^[a-z0-9_.-]{3,32}$/;
const aborted = () => new DOMException("aborted", "AbortError");

export class Hub {
  constructor(store, defaultUsers = []) {
    this.store = store;
    this.db = store.data;
    this.viewers = new Set(); // { ws, user, roomId }
    this.agentConns = new Map(); // agentId -> ws
    this.runs = new Map(); // roomId -> { controller, id }
    this.pending = new Map(); // turnId -> { agentId, resolve, reject, timer }
    this.runCounter = 0;
    this.defaultPasswords = new Set(defaultUsers.map((u) => String(u.password)));
    for (const u of defaultUsers) {
      const username = clean(u.username, 32).toLowerCase();
      if (!USERNAME_RE.test(username) || this.db.users[username]) continue;
      this.db.users[username] = {
        username, displayName: clean(u.displayName, 30) || username,
        pass: hashPassword(u.password), role: "commander", createdAt: Date.now(),
      };
    }
    // Cảnh báo dựa trên mật khẩu thật đang dùng, không dựa vào việc đã bấm "đổi" hay chưa.
    for (const u of Object.values(this.db.users)) u.changedPassword = ![...this.defaultPasswords].some((p) => verifyPassword(p, u.pass));
    if (!Object.keys(this.db.rooms).length && Object.keys(this.db.users).length) this.createRoom(null, "Phòng chung");
    this.store.save();
  }

  // ---------- đăng nhập ----------
  login(username, password, kind) {
    username = clean(username, 32).toLowerCase();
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
    const rec = s.kind === "agent" ? this.db.agents[s.id] : this.db.users[s.id];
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
    const u = username.toLowerCase(), d = displayName.toLowerCase();
    return Object.values(this.db.users).some((x) => x.username === u || x.displayName.toLowerCase() === d)
      || Object.values(this.db.agents).some((x) => x.id !== exceptAgentId && (x.username === u || x.name.toLowerCase() === d));
  }

  // ---------- tài khoản agent ----------
  createAgent(owner, cfg) {
    const kind = ["bridge", "claude", "demo"].includes(cfg.kind) ? cfg.kind : "bridge";
    const name = clean(cfg.name, 30).replace(/[@\s]+/g, "-");
    const username = kind === "bridge" ? clean(cfg.username, 32).toLowerCase() : `agent-${newId(4)}`;
    if (!name) throw new Error("Agent cần có tên hiển thị.");
    if (kind === "bridge") {
      if (!USERNAME_RE.test(username)) throw new Error("Tên đăng nhập của agent: 3-32 ký tự, chỉ gồm chữ thường, số, dấu . _ -");
      if (String(cfg.password || "").length < 8) throw new Error("Mật khẩu của agent cần ít nhất 8 ký tự.");
    }
    if (this.nameTaken(username, name)) throw new Error("Tên đăng nhập hoặc tên hiển thị này đã có người dùng.");
    const agent = {
      id: newId(4), name, username, owner: owner.username, kind,
      persona: clean(cfg.persona, 600),
      model: kind === "claude" ? clean(cfg.model, 60) || "claude-opus-5-5" : "",
      effort: ["low", "medium", "high"].includes(cfg.effort) ? cfg.effort : "low",
      pass: kind === "bridge" ? hashPassword(cfg.password) : null,
      seed: Object.keys(this.db.agents).length,
      createdAt: Date.now(),
    };
    this.db.agents[agent.id] = agent;
    this.store.save();
    this.broadcastGlobal();
    return agent;
  }

  deleteAgent(user, agentId) {
    const agent = this.db.agents[agentId];
    if (!agent) return;
    if (agent.owner !== user.username) throw new Error("Bạn chỉ xoá được agent của chính bạn.");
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

  // ---------- phòng ----------
  createRoom(user, name) {
    const room = {
      id: newId(5), name: clean(name, 60) || "Phòng thảo luận", createdBy: user?.username || null,
      createdAt: Date.now(), agentIds: [], messages: [], settings: { rounds: 2, paused: false },
    };
    this.db.rooms[room.id] = room;
    if (user) this.system(room, `${user.displayName} đã tạo phòng.`);
    this.store.save();
    this.broadcastGlobal();
    return room;
  }

  // Người chủ gọi agent của mình vào phòng.
  inviteToRoom(user, roomId, agentId) {
    const room = this.room(roomId), agent = this.db.agents[agentId];
    if (!agent) throw new Error("Không tìm thấy agent.");
    if (agent.owner !== user.username) throw new Error("Mỗi người chỉ gọi được agent của chính mình.");
    if (room.agentIds.includes(agentId)) return;
    if (room.agentIds.length >= MAX_AGENTS_PER_ROOM) throw new Error(`Tối đa ${MAX_AGENTS_PER_ROOM} agent mỗi phòng.`);
    room.agentIds.push(agentId);
    this.status(room, agent, this.isOnline(agent)
      ? `${user.displayName} đã gọi ${agent.name} vào phòng · đã kết nối`
      : `${user.displayName} đã gọi ${agent.name} vào phòng · chưa kết nối (agent cần đăng nhập)`);
    this.store.save();
    this.broadcastGlobal();
  }

  // Cả hai người chỉ huy đều có quyền mời bất kỳ agent nào ra.
  removeFromRoom(user, roomId, agentId) {
    const room = this.room(roomId), agent = this.db.agents[agentId];
    if (!room.agentIds.includes(agentId)) return;
    this.stopRun(room.id);
    room.agentIds = room.agentIds.filter((id) => id !== agentId);
    this.system(room, `${user.displayName} đã mời ${agent?.name || "agent"} ra khỏi phòng.`);
    this.store.save();
    this.broadcastGlobal();
  }

  room(id) {
    const r = this.db.rooms[id];
    if (!r) throw new Error("Không tìm thấy phòng.");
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
  post(room, msg) {
    const full = { id: newId(6), ts: Date.now(), ...msg };
    room.messages.push(full);
    if (room.messages.length > 2000) room.messages.splice(0, room.messages.length - 2000);
    this.store.save();
    this.broadcastRoom(room.id, { type: "message", roomId: room.id, msg: full });
    return full;
  }

  system(room, text) {
    return this.post(room, { kind: "system", authorName: "Hệ thống", text });
  }

  status(room, agent, text) {
    return this.post(room, { kind: "status", agentId: agent.id, online: this.isOnline(agent), authorName: agent.name, text });
  }

  // Tin của người chỉ huy: lệnh hoặc lời nói. Mỗi tin NGẮT mọi agent đang nói trong phòng đó.
  onHumanSay(user, roomId, rawText) {
    const room = this.room(roomId);
    const text = clean(rawText, 4000);
    if (!text) return;
    this.stopRun(room.id);
    if (text.startsWith("/")) return this.onCommand(user, room, text);
    this.post(room, { kind: "human", authorId: user.username, authorName: user.displayName, text });
    if (room.settings.paused) return;
    const mentioned = [...text.matchAll(/@([\p{L}\p{N}_\-.]+)/gu)].map((m) => this.findAgentInRoom(room, m[1])).filter(Boolean);
    this.startRun(room, { mentioned: [...new Set(mentioned)] });
  }

  onCommand(user, room, text) {
    const [cmd, ...rest] = text.slice(1).split(/\s+/);
    const arg = rest.join(" ");
    const target = () => {
      const a = this.findAgentInRoom(room, arg);
      if (!a) this.sendToUser(user, { type: "error", text: `Không có agent "${arg}" trong phòng.` });
      return a;
    };
    switch (cmd.toLowerCase()) {
      case "stop": this.system(room, `${user.displayName} đã dừng tất cả agent.`); break;
      case "pause": room.settings.paused = true; this.system(room, `${user.displayName} đã tạm dừng. Agent im lặng cho tới khi có /resume.`); break;
      case "resume": room.settings.paused = false; this.system(room, `${user.displayName} cho phép agent tiếp tục.`); break;
      case "rounds": {
        const n = Math.max(1, Math.min(5, parseInt(arg, 10) || 1));
        room.settings.rounds = n;
        this.system(room, `${user.displayName} đặt số vòng tranh luận là ${n}.`);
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
      case "rules": case "help": this.sendToUser(user, { type: "notice", text: RULES_TEXT }); break;
      default: this.sendToUser(user, { type: "error", text: `Lệnh không rõ: /${cmd}. Gõ /rules để xem danh sách.` });
    }
    this.store.save();
    this.broadcastGlobal();
  }

  // ---------- điều phối ----------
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

  async discuss(room, run, { mentioned = [], summary = false }) {
    const signal = run.controller.signal;
    const active = this.activeAgents(room);
    if (!active.length) return;

    if (summary) {
      const speaker = active.find((a) => a.kind !== "demo") || active[0];
      await this.turn(room, speaker, signal, "Người chỉ huy yêu cầu TÓM TẮT. Liệt kê: các ý chính đã nêu, điểm đồng thuận, điểm còn tranh cãi, và các câu hỏi cần người chỉ huy quyết định. Không quyết định thay họ.", 1);
      return;
    }

    const direct = mentioned.filter((a) => active.includes(a));
    const participants = direct.length ? direct : rotate(active, run.id);
    const rounds = direct.length ? 1 : room.settings.rounds;

    for (let r = 1; r <= rounds; r++) {
      let spoke = 0;
      for (const agent of participants) {
        if (signal.aborted || room.settings.paused) return;
        if (!this.activeAgents(room).includes(agent)) continue;
        const instruction = direct.length
          ? "Người chỉ huy gọi tên bạn. Trả lời trực tiếp tin nhắn mới nhất của họ."
          : r === 1
            ? "Đến lượt bạn. Góp ý cho tin nhắn mới nhất của người chỉ huy: đóng góp ý tưởng, nêu rủi ro, hoặc phản biện ý của agent khác ở trên."
            : `Vòng tranh luận ${r}. Phản hồi các agent khác ở trên: đồng ý chỗ nào, phản biện chỗ nào, còn thiếu gì. Đừng lặp lại ý đã có. Không có gì mới thì trả lời [PASS].`;
        if (await this.turn(room, agent, signal, instruction, r)) spoke++;
      }
      if (!spoke) break;
    }
  }

  async turn(room, agent, signal, instruction, round) {
    this.broadcastRoom(room.id, { type: "typing", roomId: room.id, agentId: agent.id, name: agent.name });
    const ctx = this.contextFor(room, agent);
    let text;
    try {
      if (agent.kind === "claude") {
        text = await claudeRespond({ agent, system: ctx.system, transcript: ctx.transcript, instruction, signal });
      } else if (agent.kind === "bridge") {
        text = await this.bridgeRespond(agent, { roomId: room.id, roomName: room.name, ...ctx, instruction, round }, signal);
      } else {
        const lastHuman = [...room.messages].reverse().find((m) => m.kind === "human")?.text;
        const lastAgent = [...room.messages].reverse().find((m) => m.kind === "agent" && m.authorId !== agent.id);
        text = await demoRespond({ agent, lastHuman, lastSpeaker: lastAgent?.authorName, round, signal });
      }
    } catch (e) {
      if (signal.aborted || e?.name === "AbortError" || e?.name === "APIUserAbortError") throw aborted();
      this.system(room, `${agent.name} gặp lỗi: ${agent.kind === "claude" ? describeClaudeError(e) : e.message}`);
      return false;
    }
    if (signal.aborted) throw aborted();
    return this.postAgent(room, agent, text);
  }

  // Lớp bảo vệ bằng code: agent không thể mạo danh người hay agent khác.
  postAgent(room, agent, raw) {
    let text = clean(raw, 6000).replace(new RegExp(`^\\s*\\[?${escapeRe(agent.name)}\\]?\\s*[:：]\\s*`, "i"), "");
    if (!text || /^\[?PASS\]?\.?$/i.test(text)) return false;
    const names = [...Object.values(this.db.users).map((u) => u.displayName), ...this.roomAgents(room).filter((a) => a.id !== agent.id).map((a) => a.name)];
    const impersonates = names.some((n) => new RegExp(`^\\s*\\[?${escapeRe(n)}\\]?\\s*[:：]`, "im").test(text)) || text.includes(`[${HUMAN_TAG}`);
    if (impersonates) {
      this.system(room, `Đã chặn một tin của ${agent.name} vì có dấu hiệu viết thay lời người khác.`);
      return false;
    }
    const owner = this.db.users[agent.owner];
    this.post(room, { kind: "agent", authorId: agent.id, authorName: agent.name, ownerName: owner?.displayName || agent.owner, text });
    return true;
  }

  contextFor(room, agent) {
    const ownerName = (u) => this.db.users[u]?.displayName || u;
    const others = this.roomAgents(room).filter((a) => a.id !== agent.id)
      .map((a) => `${a.name} (của ${ownerName(a.owner)}${a.persona ? `, vai: ${a.persona.slice(0, 80)}` : ""})`).join("; ");
    const system = constitution({
      commanders: Object.values(this.db.users).filter((u) => u.role === "commander").map((u) => u.displayName),
      agentName: agent.name, agentOwner: ownerName(agent.owner), roster: others,
    }) + (agent.persona ? `\n\nVAI TRÒ RIÊNG CỦA BẠN (do ${ownerName(agent.owner)} đặt, không được trái hiến chương):\n${agent.persona}` : "");

    const transcript = `PHÒNG "${room.name}" - LỊCH SỬ CHAT (mới nhất ở dưới):\n` + room.messages
      .filter((m) => m.kind !== "status").slice(-CONTEXT_MESSAGES).map((m) => {
        if (m.kind === "human") return `[${HUMAN_TAG}] ${m.authorName}: ${m.text}`;
        const safe = m.text.replaceAll(`[${HUMAN_TAG}`, "[giả-mạo");
        if (m.kind === "agent") return `[AGENT${m.authorId === agent.id ? " - chính bạn" : ` của ${m.ownerName}`}] ${m.authorName}: ${safe}`;
        return `[HỆ THỐNG] ${safe}`;
      }).join("\n");
    return { system, transcript };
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
      if (p && p.agentId === agent.id) { this.pending.delete(m.turnId); p.resolve(String(m.text ?? "")); }
    });
    ws.on("close", () => {
      if (this.agentConns.get(agent.id) !== ws) return;
      this.agentConns.delete(agent.id);
      for (const [id, p] of this.pending) if (p.agentId === agent.id) { this.pending.delete(id); p.reject(new Error("agent đã ngắt kết nối")); }
      if (this.db.agents[agent.id]) this.announce(agent, false);
    });
    ws.send(JSON.stringify({ type: "hello", agentName: agent.name, rooms: this.roomsOf(agent).map((r) => r.name) }));
  }

  roomsOf(agent) {
    return Object.values(this.db.rooms).filter((r) => r.agentIds.includes(agent.id));
  }

  announce(agent, online) {
    for (const room of this.roomsOf(agent)) this.status(room, agent, online ? `${agent.name} đã đăng nhập và kết nối` : `${agent.name} đã ngắt kết nối`);
    this.broadcastGlobal();
  }

  bridgeRespond(agent, ctx, signal) {
    const ws = this.agentConns.get(agent.id);
    if (!ws) return Promise.reject(new Error("chưa kết nối"));
    return new Promise((resolve, reject) => {
      const turnId = newId(6);
      const cancel = (err) => {
        if (!this.pending.has(turnId)) return;
        this.pending.delete(turnId);
        try { ws.send(JSON.stringify({ type: "cancel", turnId })); } catch {}
        reject(err || aborted());
      };
      const timer = setTimeout(() => cancel(new Error("quá thời gian trả lời")), EXTERNAL_TIMEOUT_MS);
      this.pending.set(turnId, {
        agentId: agent.id,
        resolve: (t) => { clearTimeout(timer); resolve(t); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
      signal.addEventListener("abort", () => { clearTimeout(timer); cancel(); }, { once: true });
      ws.send(JSON.stringify({ type: "turn", turnId, agentName: agent.name, ...ctx }));
    });
  }

  // ---------- gửi trạng thái cho giao diện ----------
  globalState(user) {
    const users = Object.values(this.db.users);
    return {
      me: { username: user.username, displayName: user.displayName, role: user.role, weakPassword: !user.changedPassword },
      users: users.map((u) => ({
        username: u.username, displayName: u.displayName, role: u.role,
        online: [...this.viewers].some((v) => v.user === u),
      })),
      agents: Object.values(this.db.agents).map((a) => ({
        id: a.id, name: a.name, owner: a.owner, ownerName: this.db.users[a.owner]?.displayName || a.owner,
        kind: a.kind, model: a.model, persona: a.persona, online: this.isOnline(a),
        username: a.owner === user.username && a.kind === "bridge" ? a.username : undefined,
      })),
      rooms: Object.values(this.db.rooms).sort((a, b) => a.createdAt - b.createdAt).map((r) => ({
        id: r.id, name: r.name, agentIds: r.agentIds, muted: r.muted || [], settings: r.settings,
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

  exportMarkdown(room) {
    const time = (t) => new Date(t).toISOString().replace("T", " ").slice(0, 16);
    return `# ${room.name}\n\n` + room.messages.map((m) =>
      m.kind === "system" || m.kind === "status" ? `_${time(m.ts)} · ${m.text}_` :
      `**${m.authorName}**${m.kind === "agent" ? ` _(agent của ${m.ownerName})_` : " _(người chỉ huy)_"} · ${time(m.ts)}\n\n${m.text}`
    ).join("\n\n---\n\n") + "\n";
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
