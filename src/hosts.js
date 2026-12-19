// "Máy chạy agent": chương trình examples/agent_host.py chạy trên máy của Đức / Quyền.
// Máy này chạy lệnh đăng nhập chính chủ của từng AI (claude auth login, codex login, agy...) trong một
// terminal riêng cho mỗi tài khoản, rồi chuyển link đăng nhập + màn hình terminal lên web. Người dùng
// đăng nhập bằng email/Gmail của tài khoản AI ngay trên trang của Anthropic / OpenAI / Google.
// App không bao giờ thấy mật khẩu email. Đăng nhập xong, máy tự chạy bridge cho agent đó.
import crypto from "node:crypto";

const newId = (n = 8) => crypto.randomBytes(n).toString("hex");
const PAIR_MINUTES = 15;
const ENGINES = ["claude", "codex", "gemini", "antigravity"];
// Mỗi loại agent chỉ chạy bằng CLI của đúng hãng: Gemini/Antigravity qua agy, GPT qua codex, Claude qua claude.
// Không bao giờ thay bằng claude (sẽ tiêu hạn mức Claude mà mang tên model khác).
export const ALLOWED_ENGINES = { claude: ["claude"], gpt: ["codex"], codex: ["codex"], gemini: ["gemini", "antigravity"], antigravity: ["antigravity", "gemini"] };
export const engineOk = (agent, engine) => (ALLOWED_ENGINES[agent?.family] || ENGINES).includes(engine);
const CLI_OF = { claude: "claude", codex: "codex", gemini: "agy", antigravity: "agy" };
const needCli = (agent) => [...new Set((ALLOWED_ENGINES[agent?.family] || ENGINES).map((e) => CLI_OF[e]))].join(" hoặc ");
// Engine gợi ý theo họ agent. Gemini Pro (Google One) dùng Antigravity CLI vì Google đã chuyển các gói
// cá nhân sang đó.
// Model + mức suy nghĩ (effort) người chỉ huy chọn cho từng agent. agy: --model <id>-<effort>;
// Codex: -m <id> -c model_reasoning_effort=<effort>. Tên model lấy từ "agy models" và danh sách model của Codex.
export const EFFORTS = { medium: "Medium", high: "High" };
export const MODEL_CATALOG = {
  agy: [
    { id: "gemini-4-neon", label: "Gemini 4 Neon" },
    { id: "gemini-4-carbon", label: "Gemini 4 Carbon" },
    { id: "gemini-helium", label: "Gemini Helium" }, // thay Gemini 4 Hydrogen (Google đã bỏ)
  ],
  codex: [
    { id: "gpt-6.2-sol", label: "GPT-6.2 Sol" },
    { id: "gpt-6.3-astra", label: "GPT-6.3 Astra" },
    { id: "gpt-6-luna", label: "GPT-6 Luna" },
  ],
};
const CATALOG_OF = { antigravity: "agy", gemini: "agy", gpt: "codex", codex: "codex" };
const DEFAULT_PICK = { antigravity: ["gemini-4-neon", "medium"], gemini: ["gemini-4-neon", "high"], gpt: ["gpt-6.2-sol", "medium"], codex: ["gpt-6.2-sol", "medium"] };
export const catalogOf = (a) => CATALOG_OF[a.family] || null;
// Mức suy nghĩ tối thiểu theo model (Luna là model nhẹ: chạy ít nhất High cho chắc).
export const MIN_EFFORT = { "gpt-6-luna": "high" };
const EFFORT_ORDER = Object.keys(EFFORTS);
export const atLeast = (model, effort) => (MIN_EFFORT[model] && EFFORT_ORDER.indexOf(effort) < EFFORT_ORDER.indexOf(MIN_EFFORT[model]) ? MIN_EFFORT[model] : effort);
export function pickOf(a) {
  const cat = catalogOf(a);
  if (!cat) return null;
  const [m, e] = DEFAULT_PICK[a.family];
  const model = MODEL_CATALOG[cat].find((x) => x.id === a.pick?.model) || MODEL_CATALOG[cat].find((x) => x.id === m);
  const effort = atLeast(model.id, EFFORTS[a.pick?.effort] ? a.pick.effort : e);
  return { catalog: cat, model: model.id, effort, label: `${model.label} · ${EFFORTS[effort]}` };
}
export const DEFAULT_ENGINE = { claude: "claude", codex: "codex", gpt: "codex", gemini: "antigravity", antigravity: "antigravity", dot: "manual", other: "claude" };
const KEYS = { enter: "\r", up: "\x1b[A", down: "\x1b[B", left: "\x1b[D", right: "\x1b[C", esc: "\x1b", tab: "\t", ctrlc: "\x03", y: "y", n: "n", "1": "1", "2": "2", "3": "3" };

export class Hosts {
  constructor(hub) {
    this.hub = hub;
    this.db = hub.db;
    this.db.hosts ??= {};
    this.conns = new Map(); // hostId -> ws
    this.info = new Map(); // hostId -> { engines, platform }
    this.pairCodes = new Map(); // code -> { owner, exp }
    this.logins = new Map(); // sessionId -> phiên đăng nhập
  }

  // ---------- ghép máy ----------
  createPairCode(user) {
    const code = crypto.randomBytes(4).toString("hex").toUpperCase();
    this.pairCodes.set(code, { owner: user.username, exp: Date.now() + PAIR_MINUTES * 60_000 });
    return { code, minutes: PAIR_MINUTES };
  }

  pair(code, name) {
    const p = this.pairCodes.get(String(code || "").trim().toUpperCase());
    if (!p || p.exp < Date.now()) return null;
    this.pairCodes.delete(String(code).trim().toUpperCase());
    const host = { id: newId(4), name: String(name || "Máy chạy agent").replace(/[\u0000-\u001f]/g, " ").trim().slice(0, 40), owner: p.owner, createdAt: Date.now() };
    this.db.hosts[host.id] = host;
    const token = newId(24);
    this.db.sessions[token] = { kind: "host", id: host.id, exp: Date.now() + 3650 * 864e5 };
    this.hub.store.save();
    this.hub.broadcastGlobal();
    return { token, hostId: host.id, hostName: host.name, owner: this.hub.ownerName(p.owner) };
  }

  removeHost(user, hostId) {
    const host = this.db.hosts[hostId];
    if (!host) return;
    if (host.owner !== user.username) throw new Error("Chỉ chủ máy mới gỡ được máy này.");
    this.conns.get(hostId)?.close(4000, "removed");
    for (const [t, s] of Object.entries(this.db.sessions)) if (s.kind === "host" && s.id === hostId) delete this.db.sessions[t];
    for (const a of Object.values(this.db.agents)) if (a.hostId === hostId) a.hostId = null;
    delete this.db.hosts[hostId];
    this.hub.store.save();
    this.hub.broadcastGlobal();
  }

  // Gửi file project xuống mọi máy chạy agent đang online (bản Cloudflare không có ổ đĩa). Trả số máy đã gửi.
  sendFile(dir, rel, content) {
    let n = 0;
    for (const ws of this.conns.values()) if (ws.readyState === 1) { ws.send(JSON.stringify({ type: "writeFile", dir, rel, content })); n++; }
    return n;
  }

  // Gõ cửa Dot qua máy chạy agent của chủ Dot (máy đó mở ChatGPT nhắn Dot). Bản Cloudflare không tự chạy lệnh được.
  wakeHost(agent) {
    for (const [id, ws] of this.conns) {
      const h = this.db.hosts[id];
      if (h?.owner === agent.owner && ws.readyState === 1 && this.info.get(id)?.dotWake.includes(agent.name)) return ws;
    }
    return null;
  }

  canWake(agent) {
    return !!this.wakeHost(agent);
  }

  wake(agent) {
    const ws = this.wakeHost(agent);
    if (ws) ws.send(JSON.stringify({ type: "dotWake", agent: agent.name }));
    return !!ws;
  }

  // ---------- kết nối của máy ----------
  attach(host, ws) {
    this.conns.get(host.id)?.close(4001, "replaced");
    this.conns.set(host.id, ws);
    const send = (o) => ws.readyState === 1 && ws.send(JSON.stringify(o));
    ws.on("message", (data) => {
      let m; try { m = JSON.parse(data); } catch { return; }
      try { this.onHostMessage(host, m, send); } catch (e) { console.error("host message", e); }
    });
    ws.on("close", () => {
      if (this.conns.get(host.id) !== ws) return;
      this.conns.delete(host.id);
      this.info.delete(host.id);
      for (const s of this.logins.values()) if (s.hostId === host.id && !["ok", "failed", "cancelled"].includes(s.state)) this.update(s, { state: "failed", message: "Máy chạy agent đã ngắt kết nối." });
      this.hub.broadcastGlobal();
    });
    send({ type: "hello", hostName: host.name, owner: this.hub.ownerName(host.owner) });
    this.hub.broadcastGlobal();
  }

  onHostMessage(host, m, send) {
    if (m.type === "hello") {
      this.info.set(host.id, {
        engines: (m.engines || []).filter((e) => ENGINES.includes(e)), platform: String(m.platform || "").slice(0, 20),
        dotWake: (Array.isArray(m.dotWake) ? m.dotWake : []).map((n) => String(n).slice(0, 40)).slice(0, 10), // Dot mà máy này gõ cửa được
      });
      // Khởi động lại bridge cho mọi agent đã đăng nhập trên máy này, chỉ khi đúng CLI và máy có CLI đó.
      const engines = this.info.get(host.id).engines;
      for (const a of Object.values(this.db.agents)) {
        if (a.hostId !== host.id) continue;
        const engine = a.engine || DEFAULT_ENGINE[a.family];
        if (engineOk(a, engine) && engines.includes(engine)) { this.startAgent(a, send); continue; }
        // Sai loại (VD Gemini đặt chạy bằng claude) hoặc máy chưa cài: không chạy, dừng bridge cũ, báo vào chat.
        send({ type: "agent.stop", agentId: a.id });
        this.hub.agentConns.get(a.id)?.close(4002, "wrong engine");
        const why = !engineOk(a, engine)
          ? `đang đặt chạy bằng ${CLI_OF[engine] || engine} là sai loại; máy "${host.name}" ${(ALLOWED_ENGINES[a.family] || []).some((e) => engines.includes(e)) ? "có" : "chưa cài"} CLI ${needCli(a)}. Đăng nhập lại ${a.name} bằng đúng CLI`
          : `máy "${host.name}" chưa cài CLI ${needCli(a)}`;
        for (const room of this.hub.roomsOf(a)) this.hub.system(room, `${a.name}: ${why}.`);
      }
      this.hub.broadcastGlobal();
      return;
    }
    const s = this.logins.get(m.sessionId);
    if (m.type === "login.output" && s?.hostId === host.id) {
      return this.update(s, { screen: String(m.screen || "").slice(-6000), urls: (m.urls || []).filter((u) => /^https:\/\/\S+$/.test(u)).slice(-4) }, false);
    }
    if (m.type === "login.status" && s?.hostId === host.id) {
      const agent = this.db.agents[s.agentId];
      if (m.state === "ok" && agent) {
        agent.hostId = host.id;
        agent.engine = s.engine;
        this.hub.store.save();
        this.startAgent(agent, send);
      }
      return this.update(s, { state: m.state, message: String(m.message || "").slice(0, 600) });
    }
    if (m.type === "agent.status") {
      const agent = this.db.agents[m.agentId];
      if (agent && agent.hostId === host.id && m.ok === false) {
        for (const room of this.hub.roomsOf(agent)) this.hub.system(room, `${agent.name}: máy "${host.name}" không chạy được bridge (${String(m.message || "").slice(0, 200)}).`);
      }
    }
  }

  // Cấp phiên đăng nhập agent cho máy, để máy chạy bridge mà không cần mật khẩu agent.
  startAgent(agent, send) {
    const token = newId(24);
    for (const [t, s] of Object.entries(this.db.sessions)) if (s.kind === "agent" && s.id === agent.id && s.viaHost) delete this.db.sessions[t];
    this.db.sessions[token] = { kind: "agent", id: agent.id, viaHost: true, exp: Date.now() + 30 * 864e5 };
    this.hub.store.save();
    send({ type: "agent.start", agentId: agent.id, username: agent.username, name: agent.name, engine: agent.engine, token });
  }

  stopAgent(user, agentId) {
    const agent = this.db.agents[agentId];
    if (!agent) return;
    if (!this.hub.canManage(user, agent)) throw new Error("Đây là tài khoản agent của người kia.");
    const ws = this.conns.get(agent.hostId);
    ws?.readyState === 1 && ws.send(JSON.stringify({ type: "agent.stop", agentId }));
    for (const [t, s] of Object.entries(this.db.sessions)) if (s.kind === "agent" && s.id === agent.id && s.viaHost) delete this.db.sessions[t];
    this.hub.agentConns.get(agent.id)?.close(4002, "stopped");
    agent.hostId = null;
    this.hub.store.save();
    this.hub.broadcastGlobal();
  }

  // ---------- phiên đăng nhập bằng email ----------
  startLogin(user, { agentId, hostId, engine, email, inviteTo }) {
    const agent = this.db.agents[agentId], host = this.db.hosts[hostId];
    if (!agent) throw new Error("Không tìm thấy agent.");
    if (agent.kind !== "bridge") throw new Error("Agent này chạy trên server, không cần đăng nhập.");
    if (!this.hub.canManage(user, agent)) throw new Error("Đây là tài khoản AI của người kia; người đó đăng nhập trên máy của họ.");
    if (!host) throw new Error("Chọn máy chạy agent.");
    if (host.owner !== user.username) throw new Error("Chỉ đăng nhập được trên máy của chính bạn.");
    const ws = this.conns.get(hostId);
    if (!ws) throw new Error(`Máy "${host.name}" đang tắt hoặc chưa chạy agent_host.py.`);
    const engines = this.info.get(hostId)?.engines || [];
    const fit = (ALLOWED_ENGINES[agent.family] || ENGINES).filter((e) => engines.includes(e));
    if (!engineOk(agent, engine)) throw new Error(`${agent.name} không chạy bằng ${CLI_OF[engine] || engine} (sẽ tiêu hạn mức sai tài khoản); cần CLI ${needCli(agent)}.${fit.length ? "" : ` Máy "${host.name}" chưa cài CLI đó.`}`);
    if (!engines.includes(engine)) throw new Error(`Máy "${host.name}" chưa cài CLI ${CLI_OF[engine] || engine}. Máy này có: ${engines.map((e) => CLI_OF[e] || e).join(", ") || "(không có)"}.`);
    for (const s of this.logins.values()) if (s.agentId === agentId && !["ok", "failed", "cancelled"].includes(s.state)) this.cancelLogin(user, s.id);
    agent.email = String(email || "").trim().slice(0, 120);
    agent.engine = engine;
    const s = { id: newId(6), agentId, agentName: agent.name, hostId, hostName: host.name, engine, email: agent.email, user: user.username, inviteTo: inviteTo || null, state: "starting", screen: "", urls: [], message: "", ts: Date.now() };
    this.logins.set(s.id, s);
    ws.send(JSON.stringify({ type: "login.start", sessionId: s.id, agentId, username: agent.username, name: agent.name, engine, email: agent.email }));
    this.hub.store.save();
    this.update(s, {});
    return s;
  }

  session(user, sessionId) {
    const s = this.logins.get(sessionId);
    if (!s || s.user !== user.username) throw new Error("Phiên đăng nhập đã kết thúc.");
    return s;
  }

  loginInput(user, sessionId, { text, key }) {
    const s = this.session(user, sessionId);
    const data = key ? KEYS[key] : String(text ?? "").slice(0, 4000) + "\r";
    if (data == null) return;
    this.conns.get(s.hostId)?.send(JSON.stringify({ type: "login.input", sessionId, data }));
  }

  // "Đã đăng nhập xong": máy chạy thử một câu hỏi bằng CLI vừa đăng nhập.
  verifyLogin(user, sessionId) {
    const s = this.session(user, sessionId);
    this.conns.get(s.hostId)?.send(JSON.stringify({ type: "login.verify", sessionId }));
    this.update(s, { state: "verifying", message: "Đang chạy thử một câu hỏi..." });
  }

  // Mở link đăng nhập ngay trên máy chạy agent (cần khi trang đăng nhập phải quay về localhost của máy đó).
  openOnHost(user, sessionId, url) {
    const s = this.session(user, sessionId);
    if (!s.urls.includes(url)) throw new Error("Link không thuộc phiên đăng nhập này.");
    this.conns.get(s.hostId)?.send(JSON.stringify({ type: "login.open", sessionId, url }));
  }

  cancelLogin(user, sessionId) {
    const s = this.session(user, sessionId);
    this.conns.get(s.hostId)?.send(JSON.stringify({ type: "login.cancel", sessionId }));
    this.update(s, { state: "cancelled", message: "Đã huỷ." });
  }

  update(s, patch, important = true) {
    Object.assign(s, patch, { ts: Date.now() });
    const { user, ...pub } = s;
    for (const v of this.hub.viewers) if (v.user.username === user && v.ws.readyState === 1) v.ws.send(JSON.stringify({ type: "login", session: pub }));
    if (important && s.state === "ok") {
      // Đăng nhập xong: tự gọi agent vào project đang chờ.
      const agent = this.db.agents[s.agentId], owner = this.db.users[user];
      const room = s.inviteTo && this.db.rooms[s.inviteTo];
      if (agent && owner && room && !room.agentIds.includes(agent.id)) { try { this.hub.inviteToRoom(owner, room.id, agent.id); } catch {} }
      setTimeout(() => this.logins.delete(s.id), 60_000);
    }
  }

  state(user) {
    return Object.values(this.db.hosts).map((h) => ({
      id: h.id, name: h.name, owner: h.owner, ownerName: this.hub.ownerName(h.owner), mine: h.owner === user.username,
      online: this.conns.has(h.id), engines: this.info.get(h.id)?.engines || [], platform: this.info.get(h.id)?.platform || "",
    }));
  }
}
