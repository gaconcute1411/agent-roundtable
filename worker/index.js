// Worker vào cửa: API, WebSocket, MCP và script cho máy chạy agent đi vào Durable Object "main";
// còn lại là file tĩnh trong public/ (Static Assets, không tính vào hạn mức yêu cầu).
export { Roundtable } from "./roundtable.js";

const DYNAMIC = /^\/(api\/|ws$|mcp\/|agent\/)/;

export default {
  async fetch(request, env) {
    const { pathname } = new URL(request.url);
    if (DYNAMIC.test(pathname)) {
      const req = new Request(request);
      if (env.CF_VERSION?.timestamp) req.headers.set("x-rt-code", env.CF_VERSION.timestamp);
      return env.ROUNDTABLE.get(env.ROUNDTABLE.idFromName("main")).fetch(req);
    }
    return env.ASSETS.fetch(request);
  },
};
