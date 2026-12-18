import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocketServer } from "ws";
import { Room } from "./src/room.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC = path.join(here, "public");
const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || "0.0.0.0";

const rooms = new Map();

const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml" };

function json(res, code, obj) {
  res.writeHead(code, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(obj));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = "";
    req.on("data", (c) => { data += c; if (data.length > 20_000) { reject(new Error("too large")); req.destroy(); } });
    req.on("end", () => { try { resolve(data ? JSON.parse(data) : {}); } catch (e) { reject(e); } });
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://x");
  try {
    // Tạo phòng: người tạo là người chỉ huy thứ nhất.
    if (req.method === "POST" && url.pathname === "/api/rooms") {
      const body = await readBody(req);
      const room = new Room(body.roomName);
      rooms.set(room.id, room);
      const human = room.addHuman(body.name);
      return json(res, 200, { roomId: room.id, token: human.token, inviteCode: room.inviteCode });
    }
    // Vào phòng bằng mã mời: người thứ hai là người chỉ huy, những người sau là người xem.
    let m = url.pathname.match(/^\/api\/rooms\/([a-f0-9]+)\/join$/);
    if (req.method === "POST" && m) {
      const room = rooms.get(m[1]);
      const body = await readBody(req);
      if (!room) return json(res, 404, { error: "Không tìm thấy phòng." });
      if (body.inviteCode !== room.inviteCode) return json(res, 403, { error: "Mã mời không đúng." });
      const human = room.addHuman(body.name);
      room.broadcastState();
      return json(res, 200, { roomId: room.id, token: human.token, role: human.role });
    }
    m = url.pathname.match(/^\/api\/rooms\/([a-f0-9]+)\/export$/);
    if (req.method === "GET" && m) {
      const room = rooms.get(m[1]);
      if (!room || !room.humans.has(url.searchParams.get("token"))) return json(res, 403, { error: "Không có quyền." });
      res.writeHead(200, { "content-type": "text/markdown; charset=utf-8", "content-disposition": `attachment; filename="${room.id}.md"` });
      return res.end(room.exportMarkdown());
    }
    // File tĩnh
    if (req.method === "GET") {
      const rel = url.pathname === "/" ? "index.html" : url.pathname.slice(1);
      const file = path.normalize(path.join(PUBLIC, rel));
      if (file.startsWith(PUBLIC + path.sep) && fs.existsSync(file) && fs.statSync(file).isFile()) {
        res.writeHead(200, { "content-type": TYPES[path.extname(file)] || "application/octet-stream" });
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
  const room = rooms.get(url.searchParams.get("room"));
  if (!room) return ws.close(4004, "room not found");

  // Kết nối của một agent bên ngoài (bridge).
  const agentToken = url.searchParams.get("agentToken");
  if (agentToken) {
    const agent = [...room.agents.values()].find((a) => a.type === "external" && a.token === agentToken);
    if (!agent) return ws.close(4003, "bad agent token");
    return room.attachExternal(agent, ws);
  }

  // Kết nối của một người.
  const human = room.humans.get(url.searchParams.get("token"));
  if (!human) return ws.close(4003, "bad token");
  const viewer = { ws, human };
  room.viewers.add(viewer);
  ws.send(JSON.stringify({ type: "history", messages: room.messages }));
  room.broadcastState();

  ws.on("message", (data) => {
    let m; try { m = JSON.parse(data); } catch { return; }
    try {
      if (m.type === "say") room.onHumanSay(human, m.text);
      else if (m.type === "addAgent") {
        const agent = room.addAgent(human, m.agent || {});
        if (agent.token) ws.send(JSON.stringify({ type: "agentToken", agentId: agent.id, name: agent.name, token: agent.token }));
      } else if (m.type === "removeAgent") {
        if (human.role !== "commander") throw new Error("Chỉ người chỉ huy mới được xoá agent.");
        const agent = room.agents.get(m.agentId);
        if (agent) room.removeAgent(agent, human);
      }
    } catch (e) {
      ws.send(JSON.stringify({ type: "error", text: e.message }));
    }
  });
  ws.on("close", () => { room.viewers.delete(viewer); room.broadcastState(); });
});

server.listen(PORT, HOST, () => {
  console.log(`Agent Roundtable đang chạy: http://localhost:${PORT}`);
});

export { server, rooms };
