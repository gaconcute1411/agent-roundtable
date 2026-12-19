// Hàng công nhân: Gemini chỉ tranh luận ở chat, Antigravity-Helium vẫn làm việc, con offline bị bỏ qua.
import { Hub } from "../src/hub.js";

let fail = 0;
const check = (ok, name) => { console.log(`${ok ? "✓" : "✗"} ${name}`); if (!ok) fail++; };

const ag = (id, name, family, role, extra = {}) => ({ id, name, family, role, owner: "quyen", kind: "bridge", tier: 1, createdAt: 1, ...extra });
const db = {
  noLending: true, lendReset1: true,
  users: { quyen: { username: "quyen", displayName: "Quyền", role: "admin" } },
  sessions: {}, hosts: {},
  agents: {
    c: ag("c", "Claude-PRO2", "claude", "leader"),
    v: ag("v", "Antigravity-PRO2", "antigravity", "vice"),
    g: ag("g", "Gemini-PRO2", "gemini", "worker"),
    h: ag("h", "Antigravity-Helium2", "gemini", "worker", { pick: { model: "gemini-helium", effort: "high" } }),
    b: ag("b", "GPT-BSN2", "gpt", "worker"),
    p3: ag("p3", "Gemini-PRO3", "gemini", "worker"),
    l: ag("l", "GPT-Luna1", "gpt", "worker", { pick: { model: "gpt-6-luna", effort: "high" } }),
  },
  rooms: {
    r: { id: "r", name: "P", agentIds: ["c", "v", "g", "h", "b", "l", "p3"], messages: [], muted: [], settings: {}, phase: "discussion", cycle: 0, tasks: [] },
  },
};
db.rooms.chung = { id: "chung", name: "Project chung", agentIds: ["c"], messages: [], muted: [], settings: {}, phase: "discussion", cycle: 0, tasks: [] };
const hub = new Hub({ data: db, save() {}, flush() {} }, [], []);
const room = db.rooms.r;
const online = (...ids) => { hub.agentConns = new Map(ids.map((id) => [id, { readyState: 1, send() {} }])); };

check(db.agents.p3.pick?.model === "gemini-helium" && db.agents.p3.pick.effort === "high", "Gemini-PRO3 chuyển sang Gemini Helium · High");
check(!hub.workerOrder(room, "quyen").some((a) => a.name === "Gemini-PRO3"), "Gemini-PRO3 dùng Helium vẫn chỉ tranh luận ở chat, không thành công nhân");
check(db.rooms.chung.agentIds.includes("h") && db.heliumChung1, "Antigravity-Helium2 được thêm vào Project chung (một lần)");
const names = (list) => list.map((a) => a.name);
check(!names(hub.workerOrder(room, "quyen")).includes("Gemini-PRO2"), "Gemini không nằm trong hàng công nhân mặc định");
check(names(hub.workerOrder(room, "quyen")).includes("Antigravity-Helium2"), "Antigravity-Helium vẫn là công nhân");

let threw = false;
try { hub.setWorkers(db.users.quyen, "r", ["g", "b"]); } catch { threw = true; }
check(threw, "không xếp được Gemini vào hàng công nhân");

hub.setWorkers(db.users.quyen, "r", ["b", "h", "l"]);
online("h", "l");
check(hub.pickByOrder(room, "quyen", new Map(), "worker")?.name === "Antigravity-Helium2", "GPT-BSN2 offline thì việc sang con đang chạy kế tiếp");
online("b", "h", "l");
check(hub.pickByOrder(room, "quyen", new Map(), "worker")?.name === "GPT-BSN2", "GPT-BSN2 online lại thì nhận việc trước");
online("b", "h", "l", "g");
check(hub.pickByOrder(room, "quyen", new Map(), "gemini")?.name === "Antigravity-Helium2", "@Gemini trong lệnh giao việc đi sang Antigravity-Helium, không sang Gemini");

// Công tắc bật/tắt: tắt thì vẫn nằm trong hàng nhưng không nhận việc.
hub.setWorkerOn(db.users.quyen, "r", "b", false);
check(names(hub.workerList(room)).join() === "GPT-BSN2,Antigravity-Helium2,GPT-Luna1", "tắt GPT-BSN2: vẫn còn trong hàng, đúng vị trí");
check(hub.pickByOrder(room, "quyen", new Map(), "worker")?.name === "Antigravity-Helium2", "con đang tắt công tắc không nhận việc");
hub.setWorkerOn(db.users.quyen, "r", "b", true);
check(hub.pickByOrder(room, "quyen", new Map(), "worker")?.name === "GPT-BSN2", "bật lại thì nhận việc như cũ");
hub.setWorkerOn(db.users.quyen, "r", "b", false);
hub.setWorkerOn(db.users.quyen, "r", "h", false);
hub.setWorkerOn(db.users.quyen, "r", "l", false);
check(hub.pickByOrder(room, "quyen", new Map(), "worker") === null, "tắt hết thì không giao cho ai");
for (const id of ["b", "h", "l"]) hub.setWorkerOn(db.users.quyen, "r", id, true);
online("b", "h", "l");
room.cycleBy = "quyen";
hub.setWorkerOn(db.users.quyen, "r", "b", false);
const { tasks } = hub.resolveTasks(room, [{ target: "GPT-BSN2", title: "Việc", prompt: "làm" }]);
check(tasks[0] && db.agents[tasks[0].agentId].name !== "GPT-BSN2", "giao đích danh con đang tắt: chuyển sang con đang bật");
hub.setWorkerOn(db.users.quyen, "r", "b", true);

const st = hub.stateFor ? null : null; // bản tin cho giao diện kiểm ở smoke
hub.setAgentModel(db.users.quyen, "b", "gpt-6-luna", "medium");
check(db.agents.b.pick.effort === "high", "Luna vẫn giữ effort tối thiểu High khi đổi ở hàng công nhân");
hub.setAgentEffort(db.users.quyen, "h", "medium");
check(db.agents.h.pick.model === "gemini-helium" && db.agents.h.pick.effort === "medium", "đổi effort giữ nguyên model");

console.log(fail ? `${fail} lỗi` : "tất cả đạt");
process.exit(fail ? 1 : 0);
