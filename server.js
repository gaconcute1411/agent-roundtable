import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocketServer } from "ws";
import { Store } from "./src/store.js";
import { Hub } from "./src/hub.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC = path.join(here, "public");
const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || "0.0.0.0";
const DATA_DIR = process.env.DATA_DIR || path.join(here, "data");
const COOKIE = "rt_session";

const readConfig = (f) => JSON.parse(fs.readFileSync(path.join(here, "config", f), "utf8"));
const store = new Store(DATA_DIR);
const hub = new Hub(store, readConfig("default-users.json").users, readConfig("agents.json").agents);

const TYPES = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml", ".png": "image/png", ".webmanifest": "application/manifest+json",
};

// Chống dò mật khẩu: tối đa 10 lần sai trong 10 phút cho mỗi địa chỉ IP.
const failures = new Map();
function tooMany(ip) {
  const f = failures.get(ip);
  return f && f.until > Date.now() && f.count >= 10;
}
function fail(ip) {
  const f = failures.get(ip);
  if (!f || f.until < Date.now()) failures.set(ip, { count: 1, until: Date.now() + 10 * 60_000 });
  else f.count++;
}

// Sau Cloudflare Tunnel, mọi yêu cầu đến từ 127.0.0.1; IP thật nằm trong header của Cloudflare.
// Chỉ tin header này khi kết nối đến từ chính máy này (tức là từ cloudflared).
function clientIp(req) {
  const local = ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(req.socket.remoteAddress);
  return (local && req.headers["cf-connecting-ip"]) || req.socket.remoteAddress;
}

const json = (res, code, obj, headers = {}) => {
  res.writeHead(code, { "content-type": "application/json; charset=utf-8", ...headers });
  res.end(JSON.stringify(obj));
};

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = "";
    req.on("data", (c) => { data += c; if (data.length > 20_000) { reject(new Error("too large")); req.destroy(); } });
    req.on("end", () => { try { resolve(data ? JSON.parse(data) : {}); } catch (e) { reject(e); } });
  });
}

function cookieToken(req) {
  const m = (req.headers.cookie || "").match(new RegExp(`(?:^|;\\s*)${COOKIE}=([a-f0-9]+)`));
  return m?.[1];
}

function sessionCookie(req, token, maxAge) {
  const secure = req.headers["x-forwarded-proto"] === "https" || req.socket.encrypted ? "; Secure" : "";
  return `${COOKIE}=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAge}${secure}`;
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://x");
  const ip = clientIp(req);
  try {
    if (req.method === "POST" && (url.pathname === "/api/login" || url.pathname === "/api/agent/login")) {
      if (tooMany(ip)) return json(res, 429, { error: "Sai quá nhiều lần, thử lại sau 10 phút." });
      const body = await readBody(req);
      const kind = url.pathname === "/api/login" ? "user" : "agent";
      const r = hub.login(body.username, body.password, kind);
      if (!r) { fail(ip); return json(res, 401, { error: "Sai tên đăng nhập hoặc mật khẩu." }); }
      if (kind === "agent") return json(res, 200, { token: r.token, agentName: r.rec.name });
      return json(res, 200, { ok: true }, { "set-cookie": sessionCookie(req, r.token, 30 * 86400) });
    }
    // Máy chạy agent ghép với tài khoản bằng mã một lần (tạo trong app).
    if (req.method === "POST" && url.pathname === "/api/host/pair") {
      if (tooMany(ip)) return json(res, 429, { error: "Sai quá nhiều lần, thử lại sau 10 phút." });
      const body = await readBody(req);
      const r = hub.hosts.pair(body.code, body.name);
      if (!r) { fail(ip); return json(res, 401, { error: "Mã ghép sai hoặc đã hết hạn. Tạo mã mới trong app." }); }
      return json(res, 200, r);
    }
    // Tải script cho máy chạy agent (không chứa bí mật).
    const dl = url.pathname.match(/^\/agent\/(agent_host|bridge_agent)\.py$/);
    if (req.method === "GET" && dl) {
      res.writeHead(200, { "content-type": "text/x-python; charset=utf-8", "cache-control": "no-cache" });
      return fs.createReadStream(path.join(here, "examples", `${dl[1]}.py`)).pipe(res);
    }
    if (req.method === "POST" && url.pathname === "/api/logout") {
      const t = cookieToken(req);
      if (t) hub.logout(t);
      return json(res, 200, { ok: true }, { "set-cookie": sessionCookie(req, "0", 0) });
    }
    if (req.method === "GET" && url.pathname === "/api/me") {
      const s = hub.session(cookieToken(req));
      if (!s || s.kind !== "user") return json(res, 401, { error: "Chưa đăng nhập." });
      return json(res, 200, { username: s.rec.username, displayName: s.rec.displayName });
    }
    const m = url.pathname.match(/^\/api\/rooms\/([a-f0-9]+)\/export$/);
    if (req.method === "GET" && m) {
      const s = hub.session(cookieToken(req));
      if (!s || s.kind !== "user") return json(res, 401, { error: "Chưa đăng nhập." });
      const room = hub.room(m[1]);
      res.writeHead(200, { "content-type": "text/markdown; charset=utf-8", "content-disposition": `attachment; filename="${room.id}.md"` });
      return res.end(hub.exportMarkdown(room));
    }
    if (req.method === "GET") {
      const rel = url.pathname === "/" ? "index.html" : url.pathname.slice(1);
      const file = path.normalize(path.join(PUBLIC, rel));
      if (file.startsWith(PUBLIC + path.sep) && fs.existsSync(file) && fs.statSync(file).isFile()) {
        res.writeHead(200, { "content-type": TYPES[path.extname(file)] || "application/octet-stream", "cache-control": "no-cache" });
        return fs.createReadStream(file).pipe(res);
      }
    }
    json(res, 404, { error: "Not found" });
  } catch (e) {
    json(res, 400, { error: e.message });
  }
});

const wss = new WebSocketServer({ server, path: "/ws", maxPayload: 64 * 1024 });

wss.on("connection", (ws, req) => {
  const url = new URL(req.url, "http://x");

  // Máy chạy agent (agent_host.py).
  const hostToken = url.searchParams.get("hostToken");
  if (hostToken) {
    const s = hub.session(hostToken);
    if (!s || s.kind !== "host") return ws.close(4003, "bad host token");
    return hub.hosts.attach(s.rec, ws);
  }

  // Agent đăng nhập bằng tài khoản agent (qua bridge).
  const agentToken = url.searchParams.get("agentToken");
  if (agentToken) {
    const s = hub.session(agentToken);
    if (!s || s.kind !== "agent") return ws.close(4003, "bad agent token");
    return hub.attachAgent(s.rec, ws);
  }

  // Người dùng đăng nhập bằng cookie.
  const s = hub.session(cookieToken(req));
  if (!s || s.kind !== "user") return ws.close(4003, "not logged in");
  const user = s.rec;
  const viewer = { ws, user, roomId: null };
  hub.viewers.add(viewer);
  hub.broadcastGlobal();

  ws.on("message", (data) => {
    let m; try { m = JSON.parse(data); } catch { return; }
    try {
      switch (m.type) {
        case "open": {
          const room = hub.room(m.roomId);
          viewer.roomId = room.id;
          ws.send(JSON.stringify({ type: "history", roomId: room.id, messages: hub.history(room) }));
          break;
        }
        case "say": hub.onHumanSay(user, m.roomId, m.text); break;
        case "createRoom": {
          const room = hub.createRoom(user, m.name, Array.isArray(m.agentIds) ? m.agentIds.slice(0, 12) : []);
          ws.send(JSON.stringify({ type: "roomCreated", roomId: room.id }));
          break;
        }
        case "createAgent": {
          const agent = hub.createAgent(user, m.agent || {});
          ws.send(JSON.stringify({ type: "agentCreated", agentId: agent.id, name: agent.name, kind: agent.kind, username: agent.username }));
          if (m.inviteTo) hub.inviteToRoom(user, m.inviteTo, agent.id);
          break;
        }
        case "deleteAgent": hub.deleteAgent(user, m.agentId); break;
        case "setAgentPassword":
          hub.setAgentPassword(user, m.agentId, m.password);
          ws.send(JSON.stringify({ type: "notice", text: "Đã đặt mật khẩu cho agent. Bridge cần đăng nhập lại bằng mật khẩu mới." }));
          break;
        case "setAgentLimit": hub.setAgentLimit(m.agentId, m.tokens, m.hours); break;
        case "pairCode": ws.send(JSON.stringify({ type: "pairCode", ...hub.hosts.createPairCode(user) })); break;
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
          ws.send(JSON.stringify({ type: "notice", text: "Đã đổi mật khẩu." }));
          hub.broadcastGlobal();
          break;
      }
    } catch (e) {
      ws.send(JSON.stringify({ type: "error", text: e.message }));
    }
  });
  ws.on("close", () => { hub.viewers.delete(viewer); hub.broadcastGlobal(); });
});

server.listen(PORT, HOST, () => {
  console.log(`Agent Roundtable đang chạy: http://localhost:${PORT}  (dữ liệu: ${DATA_DIR})`);
});

for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, () => { store.flush(); process.exit(0); });

export { server, hub, store };
