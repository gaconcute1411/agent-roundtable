// Kiểm kho dữ liệu SQLite của Durable Object (worker/sql-store.js) bằng node:sqlite thay cho ctx.storage.sql.
import { DatabaseSync } from "node:sqlite";
import { SqlStore } from "../worker/sql-store.js";

let fail = 0;
const check = (ok, name) => { console.log(`${ok ? "✓" : "✗"} ${name}`); if (!ok) fail++; };

// Giả lập ctx.storage.sql: exec(query, ...bindings) trả con trỏ có toArray()/one(); đếm số dòng ghi.
function fakeSql() {
  const db = new DatabaseSync(":memory:");
  const sql = {
    writes: 0,
    exec(q, ...b) {
      const st = db.prepare(q);
      if (/^\s*select/i.test(q)) { const rows = st.all(...b); return { toArray: () => rows, one: () => rows[0] }; }
      const r = st.run(...b);
      if (/^\s*(insert|replace|update)/i.test(q)) sql.writes += Number(r.changes);
      return { toArray: () => [], one: () => undefined };
    },
  };
  return sql;
}

const sql = fakeSql();
const s1 = new SqlStore(sql);
check(s1.data.users && s1.data.agents && s1.data.rooms && s1.data.sessions && s1.data.hosts, "kho trống: có đủ các phần users/agents/rooms/sessions/hosts");
s1.data.users.duc = { username: "duc" };
s1.data.noLending = true;
s1.data.rooms.r1 = { id: "r1", name: "nhỏ", messages: [{ text: "chào" }] };
const big = "x".repeat(2_500_000); // một project lớn hơn 2 MB (giới hạn một dòng SQLite của Cloudflare)
s1.data.rooms.r2 = { id: "r2", name: "lớn", messages: [{ text: big }] };
s1.flush();
const s2 = new SqlStore(sql);
check(s2.data.users.duc?.username === "duc" && s2.data.noLending === true, "đọc lại đúng tài khoản và cờ cấu hình");
check(s2.data.rooms.r1.messages[0].text === "chào" && s2.data.rooms.r2.messages[0].text.length === 2_500_000, "project lớn hơn 2 MB được chia khúc và ghép lại đúng");
const maxRow = sql.exec("SELECT max(length(v)) AS n FROM kv").one().n;
check(maxRow <= 1_000_000, `mỗi dòng ≤ 1 MB (dòng lớn nhất ${maxRow})`);
const w0 = sql.writes;
s2.data.rooms.r1.messages.push({ text: "tin mới" });
s2.flush();
check(sql.writes - w0 === 1, `chỉ ghi phần thay đổi (ghi ${sql.writes - w0} dòng, không ghi lại project lớn)`);
const w1 = sql.writes;
s2.flush();
check(sql.writes === w1, "không đổi gì thì không ghi");
delete s2.data.rooms.r2;
s2.flush();
const s3 = new SqlStore(sql);
check(!s3.data.rooms.r2 && s3.data.rooms.r1.messages.length === 2, "xoá project: các khúc của nó bị xoá");
check(sql.exec("SELECT count(*) AS n FROM kv WHERE k LIKE 'room:r2%'").one().n === 0, "không còn khúc rác của project đã xoá");
s3.archive("r1", ['{"a":1}', '{"a":2}']);
check(sql.exec("SELECT count(*) AS n FROM archive WHERE room = 'r1'").one().n === 2, "lưu trữ tin cũ khi nén sổ tay");
s3.replaceAll({ users: { q: { username: "q" } }, agents: {}, rooms: { r9: { id: "r9", messages: [] } }, sessions: {}, hosts: {} });
const s4 = new SqlStore(sql);
check(s4.data.users.q && !s4.data.users.duc && s4.data.rooms.r9 && !s4.data.rooms.r1, "nhập dữ liệu cũ: thay toàn bộ kho");
let saved = 0;
const s5 = new SqlStore(sql, { delayMs: 50 });
const realFlush = s5.flush.bind(s5);
s5.flush = () => { saved++; realFlush(); };
s5.save(); s5.save(); s5.save();
await new Promise((r) => setTimeout(r, 120));
check(saved === 1, "save() gộp nhiều lần gọi thành một lần ghi");
console.log(fail ? `${fail} kiểm tra không đạt` : "Tất cả kiểm tra đều qua");
process.exit(fail ? 1 : 0);
