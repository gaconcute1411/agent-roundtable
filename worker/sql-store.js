// Kho dữ liệu cho Durable Object: cùng giao diện với Store (data, save(), flush(), archive()) nhưng ghi vào SQLite
// của object. Mỗi phần (users, agents, sessions, hosts, meta, từng room:<id>) lưu thành các khúc ≤ 500.000 ký tự
// (≤ 1,5 MB kể cả tiếng Việt; Cloudflare cho tối đa 2 MB một dòng). Chỉ ghi phần đã đổi để không tốn hạn mức ghi.
const PARTS = ["users", "agents", "sessions", "hosts"];
const CHUNK = 500_000;
const pad = (i) => String(i).padStart(4, "0");

export class SqlStore {
  constructor(sql, { delayMs = 2000 } = {}) {
    this.sql = sql;
    this.delayMs = delayMs;
    this.timer = null;
    this.written = new Map(); // phần -> chuỗi JSON đã ghi
    sql.exec("CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT NOT NULL)");
    sql.exec("CREATE TABLE IF NOT EXISTS archive (room TEXT NOT NULL, ts INTEGER NOT NULL, line TEXT NOT NULL)");
    this.data = this.load();
  }

  load() {
    const pieces = new Map();
    for (const { k, v } of this.sql.exec("SELECT k, v FROM kv ORDER BY k").toArray()) {
      const part = k.slice(0, k.lastIndexOf("#"));
      pieces.set(part, (pieces.get(part) || "") + v);
    }
    const data = { users: {}, agents: {}, rooms: {}, sessions: {}, hosts: {} };
    for (const [part, json] of pieces) {
      this.written.set(part, json);
      const val = JSON.parse(json);
      if (part === "meta") Object.assign(data, val);
      else if (part.startsWith("room:")) data.rooms[part.slice(5)] = val;
      else data[part] = val;
    }
    for (const k of [...PARTS, "rooms"]) data[k] ??= {};
    return data;
  }

  parts() {
    const out = new Map();
    const meta = {};
    for (const [k, v] of Object.entries(this.data)) if (!PARTS.includes(k) && k !== "rooms") meta[k] = v;
    out.set("meta", JSON.stringify(meta));
    for (const k of PARTS) out.set(k, JSON.stringify(this.data[k] || {}));
    for (const [id, room] of Object.entries(this.data.rooms || {})) out.set(`room:${id}`, JSON.stringify(room));
    return out;
  }

  drop(part) {
    this.sql.exec("DELETE FROM kv WHERE k >= ? AND k < ?", `${part}#`, `${part}#~`);
  }

  save() {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.flush(), this.delayMs);
  }

  flush() {
    clearTimeout(this.timer);
    this.timer = null;
    const now = this.parts();
    for (const [part, json] of now) {
      if (this.written.get(part) === json) continue;
      this.drop(part);
      for (let i = 0, n = 0; i < json.length || n === 0; i += CHUNK, n++) {
        this.sql.exec("INSERT INTO kv (k, v) VALUES (?, ?)", `${part}#${pad(n)}`, json.slice(i, i + CHUNK));
      }
      this.written.set(part, json);
    }
    for (const part of [...this.written.keys()]) if (!now.has(part)) { this.drop(part); this.written.delete(part); }
  }

  // Tin cũ khi nén sổ tay.
  archive(roomId, lines) {
    const ts = Date.now();
    for (const line of lines) this.sql.exec("INSERT INTO archive (room, ts, line) VALUES (?, ?, ?)", roomId, ts, line);
  }

  // Nhập dữ liệu cũ (state.json): thay toàn bộ kho.
  replaceAll(data) {
    clearTimeout(this.timer);
    this.sql.exec("DELETE FROM kv");
    this.written.clear();
    this.data = data;
    for (const k of [...PARTS, "rooms"]) this.data[k] ??= {};
    this.flush();
  }
}
