import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocketServer } from "ws";
import { Store } from "./src/store.js";
import { Hub } from "./src/hub.js";
import { createApp } from "./src/app.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC = path.join(here, "public");
const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || "0.0.0.0";
const DATA_DIR = process.env.DATA_DIR || path.join(here, "data");

const readConfig = (f) => JSON.parse(fs.readFileSync(path.join(here, "config", f), "utf8"));
const store = new Store(DATA_DIR);
const hub = new Hub(store, readConfig("default-users.json").users, readConfig("agents.json").agents);

const TYPES = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml", ".png": "image/png", ".webmanifest": "application/manifest+json",
};

const app = createApp({ hub, log: (...a) => console.log(new Date().toISOString(), ...a) });

// Sau Cloudflare Tunnel, mọi yêu cầu đến từ 127.0.0.1; IP thật nằm trong header của Cloudflare.
// Chỉ tin header này khi kết nối đến từ chính máy này (tức là từ cloudflared).
function clientIp(req) {
  const local = ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(req.socket.remoteAddress);
  return (local && req.headers["cf-connecting-ip"]) || req.socket.remoteAddress;
}

function readText(req, max = 200_000) {
  return new Promise((resolve, reject) => {
    let data = "";
    req.on("data", (c) => { data += c; if (data.length > max) { reject(new Error("too large")); req.destroy(); } });
    req.on("end", () => resolve(data));
  });
}

function send(res, r) {
  const headers = { ...(r.headers || {}) };
  if (r.body !== undefined) headers["content-type"] ||= "application/json; charset=utf-8";
  res.writeHead(r.status, headers);
  res.end(r.text ?? (r.body !== undefined ? JSON.stringify(r.body) : undefined));
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://x");
  try {
    const mcp = url.pathname.match(/^\/mcp\/([^/]+)$/);
    if (url.pathname.startsWith("/api/") || mcp) {
      const r0 = { method: req.method, path: url.pathname, headers: req.headers, ip: clientIp(req),
        secure: req.headers["x-forwarded-proto"] === "https" || !!req.socket.encrypted,
        body: req.method === "POST" ? await readText(req) : "" };
      return send(res, mcp ? await app.mcp(r0, mcp[1]) : await app.api(r0));
    }
    // Tải script cho máy chạy agent (không chứa bí mật).
    const dl = url.pathname.match(/^\/agent\/(agent_host|bridge_agent)\.py$/);
    if (req.method === "GET" && dl) {
      res.writeHead(200, { "content-type": "text/x-python; charset=utf-8", "cache-control": "no-cache" });
      return fs.createReadStream(path.join(here, "examples", `${dl[1]}.py`)).pipe(res);
    }
    if (req.method === "GET") {
      const rel = url.pathname === "/" ? "index.html" : url.pathname.slice(1);
      const file = path.normalize(path.join(PUBLIC, rel));
      if (file.startsWith(PUBLIC + path.sep) && fs.existsSync(file) && fs.statSync(file).isFile()) {
        res.writeHead(200, { "content-type": TYPES[path.extname(file)] || "application/octet-stream", "cache-control": "no-cache" });
        return fs.createReadStream(file).pipe(res);
      }
    }
    send(res, { status: 404, body: { error: "Not found" } });
  } catch (e) {
    send(res, { status: 400, body: { error: e.message } });
  }
});

const wss = new WebSocketServer({ server, path: "/ws", maxPayload: 64 * 1024 });

// Nhịp kiểm tra kết nối: trình duyệt/điện thoại mất mạng hoặc ngủ thì 30–60 giây sau bị coi là offline (chấm xanh tắt).
const HEARTBEAT_MS = Number(process.env.HEARTBEAT_MS) || 30_000;
const beat = setInterval(() => {
  for (const ws of wss.clients) {
    if (ws.isAlive === false) { ws.terminate(); continue; }
    ws.isAlive = false;
    try { ws.ping(); } catch {}
  }
}, HEARTBEAT_MS);
beat.unref();
wss.on("connection", (ws, req) => {
  ws.isAlive = true;
  ws.on("pong", () => { ws.isAlive = true; });
  app.socket(ws, { query: new URL(req.url, "http://x").searchParams, cookie: req.headers.cookie });
});

server.listen(PORT, HOST, () => {
  console.log(`Agent Roundtable đang chạy: http://localhost:${PORT}  (dữ liệu: ${DATA_DIR})`);
});

for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, () => { store.flush(); process.exit(0); });

export { server, hub, store, app };
