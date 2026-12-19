// Bọc WebSocket của Cloudflare thành giao diện giống thư viện `ws` mà Hub/Hosts/app dùng:
// send(), readyState, close(code, reason), on("message"|"close", fn).
export class CfSocket {
  constructor(ws) {
    this.ws = ws;
    this.handlers = { message: [], close: [] };
    this.closed = false;
    ws.addEventListener("message", (e) => { for (const f of this.handlers.message) f(e.data); });
    const done = () => this.fireClose();
    ws.addEventListener("close", done);
    ws.addEventListener("error", done);
  }
  fireClose() {
    if (this.closed) return;
    this.closed = true;
    for (const f of this.handlers.close) { try { f(); } catch (e) { console.error("close handler", e); } }
  }
  get readyState() { return this.closed ? 3 : this.ws.readyState; }
  send(s) { if (this.closed) return; try { this.ws.send(s); } catch { this.fireClose(); } }
  close(code = 1000, reason = "") { try { this.ws.close(code, reason); } catch {} this.fireClose(); }
  on(ev, fn) { (this.handlers[ev] ||= []).push(fn); return this; }
}
