// Durable Object "main": giữ toàn bộ app (Hub) và mọi kết nối WebSocket trên Cloudflare.
import { DurableObject } from "cloudflare:workers";
import { timingSafeEqual } from "node:crypto";
import { Hub } from "../src/hub.js";
import { createApp } from "../src/app.js";
import { setFileSink } from "../src/files.js";
import { SqlStore } from "./sql-store.js";
import { CfSocket } from "./cf-socket.js";
import defaultUsers from "../config/default-users.json";
import agentConfig from "../config/agents.json";
import agentHostPy from "../examples/agent_host.py";
import bridgeAgentPy from "../examples/bridge_agent.py";

const SCRIPTS = { agent_host: agentHostPy, bridge_agent: bridgeAgentPy };

const toResponse = (r) => {
  const headers = new Headers(r.headers || {});
  let body = r.text ?? null;
  if (r.body !== undefined) { body = JSON.stringify(r.body); if (!headers.has("content-type")) headers.set("content-type", "application/json; charset=utf-8"); }
  return new Response(body, { status: r.status, headers });
};

const sameSecret = (a, b) => {
  const x = Buffer.from(String(a || "")), y = Buffer.from(String(b || ""));
  return x.length > 0 && x.length === y.length && timingSafeEqual(x, y);
};

export class Roundtable extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.store = new SqlStore(ctx.storage.sql);
    this.hub = new Hub(this.store, defaultUsers.users, agentConfig.agents);
    this.app = createApp({ hub: this.hub, log: (...a) => console.log(...a) });
    // Không có ổ đĩa: file project (nhiem-vu/, kiem-tra/) do máy chạy agent đang online ghi hộ.
    setFileSink((room, dir, rel, content) => this.hub.hosts.sendFile(dir, rel, content));
    // Trình duyệt gửi ping 25 giây/lần; im lặng quá 75 giây (điện thoại ngủ, mất mạng) thì coi là offline.
    this.sweeper = setInterval(() => this.app.sweep(), 30_000);
  }

  async fetch(request) {
    // Worker đã chạy mã mới hơn DO này: phục vụ xong yêu cầu rồi tự khởi động lại để nạp mã mới
    // (dữ liệu nằm trong SQLite nên giữ nguyên; trình duyệt và máy chạy agent tự nối lại).
    const newer = request.headers.get("x-rt-code"), mine = this.env.CF_VERSION?.timestamp;
    if (newer && mine && Date.parse(newer) > Date.parse(mine) && !this.restarting) {
      this.restarting = true;
      this.store.flush?.();
      setTimeout(() => this.ctx.abort("nạp mã mới"), 1000);
    }
    const url = new URL(request.url);
    const path = url.pathname;
    const headers = Object.fromEntries([...request.headers].map(([k, v]) => [k.toLowerCase(), v]));
    const req = { method: request.method, path, headers, ip: headers["cf-connecting-ip"] || "?", secure: url.protocol === "https:", body: "" };

    if (path === "/ws") {
      if (headers.upgrade?.toLowerCase() !== "websocket") return new Response("Cần WebSocket", { status: 426 });
      const [client, server] = Object.values(new WebSocketPair());
      server.accept();
      this.app.socket(new CfSocket(server), { query: url.searchParams, cookie: headers.cookie });
      return new Response(null, { status: 101, webSocket: client });
    }

    const dl = path.match(/^\/agent\/(agent_host|bridge_agent)\.py$/);
    if (request.method === "GET" && dl) return new Response(SCRIPTS[dl[1]], { headers: { "content-type": "text/x-python; charset=utf-8", "cache-control": "no-cache" } });

    if (request.method === "POST") req.body = await request.text();

    // Nhập state.json cũ một lần. Chỉ mở khi đã đặt secret IMPORT_SECRET; xong thì xoá secret.
    if (path === "/api/admin/import") {
      if (!this.env.IMPORT_SECRET) return toResponse({ status: 404, body: { error: "Not found" } });
      if (request.method !== "POST" || !sameSecret(headers["x-import-secret"], this.env.IMPORT_SECRET)) return toResponse({ status: 403, body: { error: "Sai mã nhập dữ liệu." } });
      let data;
      try { data = JSON.parse(req.body); } catch { return toResponse({ status: 400, body: { error: "state.json không hợp lệ." } }); }
      if (!data?.users || !data?.agents || !data?.rooms) return toResponse({ status: 400, body: { error: "Thiếu users/agents/rooms." } });
      this.store.replaceAll(data);
      // Dựng lại toàn bộ object từ dữ liệu mới (đóng mọi kết nối; trình duyệt và bridge tự nối lại).
      setTimeout(() => this.ctx.abort("đã nhập dữ liệu mới"), 200);
      return toResponse({ status: 200, body: { ok: true, users: Object.keys(data.users).length, agents: Object.keys(data.agents).length, rooms: Object.keys(data.rooms).length } });
    }

    const mcp = path.match(/^\/mcp\/([^/]+)$/);
    if (mcp) return toResponse(await this.app.mcp(req, mcp[1]));
    return toResponse(await this.app.api(req));
  }
}
