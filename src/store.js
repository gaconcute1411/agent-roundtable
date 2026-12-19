// Lưu toàn bộ trạng thái (tài khoản, agent, phòng, tin nhắn) vào data/state.json.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

export class Store {
  constructor(dir) {
    this.file = path.join(dir, "state.json");
    fs.mkdirSync(dir, { recursive: true });
    this.data = fs.existsSync(this.file)
      ? JSON.parse(fs.readFileSync(this.file, "utf8"))
      : { users: {}, agents: {}, rooms: {}, sessions: {}, hosts: {} };
    for (const k of ["users", "agents", "rooms", "sessions", "hosts"]) this.data[k] ??= {};
    this.timer = null;
  }

  save() {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.flush(), 300);
  }

  // Lưu tin cũ khi nén sổ tay: data/archive/<room>.jsonl
  archive(roomId, lines) {
    const dir = path.join(path.dirname(this.file), "archive");
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(path.join(dir, `${roomId}.jsonl`), lines.join("\n") + "\n");
  }

  flush() {
    clearTimeout(this.timer);
    const tmp = this.file + ".tmp";
    fs.writeFileSync(tmp, JSON.stringify(this.data));
    fs.renameSync(tmp, this.file);
  }
}

export function hashPassword(password, salt = crypto.randomBytes(16).toString("hex")) {
  const hash = crypto.scryptSync(String(password), salt, 64).toString("hex");
  return { salt, hash };
}

export function verifyPassword(password, rec) {
  if (!rec?.salt || !rec?.hash) return false;
  const h = crypto.scryptSync(String(password), rec.salt, 64);
  const expected = Buffer.from(rec.hash, "hex");
  return h.length === expected.length && crypto.timingSafeEqual(h, expected);
}
