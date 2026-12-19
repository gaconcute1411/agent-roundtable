// Giao diện web (máy tính + điện thoại). Nội dung từ người khác luôn gắn bằng textContent.
const $ = (id) => document.getElementById(id);
const COLORS = ["#c2562f", "#2e7d6b", "#7a4fc2", "#b8860b", "#2b6cb0", "#b83280"];
const ownerColor = {};
let ws, S = null, roomId = localStorage.getItem("rt:room"), retry = 1000;
let thread = "main", cache = []; // tin nhắn của project đang mở (cả 2 luồng)
let journal = [], memory = ""; // sổ tay nhật ký và bộ nhớ của project đang mở
let workLog = false; // tab Luồng làm việc: false = sơ đồ, true = dạng tin nhắn
const openSteps = new Set(); // các lượt đang mở xem nguyên văn (taskId:index)

if ("serviceWorker" in navigator) navigator.serviceWorker.register("/sw.js").catch(() => {});

function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
}
function button(text, cls, onclick) {
  const b = el("button", cls || "small", text);
  b.type = "button";
  b.onclick = onclick;
  return b;
}
const send = (o) => ws?.readyState === 1 && ws.send(JSON.stringify(o));
const say = (text) => send({ type: "say", roomId, text });

// ---------- đăng nhập ----------
async function boot() {
  const r = await fetch("/api/me");
  if (r.ok) startApp();
  else { $("login").hidden = false; $("app").hidden = true; }
}

$("loginForm").onsubmit = async (e) => {
  e.preventDefault();
  const f = e.target;
  $("loginErr").textContent = "";
  const r = await fetch("/api/login", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ username: f.username.value.trim(), password: f.password.value }),
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) { $("loginErr").textContent = data.error || "Không đăng nhập được."; return; }
  f.password.value = "";
  startApp();
};

$("logoutBtn").onclick = async () => {
  await fetch("/api/logout", { method: "POST" });
  const w = ws; ws = null; w?.close(1000);
  location.reload();
};

// ---------- kết nối ----------
function startApp() {
  $("login").hidden = true;
  $("app").hidden = false;
  connect();
}

function connect() {
  const proto = location.protocol === "https:" ? "wss" : "ws";
  const sock = new WebSocket(`${proto}://${location.host}/ws`);
  ws = sock;
  sock.onopen = () => {
    retry = 1000; $("typing").textContent = "";
    // Báo "còn đây" 25 giây/lần: server trên Cloudflare dựa vào đó để biết ai còn mở web.
    clearInterval(connect.ping);
    connect.ping = setInterval(() => sock.readyState === 1 && sock.send('{"type":"ping"}'), 25_000);
  };
  sock.onmessage = (ev) => {
    const m = JSON.parse(ev.data);
    switch (m.type) {
      case "state": S = m.state; ensureRoom(); render(); break;
      case "history": if (m.roomId === roomId) { cache = m.messages; journal = m.journal || []; memory = m.memory || ""; redraw(); } break;
      case "message": if (m.roomId === roomId) { cache.push(m.msg); if (threadOf(m.msg) === thread) { if (thread !== "work" || workLog) addMessage(m.msg); } else markUnread(threadOf(m.msg)); } break;
      case "typing": if (m.roomId === roomId) $("typing").textContent = m.agentId ? `${m.name} đang suy nghĩ…` : ""; break;
      case "roomCreated": openRoom(m.roomId); break;
      case "agentCreated": showAgentHelp(m); break;
      case "mcpLink": showMcpHelp(m); break;
      case "pairCode": showPairHelp(m); break;
      case "login": onLoginEvent(m.session); break;
      case "error": addLocal("Lỗi: " + m.text); break;
      case "notice": addLocal(m.text); break;
    }
  };
  sock.onclose = (ev) => {
    if (ws !== sock) return; // đã đăng xuất hoặc đã thay kết nối khác
    if (ev.code === 4003) { location.reload(); return; } // phiên hết hạn: về màn đăng nhập
    sock.opened = null;
    $("typing").textContent = "Mất kết nối, đang thử lại…";
    setTimeout(connect, retry);
    retry = Math.min(retry * 2, 15000);
  };
}

function ensureRoom() {
  if (!S.rooms.some((r) => r.id === roomId)) roomId = S.rooms[0]?.id || null;
  if (roomId && ws.opened !== roomId) openRoom(roomId);
}

function openRoom(id) {
  const switching = id !== roomId;
  roomId = id;
  ws.opened = id;
  localStorage.setItem("rt:room", id);
  cache = [];
  if (switching) setThread("main"); else $("messages").replaceChildren();
  $("typing").textContent = "";
  send({ type: "open", roomId: id });
  $("app").classList.remove("menu-open");
  if (S) render();
}

// ---------- hiển thị ----------
function colorFor(owner) {
  if (!ownerColor[owner]) ownerColor[owner] = COLORS[Object.keys(ownerColor).length % COLORS.length];
  return ownerColor[owner];
}

function scrollDown() { $("messages").scrollTop = $("messages").scrollHeight; }
const threadOf = (m) => m.thread || "main";
function redraw() {
  $("messages").replaceChildren();
  if (thread === "journal") return renderJournal();
  if (thread === "work") return renderFlow();
  cache.filter((m) => threadOf(m) === thread).forEach(addMessage);
  scrollDown();
}

// ---------- tab Luồng làm việc: sơ đồ workflow ----------
// Mỗi nhiệm vụ: Kế hoạch (Claude) → Làm (GPT…) → Kiểm tra (Antigravity) → Duyệt & sửa cuối (Claude).
const STAGES = [["plan", "Kế hoạch"], ["work", "Làm"], ["check", "Duyệt (Dot/Neon)"], ["review", "Claude sửa & chốt"]];
const STEP_VERB = {
  "plan:ok": "giao việc", "work:ok": "nộp kết quả", "check:ok": "kiểm tra: đạt", "check:fix": "báo lỗi, chuyển sửa",
  "check:skip": "bỏ qua kiểm tra", "review:ok": "duyệt", "review:final": "sửa lỗi cuối & duyệt", "review:fix": "trả lại sửa", "review:fail": "không đạt",
};
function nodeState(t, stage) {
  const last = (s) => [...(t.steps || [])].reverse().find((x) => x.stage === s);
  const after = ["review", "done", "failed", "cancelled"].includes(t.status);
  if (stage === "plan") return "done";
  if (stage === "work") return t.status === "running" ? "active" : t.status === "pending" ? (t.revisions ? "redo" : "wait") : t.status === "cancelled" && !last("work") ? "fail" : "done";
  if (stage === "check") {
    if (t.status === "check") return "active";
    const v = last("check")?.verdict;
    if (after) return v === "skip" ? "skip" : v ? (v === "fix" ? "warn" : "done") : "wait";
    return v === "fix" ? "warn" : "wait";
  }
  return t.status === "review" ? "active" : t.status === "done" ? "done" : t.status === "failed" || t.status === "cancelled" ? "fail" : "wait";
}
const NODE_ICON = { done: "✓", active: "●", wait: "○", redo: "↻", skip: "–", warn: "!", fail: "✕" };
function nodeAgent(t, stage, byId, room) {
  const last = [...(t.steps || [])].reverse().find((x) => x.stage === stage);
  if (stage === "work" && ["pending", "running"].includes(t.status)) return byId[t.agentId];
  if (stage === "check" && t.status === "check" && t.checkerId) return byId[t.checkerId];
  if (stage === "review" && t.status === "review") return byId[room.leaderId];
  return last?.agentId ? byId[last.agentId] || { name: last.agentName, ownerName: last.ownerName } : null;
}
// Thứ tự công nhân: ai đứng trước nhận việc trước (Dot tối đa 6 việc, người khác 1 việc), đủ việc thì sang người sau.
function workerPanel(room, byId) {
  const order = (room.workers || []).filter((id) => byId[id]);
  const save = (ids) => send({ type: "setWorkers", roomId: room.id, agentIds: ids });
  const wrap = el("div", "worker-order");
  wrap.append(el("div", "worker-order-title", `Công nhân · thứ tự nhận việc${room.workersCustom ? "" : " (mặc định)"} · gạt công tắc để bật/tắt; con tắt công tắc hoặc tắt máy (chấm xám) được bỏ qua, việc sang con kế tiếp`));
  const list = el("div", "worker-order-list");
  order.forEach((id, i) => {
    const a = byId[id], up = a.online || a.family === "dot"; // Dot nhận việc qua ChatGPT (MCP), không cần máy bật
    const on = !(room.workersOff || []).includes(id);
    const chip = el("span", "worker-chip" + (up && on ? "" : " off"));
    chip.title = !on ? `${a.name} đang tắt công tắc: giữ chỗ trong hàng, không nhận việc` : a.family === "dot" ? `${a.name} nhận việc qua ChatGPT, kể cả khi máy tắt` : up ? `${a.name} đang chạy` : `${a.name} đang tắt máy: tạm bỏ qua khi chia việc`;
    const sw = el("label", "switch");
    const box = el("input"); box.type = "checkbox"; box.checked = on;
    box.setAttribute("aria-label", `${on ? "Tắt" : "Bật"} công nhân ${a.name}`);
    box.onchange = () => send({ type: "setWorkerOn", roomId: room.id, agentId: id, on: box.checked });
    sw.append(box, el("span", "switch-track"));
    chip.append(sw);
    chip.append(el("span", "dot" + (up ? " on" : "")), el("span", "worker-num", String(i + 1)),
      el("span", null, `${a.name}${a.pick ? ` · ${a.pick.label.split(" · ")[0]}` : ""}${a.family === "dot" ? " · 6 việc" : ""}`));
    if (a.pick) {
      const eff = el("select", "worker-effort");
      eff.append(...Object.keys(S.efforts || {}).map((e) => new Option(S.efforts[e], e)));
      eff.value = a.pick.effort;
      eff.disabled = !a.canManage;
      eff.title = a.canManage ? "Effort của con này" : `Agent của ${a.ownerName}: chỉ ${a.ownerName} đổi được`;
      eff.onchange = () => send({ type: "setAgentEffort", agentId: a.id, effort: eff.value });
      chip.append(eff);
    }
    const mv = (d) => { const ids = [...order]; [ids[i], ids[i + d]] = [ids[i + d], ids[i]]; save(ids); };
    if (i > 0) chip.append(button("↑", "tiny", () => mv(-1)));
    if (i < order.length - 1) chip.append(button("↓", "tiny", () => mv(1)));
    list.append(chip);
  });
  if (!order.length) list.append(el("span", "muted", "Chưa có công nhân nào trong project."));
  const inRoom = room.agentIds.map((id) => byId[id]).filter(Boolean);
  const rest = inRoom.filter((a) => !["leader", "vice"].includes(a.role) && !a.chatOnly && !order.includes(a.id));
  if (rest.length) {
    const sel = el("select", "worker-add");
    sel.append(new Option("+ thêm công nhân", ""), ...rest.map((a) => new Option(a.name, a.id)));
    sel.onchange = () => sel.value && save([...order, sel.value]);
    list.append(sel);
  }
  if (room.workersCustom) list.append(button("về mặc định", "tiny", () => save([])));
  wrap.append(list);
  const names = (xs) => xs.map((a) => `${a.name}${a.online ? "" : " (tắt)"}`).join(", ");
  const leads = inRoom.filter((a) => a.role === "leader"), vices = inRoom.filter((a) => a.role === "vice"), chat = inRoom.filter((a) => a.chatOnly);
  const notes = [];
  if (vices.length) notes.push(`Duyệt bản cuối: ${names(vices)}`);
  if (leads.length) notes.push(`Chỉ đạo và sửa lỗi: ${names(leads)}`);
  if (chat.length) notes.push(`Chỉ tranh luận ở chat chung: ${names(chat)}`);
  if (notes.length) wrap.append(el("div", "worker-order-note", notes.join(" · ")));
  return wrap;
}
function renderFlow() {
  const room = S?.rooms.find((r) => r.id === roomId);
  const box = $("messages");
  const top = box.scrollTop;
  box.replaceChildren();
  if (!room) return;
  const byId = Object.fromEntries(S.agents.map((a) => [a.id, a]));
  const head = el("div", "journal-head");
  head.append(el("div", null, `Chu kỳ ${room.cycle || 0} · Claude chỉ đạo → công nhân làm theo thứ tự → Dot kiểm Luna → Antigravity Neon duyệt → lỗi thì Claude sửa (cả chỗ Neon sót) → Neon duyệt lại.`),
    button(workLog ? "xem sơ đồ" : "xem dạng tin nhắn", "small", () => { workLog = !workLog; redraw(); }));
  box.append(head);
  if (!workLog) box.append(workerPanel(room, byId));
  if (workLog) { cache.filter((m) => threadOf(m) === "work").forEach(addMessage); return scrollDown(); }
  const tasks = room.tasks || [];
  if (!tasks.length) box.append(el("div", "muted journal-empty", "Chưa có nhiệm vụ. Sau 3 đợt phản biện, gọi trưởng nhóm phân việc."));
  tasks.forEach((t, i) => {
    const card = el("article", "flow-card " + t.status);
    const title = el("div", "flow-title");
    title.append(el("span", "grow", `#${i + 1} ${t.title}`), el("span", "chip", t.statusName + (t.revisions ? ` · làm lại ${t.revisions}` : "") + (t.fixedBy ? ` · ${t.fixedBy} sửa cuối` : "")));
    const row = el("div", "flow-row");
    STAGES.forEach(([stage, label], k) => {
      const st = nodeState(t, stage), ag = nodeAgent(t, stage, byId, room);
      const node = el("button", `flow-node ${st}`);
      node.type = "button";
      node.append(el("span", "flow-icon", NODE_ICON[st]), el("span", "flow-label", label),
        el("span", "flow-agent", ag ? `${ag.name}${ag.ownerName ? ` · ${ag.ownerName}` : ""}` : st === "skip" ? "không có Antigravity" : "—"));
      node.onclick = () => {
        const idx = (t.steps || []).map((x, j) => (x.stage === stage ? j : -1)).filter((j) => j >= 0).pop();
        if (idx == null) return;
        const key = `${t.id}:${idx}`;
        openSteps.has(key) ? openSteps.delete(key) : openSteps.add(key);
        renderFlow();
      };
      if (k) row.append(el("span", "flow-arrow", "→"));
      row.append(node);
    });
    const steps = el("ol", "flow-steps");
    let round = 1;
    (t.steps || []).forEach((x, j) => {
      if (x.stage === "work" && j && (t.steps.slice(0, j).some((y) => y.stage === "work"))) round++;
      const key = `${t.id}:${j}`;
      const li = el("li", `flow-step ${x.verdict}`);
      const line = el("button", "flow-step-line");
      line.type = "button";
      line.append(el("span", "flow-round", `Lượt ${round}`), el("span", "grow", `${x.agentName || "Hệ thống"}${x.ownerName ? ` (${x.ownerName})` : ""} ${STEP_VERB[`${x.stage}:${x.verdict}`] || x.verdict}`),
        el("span", "flow-time", new Date(x.ts).toLocaleTimeString("vi-VN", { hour: "2-digit", minute: "2-digit" })));
      line.onclick = () => { openSteps.has(key) ? openSteps.delete(key) : openSteps.add(key); renderFlow(); };
      li.append(line);
      if (openSteps.has(key)) li.append(el("div", "flow-text", x.text));
      steps.append(li);
    });
    card.append(title, row, steps);
    box.append(card);
  });
  box.scrollTop = top;
}

// Tab Sổ tay: các mục nhật ký đã nén + bộ nhớ project (báo cáo, đánh giá).
function renderJournal() {
  const room = S?.rooms.find((r) => r.id === roomId);
  const box = $("messages");
  const fmt = (t) => new Date(t).toLocaleString("vi-VN", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });
  const head = el("div", "journal-head");
  head.append(
    el("div", null, room ? `Ngữ cảnh hiện tại ~${Math.round(room.tokens / 1000)}k / ${Math.round(room.compactAt / 1000)}k token. Khi vượt ngưỡng, tin cũ tự được tóm tắt vào sổ tay; agent đọc sổ tay thay cho toàn bộ lịch sử.` : ""),
    button(room?.compacting ? "Đang nén…" : "Nén ngay", "small", () => say("/compact")),
  );
  box.append(head);
  if (!journal.length && !memory) box.append(el("div", "muted journal-empty", "Sổ tay còn trống. Mục đầu tiên sẽ có khi ngữ cảnh vượt ngưỡng hoặc khi bấm \"Nén ngay\"."));
  for (const e of journal) {
    const card = el("article", "journal-entry");
    card.append(el("div", "journal-meta", `${fmt(e.from)} → ${fmt(e.to)} · ${e.count} tin · ~${Math.round(e.tokens / 1000)}k token · tóm tắt: ${e.by}`), el("div", "journal-text", e.text));
    box.append(card);
  }
  if (memory) {
    const card = el("article", "journal-entry memory");
    card.append(el("div", "journal-meta", "Bộ nhớ project (báo cáo và đánh giá của trưởng nhóm)"), el("div", "journal-text", memory));
    box.append(card);
  }
  scrollDown();
}
function markUnread(t) {
  document.querySelector(`.tab[data-thread="${t}"]:not(.active)`)?.classList.add("unread");
}
function setThread(t) {
  thread = t;
  document.querySelectorAll(".tab").forEach((b) => { b.classList.toggle("active", b.dataset.thread === t); if (b.dataset.thread === t) b.classList.remove("unread"); });
  closeMention();
  redraw();
}
document.querySelectorAll(".tab").forEach((b) => b.addEventListener("click", () => setThread(b.dataset.thread)));

function usageBar(a) {
  const wrap = el("span", "usage" + (a.usage >= 90 ? " hot" : ""));
  const bar = el("span", "bar");
  const fill = el("i");
  fill.style.width = Math.min(100, a.usage) + "%";
  bar.append(fill);
  wrap.append(bar, el("span", null, a.limit?.tokens ? `${a.usage}%` : "∞"));
  wrap.title = a.limit?.tokens ? `~${a.usage}% của ${a.limit.tokens.toLocaleString("vi")} token / ${a.limit.hours} giờ (ước tính)` : "không giới hạn";
  return wrap;
}

function addMessage(m) {
  const box = $("messages");
  const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 100;
  let d;
  if (m.kind === "system") d = el("div", "msg system", m.text);
  else if (m.kind === "status") {
    d = el("div", "msg status" + (m.online ? " on" : ""));
    const pill = el("span", "pill");
    pill.append(el("span", "dot" + (m.online ? " on" : "")), el("span", null, m.text));
    d.append(pill);
  } else {
    d = el("div", `msg ${m.kind}`);
    const who = el("div", "who", m.authorName);
    who.append(el("small", null, m.kind === "agent" ? `agent · ${m.ownerName}` : m.via ? `người chỉ huy · theo lời nhờ của ${m.via}` : "người chỉ huy"));
    if (m.kind === "agent") d.style.setProperty("--c", colorFor(m.ownerName));
    d.append(who, el("div", "text", m.text));
  }
  box.append(d);
  if (atBottom) scrollDown();
}

function addLocal(text) {
  const d = el("div", "msg notice");
  d.append(el("div", "text", text));
  $("messages").append(d);
  scrollDown();
}

function render() {
  const room = S.rooms.find((r) => r.id === roomId);
  const me = S.me;
  const byId = Object.fromEntries(S.agents.map((a) => [a.id, a]));
  $("meName").textContent = `${me.displayName} (${me.username})`;
  $("weakPw").hidden = !me.weakPassword;
  $("roomTitle").textContent = room?.name || "Chưa có project";
  document.title = (room?.name ? room.name + " · " : "") + "Agent Roundtable";
  $("exportLink").href = room ? `/api/rooms/${room.id}/export` : "#";

  $("roomList").replaceChildren(...S.rooms.map((r) => {
    const li = el("li", r.id === roomId ? "active" : "");
    const askMe = (r.requests || []).filter((q) => q.to === S.me.username).length;
    li.append(el("span", "grow", r.name), ...(askMe ? [el("span", "tag ask", `${askMe} lời nhờ`)] : []), el("span", "tag", r.phaseName));
    if (r.id === roomId) {
      const rn = button("✎", "tiny rename-room", (e) => {
        e.stopPropagation();
        const name = prompt("Tên mới của project:", r.name);
        if (name && name.trim() && name.trim() !== r.name) send({ type: "renameRoom", roomId: r.id, name: name.trim() });
      });
      rn.title = "Đổi tên project";
      rn.setAttribute("aria-label", `Đổi tên project ${r.name}`);
      li.append(rn);
    }
    li.onclick = () => openRoom(r.id);
    return li;
  }));

  // Chọn agent khi tạo project: tick sẵn agent đang kết nối.
  const picked = new Set([...$("pickAgents").querySelectorAll("input:checked")].map((i) => i.value));
  const firstDraw = !$("pickAgents").children.length;
  $("pickAgents").replaceChildren(...S.agents.map((a) => {
    const li = el("li");
    const box = el("input"); box.type = "checkbox"; box.value = a.id;
    box.checked = firstDraw ? a.online : picked.has(a.id);
    const lab = el("label", "inline");
    lab.append(box, el("span", "dot" + (a.online ? " on" : "")), el("span", null, `${a.name} · ${a.roleName}`));
    li.append(lab);
    return li;
  }));

  $("humanList").replaceChildren(...S.users.map((u) => {
    const li = el("li");
    li.append(el("span", "dot" + (u.online ? " on" : "")), el("span", "grow", u.displayName + (u.username === me.username ? " (bạn)" : "")), el("span", "small-text muted", u.online ? "đang mở web" : "offline"));
    li.title = u.online ? `${u.displayName} đang mở web` : `${u.displayName} không mở web`;
    return li;
  }));
  const meU = S.users.find((u) => u.username === me.username);
  $("lendGptBox").checked = !!meU?.lendGpt;
  renderRequests(room);

  renderHosts();
  renderAllAgents(room);
  if (login.agentId) renderLoginForm();
  if (!room) return;
  $("roundsSel").value = String(room.settings.rounds);
  $("pauseBtn").textContent = room.settings.paused ? "Tiếp tục" : "Tạm dừng";
  $("pauseBtn").dataset.cmd = room.settings.paused ? "/resume" : "/pause";

  const inRoom = room.agentIds.map((id) => byId[id]).filter(Boolean);
  const onlineCount = inRoom.filter((a) => a.online).length;
  $("roomSub").textContent = `${room.phaseName} · ${inRoom.length} agent (${onlineCount} đang kết nối)`;

  $("roomAgentList").replaceChildren(...(inRoom.length ? inRoom.map((a) => {
    const muted = room.muted.includes(a.id);
    const li = el("li");
    const dot = el("span", "dot" + (a.online && !muted ? " on" : ""));
    li.title = a.persona || a.model || "";
    li.append(dot, el("span", "grow", a.name + (room.leaderId === a.id ? " ★" : "")),
      el("span", "tag" + (a.role === "leader" || a.role === "vice" ? " lead" : ""), muted ? "tắt tiếng" : a.busy ? "đang làm" : a.roleName),
      usageBar(a),
      button(muted ? "bật" : "tắt", "small", () => say(`/${muted ? "unmute" : "mute"} ${a.name}`)),
      button("mời ra", "small", () => send({ type: "remove", roomId, agentId: a.id })));
    return li;
  }) : [el("li", "muted", "Chưa có agent nào. Gọi agent ở mục bên dưới.")]));

  renderPhase(room, inRoom, byId);
}

// ---------- bật phản biện: chọn agent tranh luận với nhau, tối đa 3 đợt ----------
function debateButton(room, inRoom) {
  const b = button("Phản biện", "small primary pick-btn", () => openDebate(room, inRoom, b));
  b.title = "Chọn agent tranh luận với nhau (tối đa 3 đợt). Chỉ tốn hạn mức khi bấm.";
  return b;
}
function openDebate(room, inRoom, anchor) {
  if (pickMenu?.dataset.debate === room.id) return closePick();
  closePick();
  const lastPick = (room.debatePick || []).filter((id) => inRoom.some((a) => a.id === id));
  // Mặc định: Gemini-PRO và GPT Sol của hai người; Claude, Antigravity, Dot, Luna tick thêm khi cần.
  const def = (a) => a.chatOnly || (a.family === "gpt" && a.pick?.model !== "gpt-6-luna");
  const picked = new Set(lastPick.length ? lastPick : inRoom.filter((a) => def(a) && a.online).map((a) => a.id));
  const menu = el("div", "pick-menu debate-menu");
  menu.dataset.debate = room.id;
  menu.append(el("div", "pick-head", "Ai tham gia phản biện"));
  const sorted = [...inRoom].sort((a, b) => (b.online || b.family === "dot") - (a.online || a.family === "dot"));
  for (const a of sorted) {
    const up = a.online || a.family === "dot";
    const lab = el("label", "pick-item debate-item" + (up ? "" : " off"));
    const box = el("input");
    box.type = "checkbox"; box.checked = picked.has(a.id); box.disabled = !up;
    box.onchange = () => (box.checked ? picked.add(a.id) : picked.delete(a.id));
    lab.append(box, el("span", "dot" + (up ? " on" : "")), el("span", "grow", a.name),
      el("span", "pick-cur", a.family === "dot" ? "đọc rồi góp ý sau" : up ? a.ownerName : "tắt"));
    menu.append(lab);
  }
  const rounds = el("select", "small-select");
  for (const n of [1, 2, 3]) rounds.append(new Option(`${n} đợt`, String(n)));
  rounds.value = "3";
  const go = button("Bắt đầu", "small primary", () => {
    if (!picked.size) return;
    send({ type: "debate", roomId: room.id, agentIds: [...picked], rounds: Number(rounds.value) });
    closePick();
  });
  const foot = el("div", "debate-foot");
  foot.append(rounds, go);
  menu.append(foot);
  document.body.append(menu);
  const r = anchor.getBoundingClientRect(), w = menu.offsetWidth, h = menu.offsetHeight;
  menu.style.left = Math.max(8, Math.min(r.left, innerWidth - w - 8)) + "px";
  menu.style.top = (r.bottom + h + 8 > innerHeight && r.top - h - 6 > 0 ? r.top - h - 6 : r.bottom + 6) + "px";
  pickMenu = menu;
}

// ---------- menu chọn model + mức suy nghĩ (giống menu model của Antigravity) ----------
let pickMenu = null;
function closePick() { pickMenu?.remove(); pickMenu = null; }
function openPick(a, anchor) {
  if (pickMenu?.dataset.agent === a.id) return closePick();
  closePick();
  const models = S.modelCatalog?.[a.pick.catalog] || [];
  let hover = a.pick.model;
  const menu = el("div", "pick-menu");
  menu.dataset.agent = a.id;
  const left = el("div", "pick-col"), right = el("div", "pick-col pick-eff");
  const draw = () => {
    left.replaceChildren(el("div", "pick-head", "Model"), ...models.map((m) => {
      const row = el("div", "pick-item" + (m.id === hover ? " active" : ""));
      row.append(el("span", "grow", m.label), el("span", "pick-cur", m.id === a.pick.model ? EFFORT_NAME(a.pick.effort) : ""), el("span", "pick-arrow", "›"));
      row.onpointerenter = (e) => { if (e.pointerType === "mouse" && hover !== m.id) { hover = m.id; draw(); } };
      row.onclick = () => { hover = m.id; draw(); };
      return row;
    }));
    right.replaceChildren(el("div", "pick-head", "Thinking effort"), ...Object.keys(S.efforts || {}).map((e) => {
      const row = el("div", "pick-item");
      row.append(el("span", "grow", S.efforts[e]), el("span", "pick-check", hover === a.pick.model && e === a.pick.effort ? "✓" : ""));
      row.onclick = () => { send({ type: "setAgentModel", agentId: a.id, model: hover, effort: e }); closePick(); };
      return row;
    }));
  };
  draw();
  menu.append(left, right);
  document.body.append(menu);
  // Đặt menu ngay dưới nút, không tràn ra ngoài màn hình (điện thoại).
  const r = anchor.getBoundingClientRect(), w = menu.offsetWidth, h = menu.offsetHeight;
  menu.style.left = Math.max(8, Math.min(r.left, innerWidth - w - 8)) + "px";
  menu.style.top = (r.bottom + h + 8 > innerHeight && r.top - h - 6 > 0 ? r.top - h - 6 : r.bottom + 6) + "px";
  pickMenu = menu;
}
const EFFORT_NAME = (e) => S.efforts?.[e] || e;
document.addEventListener("pointerdown", (e) => { if (pickMenu && !pickMenu.contains(e.target) && !e.target.closest(".pick-btn")) closePick(); });
addEventListener("keydown", (e) => { if (e.key === "Escape") closePick(); });

function renderAllAgents(room) {
  $("allAgentList").replaceChildren(...(S.agents.length ? S.agents.map((a) => {
    const li = el("li", "agent-row");
    const top = el("div", "row grow-row");
    top.append(el("span", "dot" + (a.online ? " on" : "")), el("span", "grow", a.name),
      el("span", "tag" + (a.role === "leader" || a.role === "vice" ? " lead" : ""), a.roleName), usageBar(a));
    const sub = el("div", "muted small-text",
      `${a.ownerName}${a.model ? " · " + a.model : ""}${a.pick ? " · " + a.pick.label : ""} · ${a.kind === "bridge" ? (a.online ? `đã đăng nhập${a.email ? " · " + a.email : ""}${a.hostName ? " · máy " + a.hostName : ""}` : a.hostId ? `chờ máy "${a.hostName}" kết nối` : "chưa đăng nhập") + (a.hostId || a.online ? ` · chạy bằng ${CLI_SHORT[a.engine] || a.engine}${a.allowedEngines && !a.allowedEngines.includes(a.engine) ? " (SAI loại, đăng nhập lại bằng " + [...new Set(a.allowedEngines.map((e) => CLI_SHORT[e]))].join("/") + ")" : ""}` : "") : a.kind}` +
      (a.stats.approved + a.stats.revised + a.stats.failed ? ` · ${a.stats.approved} đạt / ${a.stats.revised} sửa / ${a.stats.failed} không đạt` : ""));
    const acts = el("div", "row wrap");
    const canEmail = a.kind === "bridge" && a.canManage && a.family !== "dot";
    if (room && !room.agentIds.includes(a.id)) acts.append(button("gọi vào project", "small" + (!a.online && canEmail ? " attn" : ""), () => {
      // Agent chưa kết nối: mở màn hình đăng nhập bằng email, đăng nhập xong tự vào project.
      if (!a.online && canEmail) openLogin(a, roomId);
      else send({ type: "invite", roomId, agentId: a.id });
    }));
    if (canEmail && !a.online) acts.append(button("đăng nhập email", "small", () => openLogin(a, null)));
    if (a.hostId && a.canManage) acts.append(button("ngắt", "small", () => { if (confirm(`Ngắt ${a.name} khỏi máy "${a.hostName}"?`)) send({ type: "agentStop", agentId: a.id }); }));
    if (a.canManage && a.kind === "bridge" && !a.hostId) acts.append(button(a.needsPassword ? "mật khẩu (bridge tay)" : "mật khẩu", "small", () => passwordForm(li, a)));
    acts.append(button("hạn mức", "small", () => {
      const v = prompt(`Hạn mức ước tính của ${a.name}: số token mỗi ${a.limit.hours} giờ (0 = không giới hạn)`, a.limit.tokens);
      if (v != null) send({ type: "setAgentLimit", agentId: a.id, tokens: v, hours: a.limit.hours });
    }));
    if (a.mcp) acts.append(button(a.mcp.on ? `nối ChatGPT${a.mcp.inbox ? ` · ${a.mcp.inbox} tin chờ` : ""}` : "nối ChatGPT (MCP)", "small" + (a.mcp.inbox ? " attn" : ""), () => send({ type: "mcpLink", agentId: a.id })));
    if (a.pick && a.canManage) {
      const b = button(`${a.pick.label} ▾`, "small pick-btn", () => openPick(a, b));
      b.title = "Chọn model và mức suy nghĩ";
      acts.append(b);
    }
    if (room?.agentIds.includes(a.id)) acts.append(button("% thật", "small", () => {
      const v = prompt(`${a.name} đang dùng bao nhiêu % hạn mức? (xem ở trang quản lý của dịch vụ)`, a.usage);
      if (v != null && v !== "") say(`/usage ${a.name} ${parseInt(v, 10) || 0}`);
    }));
    if (a.canManage) acts.append(button("xoá", "small", () => { if (confirm(`Xoá hẳn agent ${a.name}?`)) send({ type: "deleteAgent", agentId: a.id }); }));
    li.append(top, sub, acts);
    return li;
  }) : [el("li", "muted", "Chưa có agent nào.")]));
}

function passwordForm(li, a) {
  const f = el("form", "row");
  const inp = el("input"); inp.type = "password"; inp.minLength = 8; inp.required = true; inp.placeholder = "mật khẩu mới (≥ 8 ký tự)"; inp.autocomplete = "new-password";
  f.append(inp, el("button", "small", "Lưu"));
  f.onsubmit = (e) => { e.preventDefault(); send({ type: "setAgentPassword", agentId: a.id, password: inp.value }); f.remove(); };
  li.append(f);
  inp.focus();
}

// Thanh giai đoạn: cho biết đang ở bước nào của quy trình và nút cho bước tiếp theo.
// Lời nhờ đang chờ: người được nhờ thấy Đồng ý/Từ chối, người nhờ thấy Huỷ.
function renderRequests(room) {
  const box = $("requestBar"), reqs = room?.requests || [];
  const name = (u) => S.users.find((x) => x.username === u)?.displayName || u;
  const answer = (r, accept) => send({ type: "answerRequest", roomId: room.id, requestId: r.id, accept });
  box.replaceChildren(...reqs.map((r) => {
    const toMe = r.to === S.me.username, fromMe = r.from === S.me.username;
    const card = el("div", "request" + (toMe ? " to-me" : ""));
    const body = el("div", "request-body");
    const line = el("div", "request-line");
    line.append(el("span", "request-short", toMe ? `${name(r.from)} nhờ:` : fromMe ? `Chờ ${name(r.to)}:` : `${name(r.from)} nhờ:`), el("span", "request-cmd", r.text));
    body.append(el("div", "request-who", toMe ? `${name(r.from)} nhờ bạn chạy lệnh này bằng agent của bạn:` : fromMe ? `Đang chờ ${name(r.to)} đồng ý:` : `${name(r.from)} nhờ ${name(r.to)}:`), line);
    const acts = el("div", "request-acts");
    if (toMe) acts.append(button("Đồng ý", "small primary", () => answer(r, true)), button("Từ chối", "small", () => answer(r, false)));
    if (fromMe) acts.append(button("Huỷ lời nhờ", "small", () => answer(r, false)));
    card.append(body, acts);
    return card;
  }));
  box.hidden = !reqs.length;
}
function renderPhase(room, inRoom, byId) {
  const leaders = inRoom.filter((a) => (a.role === "leader" || a.role === "vice") && a.online && a.usage < 90);
  const tasks = room.tasks || [];
  const done = tasks.filter((t) => ["done", "failed", "cancelled"].includes(t.status)).length;
  const acts = [];
  const leaderPicker = (cmd, label) => {
    if (!leaders.length) return [el("span", "muted small-text", "Chưa có Claude/Antigravity nào kết nối và còn hạn mức trong project.")];
    const sel = el("select", "small-select");
    leaders.forEach((a) => { const o = el("option", null, `${a.name} (${a.usage}%)`); o.value = a.name; sel.append(o); });
    if (room.leaderId && leaders.some((a) => a.id === room.leaderId)) sel.value = byId[room.leaderId].name;
    return [sel, button(label, "small primary", () => say(`/${cmd} ${sel.value}`))];
  };
  let text = `Giai đoạn: ${room.phaseName}`;
  if (room.settings.paused) text += " · đang tạm dừng";
  switch (room.phase) {
    case "discussion":
      text += ` · phản biện ${Math.min(room.debateRounds, room.debateNeeded)}/${room.debateNeeded}`;
      acts.push(debateButton(room, inRoom));
      if (room.debateRounds >= room.debateNeeded) acts.push(...leaderPicker("assign", "Phân việc"));
      else acts.push(el("span", "muted small-text", "Đức và Quyền chat tự do, agent không tự trả lời. Bấm Phản biện để agent tranh luận, hoặc @tag để hỏi riêng."));
      break;
    case "working":
      text += ` · chu kỳ ${room.cycle} · ${done}/${tasks.length} nhiệm vụ xong`;
      acts.push(room.settings.paused ? button("Tiếp tục", "small primary", () => say("/resume")) : button("Dừng", "small danger", () => say("/stop")),
        button("Báo cáo ngay", "small", () => { if (confirm("Huỷ các nhiệm vụ chưa xong và bắt trưởng nhóm báo cáo luôn?")) say("/report"); }));
      break;
    case "review":
      text += ` · chu kỳ ${room.cycle}`;
      acts.push(debateButton(room, inRoom), ...leaderPicker("evaluate", "Đánh giá & cải thiện"), button("Chủ đề mới", "small", () => say("/discuss")));
      break;
    default:
      acts.push(button("Dừng", "small danger", () => say("/stop")));
  }
  // Người kia: chấm xanh khi đang mở web. Của mình: ô tick cho mượn (mặc định không tick).
  const chips = S.users.map((u) => {
    const on = !!room.share?.[u.username];
    if (u.username === S.me.username) {
      const lab = el("label", "lend-tick share-chip");
      const box = el("input");
      box.type = "checkbox";
      box.checked = on;
      box.onchange = () => send({ type: "setShare", roomId: room.id, on: box.checked });
      lab.append(box, el("span", null, "Cho mượn agent của tôi"));
      lab.title = "Người kia luôn tag được agent của bạn để hỏi và phản biện. Tick thì họ giao việc thẳng cho agent của bạn trong project này; không tick thì khi họ nhờ trưởng nhóm của bạn phân việc/đánh giá, bạn đồng ý lệnh mới chạy dưới tên bạn.";
      return lab;
    }
    const c = el("span", "person-chip share-chip" + (on ? " on" : ""));
    c.append(el("span", "dot" + (u.online ? " on" : "")), el("span", null, u.displayName + (on ? " · cho mượn" : "")));
    c.title = `${u.displayName} ${u.online ? "đang mở web" : "không mở web"}${on ? ", đang cho mượn agent trong project này" : ""}`;
    return c;
  }).sort((a, b) => a.tagName.localeCompare(b.tagName) * -1);
  acts.unshift(...chips);
  if (room.tokens) text += ` · ngữ cảnh ~${Math.round(room.tokens / 1000)}k/${Math.round(room.compactAt / 1000)}k`;
  $("phaseText").textContent = text;
  $("journalBadge").hidden = !room.journalCount;
  $("journalBadge").textContent = room.journalCount;
  if (thread === "journal") renderJournal();
  if (thread === "work" && !workLog) renderFlow();
  $("phaseBar").dataset.phase = room.phase;
  $("phaseActions").replaceChildren(...acts);

  $("workBadge").hidden = !tasks.length;
  $("workBadge").textContent = `${done}/${tasks.length}`;
}

function showAgentHelp(m) {
  const box = $("agentHelp");
  box.hidden = false;
  if (m.kind !== "bridge") { box.replaceChildren(el("div", null, `Đã tạo agent ${m.name}.`)); return; }
  box.replaceChildren(
    el("div", null, `Đã tạo tài khoản agent ${m.name} (tên đăng nhập: ${m.username}). Để agent đăng nhập, chạy trên máy có CLI của agent:`),
    el("code", null, `python examples/bridge_agent.py --server ${location.origin} --user ${m.username} --engine claude --workspace D:\\AgentWork`),
    el("div", "muted small-text", "Bridge sẽ hỏi mật khẩu của agent. Đổi --engine claude thành codex, gemini, antigravity, manual, hoặc dùng --cmd \"lệnh\". --workspace là thư mục chứa một thư mục riêng cho mỗi project."),
  );
}

// Dot chạy trong ChatGPT: thêm app MCP trong ChatGPT bằng link này, rồi nhắn Dot "kiểm tra Agent Roundtable".
function showMcpHelp(m) {
  const a = S.agents.find((x) => x.id === m.agentId);
  const url = `${location.origin}/mcp/${m.token}`;
  const box = $("agentHelp");
  box.hidden = false;
  const code = el("code", "mcp-url", url);
  box.replaceChildren(
    el("div", null, `Link MCP của ${a?.name || "Dot"} (giữ bí mật, ai có link là trả lời được dưới tên ${a?.name || "Dot"}):`), code,
    el("div", "row wrap",
      button("copy link", "small", () => navigator.clipboard?.writeText(url).then(() => addLocal("Đã copy link MCP."))),
      button("đổi link", "small", () => { if (confirm("Đổi link? Link cũ trong ChatGPT sẽ hết dùng.")) send({ type: "mcpLink", agentId: m.agentId, reset: true }); })),
    el("div", "muted small-text", `Trong ChatGPT (đúng tài khoản có ${a?.name || "Dot"}): Plugins → Add → Add custom MCP server. Tên: Agent Roundtable Cloud, dán link trên vào ô Connection (Server URL), Authentication chọn "No authentication", tick "I understand and want to continue" → Create as a plugin → Connect. Nếu đã có plugin cũ trỏ link trycloudflare thì xoá plugin cũ. Sau đó mở ${a?.name || "Dot"} trong ChatGPT, nhắn: "Từ giờ dùng plugin Agent Roundtable Cloud, kiểm tra Agent Roundtable". Trong app này, tag @${a?.name || "Dot"} để nhờ việc; ${a?.name || "Dot"} làm xong sẽ tự trả lời vào chat.`),
  );
  box.scrollIntoView({ block: "nearest" });
}

// ---------- máy chạy agent ----------
const CLI_SHORT = { claude: "claude", codex: "codex", gemini: "agy", antigravity: "agy" };
const ENGINE_NAMES = { claude: "Claude Code (claude)", codex: "Codex (ChatGPT)", gemini: "Gemini (qua agy, model Gemini)", antigravity: "Antigravity CLI (agy, Gemini Pro)" };
function renderHosts() {
  const hosts = S.hosts || [];
  $("hostList").replaceChildren(...(hosts.length ? hosts.map((h) => {
    const li = el("li");
    li.append(el("span", "dot" + (h.online ? " on" : "")), el("span", "grow", `${h.name} · ${h.ownerName}`),
      el("span", "tag", h.online ? (h.engines.join(", ") || "chưa có CLI") : "đang tắt"));
    if (h.mine) li.append(button("gỡ", "small", () => { if (confirm(`Gỡ máy "${h.name}"? Agent đăng nhập trên máy này sẽ ngắt.`)) send({ type: "removeHost", hostId: h.id }); }));
    return li;
  }) : [el("li", "muted", "Chưa có máy nào. Ghép máy có cài Claude Code / Codex / Antigravity để đăng nhập agent bằng email.")]));
}
$("pairBtn").onclick = () => send({ type: "pairCode" });
function showPairHelp(m) {
  const box = $("pairHelp");
  const o = location.origin;
  const cmd = `mkdir D:\\AgentHost -Force; cd D:\\AgentHost; iwr ${o}/agent/agent_host.py -OutFile agent_host.py; iwr ${o}/agent/bridge_agent.py -OutFile bridge_agent.py; pip install websockets pyte pywinpty; python agent_host.py --server ${o} --pair ${m.code} --dir D:\\AgentHost`;
  const code = el("code", "copy", cmd);
  box.hidden = false;
  box.replaceChildren(
    el("div", null, `Mã ghép: ${m.code} (hết hạn sau ${m.minutes} phút). Trên máy cần ghép (Windows), mở PowerShell và chạy:`),
    code,
    button("Chép lệnh", "small", () => navigator.clipboard?.writeText(cmd).then(() => addLocal("Đã chép lệnh ghép máy."))),
    el("div", "muted small-text", "Máy của Đức đã dựng sẵn: chỉ cần chạy  D:\\AgentHost\\chay-may-agent.ps1 --server " + o + " --pair " + m.code + " --name May-Duc"),
    el("div", "muted small-text", "Máy khác cần Python thật (python.org; nếu gõ python mà mở Microsoft Store là chưa cài) và CLI của AI (claude, codex, agy...). Lần sau chỉ cần: python agent_host.py --dir D:\\AgentHost (thêm --server <link mới> nếu link app đổi). Máy macOS/Linux: thay pywinpty bằng ptyprocess."),
  );
}

// ---------- đăng nhập agent bằng email ----------
const login = { agentId: null, inviteTo: null, session: null };
const LS_STATE = { starting: "Đang mở terminal trên máy...", running: "Mở link bên dưới và đăng nhập bằng email của tài khoản AI.", verifying: "Đang chạy thử...", ok: "Đăng nhập thành công", failed: "Chưa xong", exited: "Lệnh đăng nhập đã thoát", cancelled: "Đã huỷ" };

function openLogin(a, inviteTo) {
  login.agentId = a.id; login.inviteTo = inviteTo; login.session = null;
  $("lsForm").email.value = a.email || "";
  $("lsSession").hidden = true;
  $("lsForm").hidden = false;
  $("loginSheet").hidden = false;
  renderLoginForm(true);
}
function renderLoginForm(fresh) {
  const a = S.agents.find((x) => x.id === login.agentId);
  if (!a) return closeLogin();
  $("lsTitle").textContent = `Đăng nhập ${a.name}`;
  $("lsIntro").textContent = `${a.name} (${a.roleName}, của ${a.ownerName}). Máy chạy agent sẽ mở trang đăng nhập chính chủ của AI; bạn đăng nhập bằng email/Gmail đã đăng ký tài khoản này. App không thấy mật khẩu email.` +
    (login.inviteTo ? " Đăng nhập xong, agent tự vào project đang mở." : "");
  if (a.online && login.session?.state === "ok") return;
  if (!fresh && !$("lsForm").hidden && document.activeElement?.closest("#lsForm")) return; // đang nhập, đừng vẽ lại
  const f = $("lsForm");
  const hosts = (S.hosts || []).filter((h) => h.mine && h.online);
  const prevHost = f.hostId.value, prevEngine = f.engine.value;
  f.hostId.replaceChildren(...hosts.map((h) => { const o = el("option", null, `${h.name} (${h.engines.join(", ") || "chưa có CLI"})`); o.value = h.id; return o; }));
  if (prevHost && hosts.some((h) => h.id === prevHost)) f.hostId.value = prevHost;
  else if (a.hostId && hosts.some((h) => h.id === a.hostId)) f.hostId.value = a.hostId;
  const host = hosts.find((h) => h.id === f.hostId.value);
  // Chỉ cho chọn CLI đúng hãng của agent (Gemini/Antigravity: agy, GPT: codex, Claude: claude), không bao giờ thay bằng claude.
  const engines = host ? host.engines.filter((e) => !a.allowedEngines || a.allowedEngines.includes(e)) : [];
  f.engine.replaceChildren(...engines.map((e) => { const o = el("option", null, ENGINE_NAMES[e] || e); o.value = e; return o; }));
  // Đoán đúng loại AI theo agent (GPT/Codex → codex, Antigravity → agy, Gemini → gemini) để khỏi chọn tay.
  const guess = [a.engine, { gpt: "codex", codex: "codex", antigravity: "antigravity", gemini: "gemini", claude: "claude" }[a.family]].find((e) => engines.includes(e));
  f.engine.value = engines.includes(prevEngine) && !fresh ? prevEngine : guess || engines[0] || "";
  const noHost = !hosts.length ? "Bạn chưa có máy chạy agent nào đang bật. Bấm \"+ Ghép máy\" ở menu, chạy lệnh trên máy tính có cài CLI của AI, rồi quay lại đây."
    : !engines.length ? (a.allowedEngines ? `Máy này chưa cài CLI cho ${a.name} (cần ${[...new Set(a.allowedEngines.map((e) => CLI_SHORT[e] || e))].join(" hoặc ")}). Cài CLI đó rồi chạy lại agent_host.py.` : "Máy này chưa cài CLI nào (claude, codex, agy).") : "";
  $("lsNoHost").hidden = !noHost;
  $("lsNoHost").textContent = noHost;
  f.querySelector("button").disabled = !!noHost;
}
$("lsForm").hostId.onchange = () => renderLoginForm();
$("lsForm").onsubmit = (e) => {
  e.preventDefault();
  const f = e.target;
  send({ type: "loginStart", agentId: login.agentId, hostId: f.hostId.value, engine: f.engine.value, email: f.email.value, inviteTo: login.inviteTo });
  $("lsForm").hidden = true;
  $("lsSession").hidden = false;
  $("lsStatus").textContent = LS_STATE.starting;
  $("lsUrls").replaceChildren();
  $("lsScreen").textContent = "";
};
function onLoginEvent(s) {
  if (s.agentId !== login.agentId || $("loginSheet").hidden) return;
  login.session = s;
  $("lsForm").hidden = true;
  $("lsSession").hidden = false;
  $("lsStatus").textContent = s.message || LS_STATE[s.state] || s.state;
  $("lsStatus").dataset.state = s.state;
  $("lsScreen").textContent = s.screen || "";
  $("lsScreen").scrollTop = $("lsScreen").scrollHeight;
  const urls = s.state === "ok" ? [] : s.urls || [];
  $("lsUrls").replaceChildren(...urls.map((u) => {
    const row = el("div", "ls-url");
    const link = el("a", "btn", "Mở trang đăng nhập");
    link.href = u; link.target = "_blank"; link.rel = "noopener";
    row.append(link, button("Mở trên máy tính chạy agent", "small", () => send({ type: "loginOpen", sessionId: s.id, url: u })), el("div", "muted small-text", u.length > 90 ? u.slice(0, 90) + "…" : u));
    return row;
  }));
  const live = ["starting", "running", "exited", "failed", "verifying"].includes(s.state);
  $("lsInput").hidden = !["running"].includes(s.state);
  document.querySelector(".ls-keys").hidden = s.state !== "running";
  $("lsVerify").hidden = !["running", "exited", "failed"].includes(s.state);
  $("lsCancel").textContent = live ? "Huỷ" : "Đóng";
  if (s.state === "ok") $("lsStatus").textContent = `✓ ${s.agentName} đã đăng nhập${s.email ? " bằng " + s.email : ""}. Đang kết nối vào app…`;
}
$("lsInput").onsubmit = (e) => {
  e.preventDefault();
  if (!login.session) return;
  send({ type: "loginInput", sessionId: login.session.id, text: e.target.text.value });
  e.target.text.value = "";
};
document.querySelectorAll(".ls-keys [data-key]").forEach((b) => b.addEventListener("click", () => login.session && send({ type: "loginInput", sessionId: login.session.id, key: b.dataset.key })));
$("lsVerify").onclick = () => login.session && send({ type: "loginVerify", sessionId: login.session.id });
$("lsCancel").onclick = () => {
  if (login.session && ["starting", "running", "exited", "failed", "verifying"].includes(login.session.state)) send({ type: "loginCancel", sessionId: login.session.id });
  closeLogin();
};
$("lsClose").onclick = () => closeLogin();
function closeLogin() { $("loginSheet").hidden = true; login.agentId = null; login.session = null; }

// ---------- thao tác ----------
$("sayForm").onsubmit = (e) => {
  e.preventDefault();
  const t = $("sayInput").value.trim();
  if (!t || !roomId) return;
  say(t);
  $("sayInput").value = "";
  autosize();
};
function autosize() { const t = $("sayInput"); t.style.height = "auto"; t.style.height = Math.min(t.scrollHeight, 140) + "px"; }
$("sayInput").addEventListener("input", autosize);

// ---------- bảng tag @ ----------
const mention = { items: [], index: 0, start: -1 };
const fold = (s) => String(s).normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/đ/gi, "d").toLowerCase();
function mentionQuery() {
  const t = $("sayInput");
  const before = t.value.slice(0, t.selectionStart);
  const m = before.match(/(^|\s)@([\p{L}\p{N}_\-.]*)$/u);
  return m ? { start: t.selectionStart - m[2].length - 1, q: m[2] } : null;
}
function updateMention() {
  const room = S?.rooms.find((r) => r.id === roomId);
  const q = room && mentionQuery();
  if (!q) return closeMention();
  const byId = Object.fromEntries(S.agents.map((a) => [a.id, a]));
  const fq = fold(q.q);
  const agents = room.agentIds.map((id) => byId[id]).filter((a) => a && fold(a.name).includes(fq))
    .sort((a, b) => (b.online - a.online) || S.agents.indexOf(a) - S.agents.indexOf(b));
  const people = S.users.filter((u) => u.username !== S.me.username && (fold(u.displayName).includes(fq) || fold(u.username).includes(fq)));
  mention.items = [...agents.map((a) => ({ name: a.name, agent: a })), ...people.map((u) => ({ name: u.displayName, user: u }))];
  mention.start = q.start;
  mention.index = Math.min(mention.index, Math.max(0, mention.items.length - 1));
  renderMention(agents.length, room);
}
function renderMention(agentCount, room) {
  const box = $("mentionBox");
  if (!mention.items.length) {
    box.replaceChildren(el("div", "mention-empty", room.agentIds.length ? "Không có agent nào khớp tên này." : "Project chưa có agent. Gọi agent vào project ở menu ☰."));
    box.hidden = false;
    return;
  }
  const rows = [];
  mention.items.forEach((it, i) => {
    if (i === 0 && agentCount) rows.push(el("div", "mention-label", "Agent trong project"));
    if (i === agentCount) rows.push(el("div", "mention-label", "Người"));
    const row = el("div", "mention-item" + (i === mention.index ? " active" : ""));
    row.setAttribute("role", "option");
    const a = it.agent;
    row.append(el("span", "dot" + (a ? (a.online ? " on" : "") : (it.user.online ? " on" : ""))), el("span", "mention-name", it.name),
      el("span", "mention-sub", a ? `${a.roleName}${a.online ? (a.busy ? " · đang làm" : "") : " · chưa kết nối"}${a.limit?.tokens ? ` · ${a.usage}%` : ""}` : "người chỉ huy"));
    row.addEventListener("pointerdown", (e) => { e.preventDefault(); pickMention(i); });
    rows.push(row);
  });
  box.replaceChildren(...rows);
  box.hidden = false;
  box.querySelector(".active")?.scrollIntoView({ block: "nearest" });
}
function pickMention(i) {
  const it = mention.items[i];
  if (!it) return closeMention();
  const t = $("sayInput");
  const end = t.selectionStart;
  t.value = t.value.slice(0, mention.start) + "@" + it.name + " " + t.value.slice(end);
  const caret = mention.start + it.name.length + 2;
  t.setSelectionRange(caret, caret);
  t.focus();
  closeMention();
  autosize();
}
function closeMention() { $("mentionBox").hidden = true; mention.items = []; mention.index = 0; }
$("sayInput").addEventListener("input", updateMention);
$("sayInput").addEventListener("click", updateMention);
$("sayInput").addEventListener("blur", () => setTimeout(closeMention, 150));

$("sayInput").addEventListener("keydown", (e) => {
  if (!$("mentionBox").hidden && mention.items.length) {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      mention.index = (mention.index + (e.key === "ArrowDown" ? 1 : -1) + mention.items.length) % mention.items.length;
      updateMention();
      return;
    }
    if ((e.key === "Enter" || e.key === "Tab") && !e.isComposing) { e.preventDefault(); pickMention(mention.index); return; }
  }
  if (e.key === "Escape" && !$("mentionBox").hidden) { e.preventDefault(); closeMention(); return; }
  // Máy tính: Enter để gửi, Shift+Enter xuống dòng. Điện thoại: dùng nút Gửi.
  if (e.key === "Enter" && !e.shiftKey && !e.isComposing && !matchMedia("(pointer: coarse)").matches) { e.preventDefault(); $("sayForm").requestSubmit(); }
});
document.querySelectorAll("[data-cmd]").forEach((b) => b.addEventListener("click", () => say(b.dataset.cmd)));
$("roundsSel").onchange = () => say(`/rounds ${$("roundsSel").value}`);
$("menuBtn").onclick = () => $("app").classList.toggle("menu-open");
$("scrim").onclick = () => $("app").classList.remove("menu-open");
$("pwBtn").onclick = () => { $("pwForm").hidden = !$("pwForm").hidden; };
$("lendGptBox").onchange = (e) => send({ type: "setLendGpt", on: e.target.checked });
$("pwForm").onsubmit = (e) => {
  e.preventDefault();
  send({ type: "changePassword", oldPassword: e.target.oldPassword.value, newPassword: e.target.newPassword.value });
  e.target.reset();
  $("pwForm").hidden = true;
};
$("roomForm").onsubmit = (e) => {
  e.preventDefault();
  const agentIds = [...$("pickAgents").querySelectorAll("input:checked")].map((i) => i.value);
  send({ type: "createRoom", name: e.target.name.value, agentIds });
  e.target.reset();
  $("newProjectBox").open = false;
  $("pickAgents").replaceChildren();
};

const form = $("agentForm");
const syncKind = () => form.querySelectorAll("[data-for]").forEach((d) => {
  d.hidden = d.dataset.for !== form.kind.value;
  d.querySelectorAll("input").forEach((i) => { if (i.name === "username" || i.name === "password") i.required = !d.hidden; });
});
form.kind.onchange = syncKind; syncKind();
form.onsubmit = (e) => {
  e.preventDefault();
  const agent = Object.fromEntries(new FormData(form));
  agent.shared = form.shared.checked;
  send({ type: "createAgent", agent, inviteTo: form.invite.checked ? roomId : null });
  form.name.value = ""; form.persona.value = ""; form.password.value = ""; form.username.value = "";
};

// ---------- cài app ----------
let installEvent = null;
const standalone = matchMedia("(display-mode: standalone)").matches || navigator.standalone;
const isIOS = /iphone|ipad|ipod/i.test(navigator.userAgent);
const showInstall = (on) => document.querySelectorAll("[data-install]").forEach((b) => { b.hidden = !on || standalone; });
window.addEventListener("beforeinstallprompt", (e) => { e.preventDefault(); installEvent = e; showInstall(true); });
window.addEventListener("appinstalled", () => { installEvent = null; showInstall(false); });
document.querySelectorAll("[data-install]").forEach((b) => b.addEventListener("click", async () => {
  if (installEvent) { installEvent.prompt(); await installEvent.userChoice; installEvent = null; showInstall(false); return; }
  if ($("login").hidden) addLocal($("installHelp").textContent); // đã đăng nhập: hiện hướng dẫn trong khung chat
  else $("installHelp").hidden = false;
}));
if (!standalone) {
  // iPhone không có nút cài tự động; Android thì hiện hướng dẫn nếu trình duyệt chưa đề nghị cài.
  $("installHelp").textContent = isIOS
    ? "iPhone: mở link này bằng Safari, bấm nút Chia sẻ rồi chọn \"Thêm vào MH chính\"."
    : "Android: mở link bằng Chrome, bấm ⋮ rồi chọn \"Cài đặt ứng dụng\" hoặc \"Thêm vào màn hình chính\". Máy Xiaomi/Redmi/POCO: vào Cài đặt > Ứng dụng > Chrome > Quyền khác, bật \"Lối tắt trên màn hình chính\", rồi thử lại.";
  showInstall(true);
}

boot();
