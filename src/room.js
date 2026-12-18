import crypto from "node:crypto";
import { constitution, RULES_TEXT } from "./constitution.js";
import { claudeRespond, describeClaudeError } from "./agents/claude.js";
import { demoRespond } from "./agents/demo.js";

const MAX_COMMANDERS = 2;
const MAX_AGENTS = 12;
const CONTEXT_MESSAGES = 40;
const EXTERNAL_TIMEOUT_MS = 90_000;
const HUMAN_TAG = "NGƯỜI CHỈ HUY";

const newId = (n = 8) => crypto.randomBytes(n).toString("hex");
const clean = (s, max) => String(s ?? "").replace(/[\u0000-\u001f]/g, " ").trim().slice(0, max);

export class Room {
  constructor(name) {
    this.id = newId(5);
    this.name = clean(name, 60) || "Phòng thảo luận";
    this.inviteCode = newId(6);
    this.humans = new Map(); // token -> human
    this.agents = new Map(); // id -> agent
    this.messages = [];
    this.settings = { rounds: 2, paused: false };
    this.viewers = new Set(); // { ws, human }
    this.run = null; // { controller, id }
    this.runCounter = 0;
    this.createdAt = Date.now();
  }

  // ---------- thành viên ----------
  addHuman(name) {
    const commanders = [...this.humans.values()].filter((h) => h.role === "commander");
    const human = {
      id: newId(4),
      token: newId(16),
      name: this.uniqueName(clean(name, 30) || "Khách"),
      role: commanders.length < MAX_COMMANDERS ? "commander" : "observer",
    };
    this.humans.set(human.token, human);
    this.system(`${human.name} đã vào phòng với vai trò ${human.role === "commander" ? "người chỉ huy" : "người xem (không có quyền ra lệnh)"}.`);
    return human;
  }

  uniqueName(name) {
    const taken = new Set([...this.humans.values(), ...this.agents.values()].map((x) => x.name.toLowerCase()));
    let n = name, i = 2;
    while (taken.has(n.toLowerCase())) n = `${name}${i++}`;
    return n;
  }

  commanders() {
    return [...this.humans.values()].filter((h) => h.role === "commander");
  }

  addAgent(owner, cfg) {
    if (owner.role !== "commander") throw new Error("Chỉ người chỉ huy mới được thêm agent.");
    if (this.agents.size >= MAX_AGENTS) throw new Error(`Tối đa ${MAX_AGENTS} agent mỗi phòng.`);
    const type = ["claude", "external", "demo"].includes(cfg.type) ? cfg.type : "demo";
    const agent = {
      id: newId(4),
      name: this.uniqueName(clean(cfg.name, 30).replace(/[@\s]+/g, "-") || "Agent"),
      ownerId: owner.id,
      ownerName: owner.name,
      type,
      persona: clean(cfg.persona, 600),
      model: type === "claude" ? clean(cfg.model, 60) || "claude-opus-5-5" : "",
      effort: ["low", "medium", "high"].includes(cfg.effort) ? cfg.effort : "low",
      apiKey: type === "claude" ? clean(cfg.apiKey, 300) : "", // chỉ giữ trong RAM, không bao giờ gửi ra ngoài
      token: type === "external" ? newId(16) : "",
      muted: false,
      seed: this.agents.size,
      ws: null,
      pending: null,
    };
    this.agents.set(agent.id, agent);
    this.system(`${owner.name} đã thêm agent ${agent.name} (${type === "claude" ? agent.model : type}).`);
    this.broadcastState();
    return agent;
  }

  removeAgent(agent, by) {
    this.cancelPending(agent);
    agent.ws?.close(4000, "removed");
    this.agents.delete(agent.id);
    this.system(`${by.name} đã mời agent ${agent.name} ra khỏi phòng.`);
    this.broadcastState();
  }

  findAgent(name) {
    const n = String(name || "").replace(/^@/, "").toLowerCase();
    return [...this.agents.values()].find((a) => a.name.toLowerCase() === n);
  }

  // ---------- tin nhắn ----------
  post(msg) {
    const full = { id: newId(6), ts: Date.now(), ...msg };
    this.messages.push(full);
    if (this.messages.length > 2000) this.messages.shift();
    this.broadcast({ type: "message", msg: full });
    return full;
  }

  system(text) {
    return this.post({ kind: "system", authorName: "Hệ thống", text });
  }

  // Người gửi tin: lệnh hoặc lời nói. Mỗi tin của người chỉ huy NGẮT mọi agent đang nói.
  async onHumanSay(human, rawText) {
    const text = clean(rawText, 4000);
    if (!text) return;
    if (human.role !== "commander") {
      this.sendTo(human, { type: "error", text: "Bạn đang là người xem, không thể gửi tin hay ra lệnh." });
      return;
    }
    this.stopRun(); // quyền tối cao: người nói là agent im
    if (text.startsWith("/")) return this.onCommand(human, text);
    this.post({ kind: "human", authorId: human.id, authorName: human.name, text });
    if (this.settings.paused) return;
    const mentioned = [...text.matchAll(/@([\p{L}\p{N}_\-.]+)/gu)]
      .map((m) => this.findAgent(m[1]))
      .filter(Boolean);
    this.startRun({ mentioned: [...new Set(mentioned)] });
  }

  onCommand(human, text) {
    const [cmd, ...rest] = text.slice(1).split(/\s+/);
    const arg = rest.join(" ");
    const target = () => {
      const a = this.findAgent(arg);
      if (!a) this.sendTo(human, { type: "error", text: `Không tìm thấy agent "${arg}".` });
      return a;
    };
    switch (cmd.toLowerCase()) {
      case "stop":
        this.system(`${human.name} đã dừng tất cả agent.`);
        break;
      case "pause":
        this.settings.paused = true;
        this.system(`${human.name} đã tạm dừng. Agent sẽ không nói cho tới khi có /resume.`);
        break;
      case "resume":
        this.settings.paused = false;
        this.system(`${human.name} cho phép agent tiếp tục.`);
        break;
      case "rounds": {
        const n = Math.max(1, Math.min(5, parseInt(arg, 10) || 1));
        this.settings.rounds = n;
        this.system(`${human.name} đặt số vòng tranh luận là ${n}.`);
        break;
      }
      case "mute": case "unmute": {
        const a = target();
        if (a) { a.muted = cmd === "mute"; this.system(`${human.name} đã ${a.muted ? "tắt" : "bật"} tiếng ${a.name}.`); }
        break;
      }
      case "kick": {
        const a = target();
        if (a) this.removeAgent(a, human);
        break;
      }
      case "summary":
        this.startRun({ summary: true });
        break;
      case "rules": case "help":
        this.sendTo(human, { type: "notice", text: RULES_TEXT });
        break;
      default:
        this.sendTo(human, { type: "error", text: `Lệnh không rõ: /${cmd}. Gõ /rules để xem danh sách.` });
    }
    this.broadcastState();
  }

  // ---------- điều phối ----------
  stopRun() {
    if (!this.run) return;
    this.run.controller.abort();
    for (const a of this.agents.values()) this.cancelPending(a);
    this.run = null;
    this.broadcast({ type: "typing", agentId: null });
  }

  startRun(opts) {
    const controller = new AbortController();
    const run = { controller, id: ++this.runCounter };
    this.run = run;
    this.discuss(run, opts)
      .catch((e) => { if (e?.name !== "AbortError") console.error("run error", e); })
      .finally(() => {
        if (this.run === run) { this.run = null; this.broadcast({ type: "typing", agentId: null }); }
      });
  }

  async discuss(run, { mentioned = [], summary = false }) {
    const signal = run.controller.signal;
    const active = [...this.agents.values()].filter((a) => !a.muted);
    if (!active.length) return;

    if (summary) {
      const speaker = active.find((a) => a.type === "claude") || active[0];
      await this.turn(speaker, signal, "Người chỉ huy yêu cầu TÓM TẮT. Liệt kê: các ý chính đã nêu, điểm mọi người đồng thuận, điểm còn tranh cãi, và các câu hỏi cần người chỉ huy quyết định. Không đưa ra quyết định thay họ.", 1);
      return;
    }

    const direct = mentioned.filter((a) => !a.muted);
    const participants = direct.length ? direct : rotate(active, run.id);
    const rounds = direct.length ? 1 : this.settings.rounds;

    for (let r = 1; r <= rounds; r++) {
      let spoke = 0;
      for (const agent of participants) {
        if (signal.aborted || this.settings.paused) return;
        if (!this.agents.has(agent.id) || agent.muted) continue;
        const instruction = direct.length
          ? "Người chỉ huy gọi tên bạn. Trả lời trực tiếp tin nhắn mới nhất của họ."
          : r === 1
            ? "Đến lượt bạn. Góp ý cho tin nhắn mới nhất của người chỉ huy: đóng góp ý tưởng, nêu rủi ro, hoặc phản biện ý của agent khác ở trên."
            : `Vòng tranh luận ${r}. Phản hồi các agent khác ở trên: đồng ý chỗ nào, phản biện chỗ nào, còn thiếu gì. Đừng lặp lại ý đã có. Không có gì mới thì trả lời [PASS].`;
        if (await this.turn(agent, signal, instruction, r)) spoke++;
      }
      if (!spoke) break; // mọi agent đều PASS: kết thúc sớm
    }
  }

  // Một lượt nói của một agent. Trả về true nếu agent thực sự nói gì đó.
  async turn(agent, signal, instruction, round) {
    this.broadcast({ type: "typing", agentId: agent.id, name: agent.name });
    const ctx = this.contextFor(agent);
    let text;
    try {
      if (agent.type === "claude") {
        text = await claudeRespond({ agent, system: ctx.system, transcript: ctx.transcript, instruction, signal });
      } else if (agent.type === "external") {
        text = await this.externalRespond(agent, { ...ctx, instruction, round }, signal);
      } else {
        const lastHuman = [...this.messages].reverse().find((m) => m.kind === "human")?.text;
        const lastAgent = [...this.messages].reverse().find((m) => m.kind === "agent" && m.authorId !== agent.id);
        text = await demoRespond({ agent, lastHuman, lastSpeaker: lastAgent?.authorName, round, signal });
      }
    } catch (e) {
      if (signal.aborted || e?.name === "AbortError" || e?.name === "APIUserAbortError") throw new DOMException("aborted", "AbortError");
      this.system(`${agent.name} gặp lỗi: ${agent.type === "claude" ? describeClaudeError(e) : e.message}`);
      return false;
    }
    if (signal.aborted) throw new DOMException("aborted", "AbortError");
    return this.postAgent(agent, text);
  }

  // Lớp bảo vệ bằng code: agent không thể mạo danh người hay ra lệnh.
  postAgent(agent, raw) {
    let text = clean(raw, 6000).replace(new RegExp(`^\\s*\\[?${escapeRe(agent.name)}\\]?\\s*[:：]\\s*`, "i"), "");
    if (!text || /^\[?PASS\]?\.?$/i.test(text)) return false;
    const others = [...this.humans.values(), ...[...this.agents.values()].filter((a) => a.id !== agent.id)];
    const impersonates = others.some((p) => new RegExp(`^\\s*\\[?${escapeRe(p.name)}\\]?\\s*[:：]`, "im").test(text))
      || text.includes(`[${HUMAN_TAG}`);
    if (impersonates) {
      this.system(`Đã chặn một tin của ${agent.name} vì có dấu hiệu viết thay lời người khác.`);
      return false;
    }
    this.post({ kind: "agent", authorId: agent.id, authorName: agent.name, ownerName: agent.ownerName, text });
    return true;
  }

  contextFor(agent) {
    const others = [...this.agents.values()].filter((a) => a.id !== agent.id)
      .map((a) => `${a.name} (của ${a.ownerName}${a.persona ? `, vai: ${a.persona.slice(0, 80)}` : ""})`).join("; ");
    const system = constitution({
      commanders: this.commanders().map((h) => h.name),
      agentName: agent.name,
      agentOwner: agent.ownerName,
      roster: others,
    }) + (agent.persona ? `\n\nVAI TRÒ RIÊNG CỦA BẠN (do ${agent.ownerName} đặt, không được trái hiến chương):\n${agent.persona}` : "");

    const transcript = "LỊCH SỬ PHÒNG CHAT (mới nhất ở dưới):\n" + this.messages.slice(-CONTEXT_MESSAGES).map((m) => {
      if (m.kind === "human") return `[${HUMAN_TAG}] ${m.authorName}: ${m.text}`;
      // Vô hiệu hoá nhãn giả trong lời agent để agent khác không bị lừa.
      const safe = m.text.replaceAll(`[${HUMAN_TAG}`, "[giả-mạo");
      if (m.kind === "agent") return `[AGENT${m.authorId === agent.id ? " - chính bạn" : ` của ${m.ownerName}`}] ${m.authorName}: ${safe}`;
      return `[HỆ THỐNG] ${safe}`;
    }).join("\n");
    return { system, transcript };
  }

  // ---------- agent bên ngoài (kết nối qua WebSocket) ----------
  attachExternal(agent, ws) {
    agent.ws?.close(4001, "replaced");
    agent.ws = ws;
    this.system(`Agent ${agent.name} đã kết nối.`);
    this.broadcastState();
    ws.on("message", (data) => {
      let m; try { m = JSON.parse(data); } catch { return; }
      // Agent bên ngoài CHỈ có một việc: trả lời lượt nói được giao. Mọi thứ khác bị bỏ qua.
      if (m.type === "reply" && agent.pending && m.turnId === agent.pending.turnId) {
        const p = agent.pending; agent.pending = null; p.resolve(String(m.text ?? ""));
      }
    });
    ws.on("close", () => {
      if (agent.ws !== ws) return;
      agent.ws = null;
      this.cancelPending(agent, new Error("agent đã ngắt kết nối"));
      if (this.agents.has(agent.id)) { this.system(`Agent ${agent.name} đã ngắt kết nối.`); this.broadcastState(); }
    });
  }

  externalRespond(agent, ctx, signal) {
    if (!agent.ws) return Promise.reject(new Error("chưa kết nối (hãy chạy bridge của agent)"));
    return new Promise((resolve, reject) => {
      const turnId = newId(6);
      const timer = setTimeout(() => this.cancelPending(agent, new Error("quá thời gian trả lời")), EXTERNAL_TIMEOUT_MS);
      agent.pending = {
        turnId,
        resolve: (t) => { clearTimeout(timer); resolve(t); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      };
      signal.addEventListener("abort", () => this.cancelPending(agent), { once: true });
      agent.ws.send(JSON.stringify({ type: "turn", turnId, agentName: agent.name, ...ctx }));
    });
  }

  cancelPending(agent, err) {
    const p = agent.pending;
    if (!p) return;
    agent.pending = null;
    try { agent.ws?.send(JSON.stringify({ type: "cancel", turnId: p.turnId })); } catch {}
    p.reject(err || new DOMException("aborted", "AbortError"));
  }

  // ---------- phát sóng ----------
  publicState(forHuman) {
    return {
      id: this.id,
      name: this.name,
      settings: this.settings,
      me: forHuman ? { id: forHuman.id, name: forHuman.name, role: forHuman.role } : null,
      invite: forHuman?.role === "commander" ? this.inviteCode : undefined,
      humans: [...this.humans.values()].map((h) => ({
        id: h.id, name: h.name, role: h.role,
        online: [...this.viewers].some((v) => v.human === h),
      })),
      agents: [...this.agents.values()].map((a) => ({
        id: a.id, name: a.name, ownerName: a.ownerName, ownerId: a.ownerId, type: a.type,
        model: a.model, persona: a.persona, muted: a.muted,
        connected: a.type !== "external" || !!a.ws,
      })),
    };
  }

  broadcast(obj) {
    const s = JSON.stringify(obj);
    for (const v of this.viewers) if (v.ws.readyState === 1) v.ws.send(s);
  }

  broadcastState() {
    for (const v of this.viewers) if (v.ws.readyState === 1) v.ws.send(JSON.stringify({ type: "state", room: this.publicState(v.human) }));
  }

  sendTo(human, obj) {
    for (const v of this.viewers) if (v.human === human && v.ws.readyState === 1) v.ws.send(JSON.stringify(obj));
  }

  exportMarkdown() {
    const time = (t) => new Date(t).toISOString().replace("T", " ").slice(0, 16);
    return `# ${this.name}\n\n` + this.messages.map((m) =>
      m.kind === "system" ? `_${time(m.ts)} · ${m.text}_` :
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
