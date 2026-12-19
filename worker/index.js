// Worker vào cửa: API, WebSocket, MCP và script cho máy chạy agent đi vào Durable Object "main";
// còn lại là file tĩnh trong public/ (Static Assets, không tính vào hạn mức yêu cầu).
export { Roundtable } from "./roundtable.js";

const DYNAMIC = /^\/(api\/|ws$|mcp\/|agent\/)/;

export default {
  async fetch(request, env) {
    const { pathname } = new URL(request.url);
    if (DYNAMIC.test(pathname)) return env.ROUNDTABLE.get(env.ROUNDTABLE.idFromName("main")).fetch(request);
    return env.ASSETS.fetch(request);
  },
};
