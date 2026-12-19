// Lõi API + WebSocket dùng chung cho server Node (server.js) và Cloudflare Durable Object (worker/).
// Không đụng tới http/fs/ws: nơi gọi tự đọc body, phục vụ file tĩnh và bọc WebSocket.
import { handleMcp } from "./mcp.js";

export const COOKIE = "rt_session";
const PING_STALE_MS = 75_000;

// sock: { send(str), readyState, close(code, reason), on("message"|"close", fn) } — giống thư viện `ws`.
export function createApp({ hub, log = () => {} }) {
  // Chống dò mật khẩu: tối đa 10 lần sai trong 10 phút cho mỗi địa chỉ IP.
  const failures = new Map();
  const tooMany = (ip) => { const f = failures.get(ip); return f && f.until > Date.now() && f.count >= 10; };
  const fail = (ip) => {
    const f = failures.get(ip);
    if (!f || f.until < Date.now()) failures.set(ip, { count: 1, until: Date.now() + 10 * 60_000 });
    else f.count++;
  };
  const parse = (text, max = 20_000) => {
    if (!text) return {};
    if (text.length > max) throw new Error("too large");
    return JSON.parse(text);
  };
  const cookieToken = (cookie) => (cookie || "").match(new RegExp(`(?:^|;\\s*)${COOKIE}=([a-f0-9]+)`))?.[1];
  const sessionCookie = (secure, token, maxAge) => `${COOKIE}=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAge}${secure ? "; Secure" : ""}`;
  const json = (status, body, headers) => ({ status, body, headers });
  const TOO_MANY = { error: "Sai quá nhiều lần, thử lại sau 10 phút." };

  // req: { method, path, headers (chữ thường), body (chuỗi), ip, secure }
  async function api(req) {
    const { method, path, ip } = req;
    try {
      if (method === "POST" && (path === "/api/login" || path === "/api/agent/login")) {
        if (tooMany(ip)) return json(429, TOO_MANY);
        const body = parse(req.body);
        const kind = path === "/api/login" ? "user" : "agent";
        const r = hub.login(body.username, body.password, kind);
        if (!r) {
          fail(ip);
          const known = kind === "user" && hub.findUser(body.username);
          return json(401, { error: known ? "Sai mật khẩu. Mật khẩu phân biệt chữ hoa, chữ thường." : "Không có tài khoản này. Gõ tên đăng nhập (VD nhduc1411) hoặc tên (VD Đức)." });
        }
        if (kind === "agent") return json(200, { token: r.token, agentName: r.rec.name });
        return json(200, { ok: true }, { "set-cookie": sessionCookie(req.secure, r.token, 30 * 86400) });
      }
      if (method === "POST" && path === "/api/host/pair") {
        if (tooMany(ip)) return json(429, TOO_MANY);
        const body = parse(req.body);
        const r = hub.hosts.pair(body.code, body.name);
        if (!r) { fail(ip); return json(401, { error: "Mã ghép sai hoặc đã hết hạn. Tạo mã mới trong app." }); }
        return json(200, r);
      }
      if (method === "POST" && path === "/api/logout") {
        const t = cookieToken(req.headers.cookie);
        if (t) hub.logout(t);
        return json(200, { ok: true }, { "set-cookie": sessionCookie(req.secure, "0", 0) });
      }
      if (method === "GET" && path === "/api/me") {
        const s = hub.session(cookieToken(req.headers.cookie));
        if (!s || s.kind !== "user") return json(401, { error: "Chưa đăng nhập." });
        return json(200, { username: s.rec.username, displayName: s.rec.displayName });
      }
      const m = path.match(/^\/api\/rooms\/([a-f0-9]+)\/export$/);
      if (method === "GET" && m) {
        const s = hub.session(cookieToken(req.headers.cookie));
        if (!s || s.kind !== "user") return json(401, { error: "Chưa đăng nhập." });
        const room = hub.room(m[1]);
        return { status: 200, text: hub.exportMarkdown(room), headers: { "content-type": "text/markdown; charset=utf-8", "content-disposition": `attachment; filename="${room.id}.md"` } };
      }
      return json(404, { error: "Not found" });
    } catch (e) {
      return json(400, { error: e.message });
    }
  }

  // MCP cho Dot (ChatGPT gọi vào). Mã bí mật nằm trong link; sai mã tính như đăng nhập sai.
  async function mcp(req, token) {
    if (tooMany(req.ip)) return json(429, TOO_MANY);
    const agent = hub.agentByMcpToken(token);
    if (!agent) { fail(req.ip); return json(404, { error: "Link MCP sai hoặc đã đổi." }); }
    if (req.method !== "POST") { log("MCP", agent.name, req.method, 405); return { status: 405, headers: { allow: "POST" } }; }
    let msg;
    try { msg = parse(req.body, 200_000); } catch (e) { return json(400, { error: e.message }); }
    const [code, body] = await handleMcp(hub, agent, msg);
    log("MCP", agent.name, msg?.method, msg?.params?.name || "", code, body?.result?.isError ? "loi" : "");
    return body ? json(code, body) : { status: code };
  }

  // Một kết nối WebSocket mới. query: URLSearchParams; cookie: header Cookie.
  function socket(ws, { query, cookie }) {
    // Máy chạy agent (agent_host.py).
    const hostToken = query.get("hostToken");
    if (hostToken) {
      const s = hub.session(hostToken);
      if (!s || s.kind !== "host") return ws.close(4003, "bad host token");
      return hub.hosts.attach(s.rec, ws);
    }
    // Agent đăng nhập bằng tài khoản agent (qua bridge).
    const agentToken = query.get("agentToken");
    if (agentToken) {
      const s = hub.session(agentToken);
      if (!s || s.kind !== "agent") return ws.close(4003, "bad agent token");
      return hub.attachAgent(s.rec, ws);
    }
    // Người dùng đăng nhập bằng cookie.
    const s = hub.session(cookieToken(cookie));
    if (!s || s.kind !== "user") return ws.close(4003, "not logged in");
    const user = s.rec;
    const viewer = { ws, user, roomId: null, lastSeen: Date.now() };
    hub.viewers.add(viewer);
    hub.broadcastGlobal();
    const send = (o) => ws.send(JSON.stringify(o));

    ws.on("message", (data) => {
      viewer.lastSeen = Date.now();
      let m; try { m = JSON.parse(String(data)); } catch { return; }
      try {
        switch (m.type) {
          case "ping": send({ type: "pong" }); break;
          case "open": {
            const room = hub.room(m.roomId);
            viewer.roomId = room.id;
            send({ type: "history", roomId: room.id, ...hub.historyPayload(room) });
            break;
          }
          case "say": hub.onHumanSay(user, m.roomId, m.text); break;
          case "createRoom": {
            const room = hub.createRoom(user, m.name, Array.isArray(m.agentIds) ? m.agentIds.slice(0, 12) : []);
            send({ type: "roomCreated", roomId: room.id });
            break;
          }
          case "createAgent": {
            const agent = hub.createAgent(user, m.agent || {});
            send({ type: "agentCreated", agentId: agent.id, name: agent.name, kind: agent.kind, username: agent.username });
            if (m.inviteTo) hub.inviteToRoom(user, m.inviteTo, agent.id);
            break;
          }
          case "deleteAgent": hub.deleteAgent(user, m.agentId); break;
          case "setAgentPassword":
            hub.setAgentPassword(user, m.agentId, m.password);
            send({ type: "notice", text: "Đã đặt mật khẩu cho agent. Bridge cần đăng nhập lại bằng mật khẩu mới." });
            break;
          case "setShare": hub.setShare(user, m.roomId, m.on); break;
          case "setLendGpt": hub.setLendGpt(user, m.on); break;
          case "setWorkers": hub.setWorkers(user, m.roomId, m.agentIds); break;
          case "answerRequest": hub.answerRequest(user, m.roomId, m.requestId, !!m.accept); break;
          case "mcpLink": send({ type: "mcpLink", agentId: m.agentId, token: hub.mcpLink(user, m.agentId, !!m.reset) }); break;
          case "setAgentModel": hub.setAgentModel(user, m.agentId, m.model, m.effort); break;
          case "debate": hub.startDebate(user, m.roomId, { agentIds: m.agentIds, rounds: m.rounds }); break;
          case "renameRoom": hub.renameRoom(user, m.roomId, m.name); break;
          case "setWorkerOn": hub.setWorkerOn(user, m.roomId, m.agentId, !!m.on); break;
          case "setAgentEffort": hub.setAgentEffort(user, m.agentId, m.effort); break;
          case "setAgentLimit": hub.setAgentLimit(m.agentId, m.tokens, m.hours); break;
          case "pairCode": send({ type: "pairCode", ...hub.hosts.createPairCode(user) }); break;
          case "removeHost": hub.hosts.removeHost(user, m.hostId); break;
          case "loginStart": hub.hosts.startLogin(user, m); break;
          case "loginInput": hub.hosts.loginInput(user, m.sessionId, m); break;
          case "loginVerify": hub.hosts.verifyLogin(user, m.sessionId); break;
          case "loginCancel": hub.hosts.cancelLogin(user, m.sessionId); break;
          case "loginOpen": hub.hosts.openOnHost(user, m.sessionId, m.url); break;
          case "agentStop": hub.hosts.stopAgent(user, m.agentId); break;
          case "invite": hub.inviteToRoom(user, m.roomId, m.agentId); break;
          case "remove": hub.removeFromRoom(user, m.roomId, m.agentId); break;
          case "changePassword":
            hub.changePassword(user, m.oldPassword, m.newPassword);
            send({ type: "notice", text: "Đã đổi mật khẩu." });
            hub.broadcastGlobal();
            break;
        }
      } catch (e) {
        send({ type: "error", text: e.message });
      }
    });
    ws.on("close", () => { hub.viewers.delete(viewer); hub.broadcastGlobal(); });
  }

  // Đóng kết nối trình duyệt im lặng quá lâu (điện thoại ngủ, mất mạng) để chấm xanh tắt đúng lúc.
  function sweep(now = Date.now(), staleMs = PING_STALE_MS) {
    let n = 0;
    for (const v of [...hub.viewers]) if (now - v.lastSeen > staleMs) { try { v.ws.close(4000, "stale"); } catch {} hub.viewers.delete(v); n++; }
    if (n) hub.broadcastGlobal();
    return n;
  }

  return { api, mcp, socket, sweep, cookieToken };
}
