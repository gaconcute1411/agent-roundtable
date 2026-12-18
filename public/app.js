// Giao diện web (máy tính + điện thoại). Nội dung từ người khác luôn gắn bằng textContent.
const $ = (id) => document.getElementById(id);
const COLORS = ["#c2562f", "#2e7d6b", "#7a4fc2", "#b8860b", "#2b6cb0", "#b83280"];
const ownerColor = {};
let ws, S = null, roomId = localStorage.getItem("rt:room"), retry = 1000;
let thread = "main", cache = []; // tin nhắn của project đang mở (cả 2 luồng)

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
  sock.onopen = () => { retry = 1000; $("typing").textContent = ""; };
  sock.onmessage = (ev) => {
    const m = JSON.parse(ev.data);
    switch (m.type) {
      case "state": S = m.state; ensureRoom(); render(); break;
      case "history": if (m.roomId === roomId) { cache = m.messages; redraw(); } break;
      case "message": if (m.roomId === roomId) { cache.push(m.msg); if (threadOf(m.msg) === thread) addMessage(m.msg); else markUnread(); } break;
      case "typing": if (m.roomId === roomId) $("typing").textContent = m.agentId ? `${m.name} đang suy nghĩ…` : ""; break;
      case "roomCreated": openRoom(m.roomId); break;
      case "agentCreated": showAgentHelp(m); break;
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
  cache.filter((m) => threadOf(m) === thread).forEach(addMessage);
  scrollDown();
}
function markUnread() {
  const other = document.querySelector(`.tab:not(.active)`);
  other?.classList.add("unread");
}
function setThread(t) {
  thread = t;
  document.querySelectorAll(".tab").forEach((b) => { b.classList.toggle("active", b.dataset.thread === t); if (b.dataset.thread === t) b.classList.remove("unread"); });
  $("taskList").hidden = t !== "work";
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
    who.append(el("small", null, m.kind === "agent" ? `agent · ${m.ownerName}` : "người chỉ huy"));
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
    li.append(el("span", "grow", r.name), el("span", "tag", r.phaseName));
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
    li.append(el("span", "dot" + (u.online ? " on" : "")), el("span", "grow", u.displayName + (u.username === me.username ? " (bạn)" : "")), el("span", "tag cmd", "chỉ huy"));
    return li;
  }));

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

function renderAllAgents(room) {
  $("allAgentList").replaceChildren(...(S.agents.length ? S.agents.map((a) => {
    const li = el("li", "agent-row");
    const top = el("div", "row grow-row");
    top.append(el("span", "dot" + (a.online ? " on" : "")), el("span", "grow", a.name),
      el("span", "tag" + (a.role === "leader" || a.role === "vice" ? " lead" : ""), a.roleName), usageBar(a));
    const sub = el("div", "muted small-text",
      `${a.ownerName}${a.model ? " · " + a.model : ""} · ${a.kind === "bridge" ? (a.online ? `đã đăng nhập${a.email ? " · " + a.email : ""}${a.hostName ? " · máy " + a.hostName : ""}` : a.hostId ? `chờ máy "${a.hostName}" kết nối` : "chưa đăng nhập") : a.kind}` +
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
      if (room.debateRounds >= room.debateNeeded) acts.push(...leaderPicker("assign", "Phân việc"));
      else acts.push(el("span", "muted small-text", "Nhắn ý tưởng để các agent phản biện."));
      break;
    case "working":
      text += ` · chu kỳ ${room.cycle} · ${done}/${tasks.length} nhiệm vụ xong`;
      acts.push(room.settings.paused ? button("Tiếp tục", "small primary", () => say("/resume")) : button("Dừng", "small danger", () => say("/stop")),
        button("Báo cáo ngay", "small", () => { if (confirm("Huỷ các nhiệm vụ chưa xong và bắt trưởng nhóm báo cáo luôn?")) say("/report"); }));
      break;
    case "review":
      text += ` · chu kỳ ${room.cycle}`;
      acts.push(...leaderPicker("evaluate", "Đánh giá & cải thiện"), button("Chủ đề mới", "small", () => say("/discuss")));
      break;
    default:
      acts.push(button("Dừng", "small danger", () => say("/stop")));
  }
  $("phaseText").textContent = text;
  $("phaseBar").dataset.phase = room.phase;
  $("phaseActions").replaceChildren(...acts);

  $("workBadge").hidden = !tasks.length;
  $("workBadge").textContent = `${done}/${tasks.length}`;
  $("taskList").replaceChildren(...(tasks.length ? tasks.map((t, i) => {
    const li = el("li", "task " + t.status);
    li.append(el("span", "grow", `#${i + 1} ${t.title}`), el("span", "tag", byId[t.agentId]?.name || "?"),
      el("span", "chip", t.statusName + (t.revisions ? ` · sửa ${t.revisions}` : "")));
    return li;
  }) : [el("li", "muted", "Chưa có nhiệm vụ. Sau 3 đợt phản biện, gọi trưởng nhóm phân việc.")]));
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

// ---------- máy chạy agent ----------
const ENGINE_NAMES = { claude: "Claude Code (claude)", codex: "Codex (ChatGPT)", gemini: "Gemini CLI", antigravity: "Antigravity CLI (agy, Gemini Pro)" };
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
  const engines = host ? host.engines : [];
  f.engine.replaceChildren(...engines.map((e) => { const o = el("option", null, ENGINE_NAMES[e] || e); o.value = e; return o; }));
  f.engine.value = engines.includes(prevEngine) && !fresh ? prevEngine : engines.includes(a.engine) ? a.engine : engines[0] || "";
  const noHost = !hosts.length ? "Bạn chưa có máy chạy agent nào đang bật. Bấm \"+ Ghép máy\" ở menu, chạy lệnh trên máy tính có cài CLI của AI, rồi quay lại đây."
    : !engines.length ? "Máy này chưa cài CLI nào (claude, codex, gemini, agy)." : "";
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
$("sayInput").addEventListener("keydown", (e) => {
  // Máy tính: Enter để gửi, Shift+Enter xuống dòng. Điện thoại: dùng nút Gửi.
  if (e.key === "Enter" && !e.shiftKey && !e.isComposing && !matchMedia("(pointer: coarse)").matches) { e.preventDefault(); $("sayForm").requestSubmit(); }
});
document.querySelectorAll("[data-cmd]").forEach((b) => b.addEventListener("click", () => say(b.dataset.cmd)));
$("roundsSel").onchange = () => say(`/rounds ${$("roundsSel").value}`);
$("menuBtn").onclick = () => $("app").classList.toggle("menu-open");
$("scrim").onclick = () => $("app").classList.remove("menu-open");
$("pwBtn").onclick = () => { $("pwForm").hidden = !$("pwForm").hidden; };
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
