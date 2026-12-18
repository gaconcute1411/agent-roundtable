// Giao diện web (máy tính + điện thoại). Nội dung từ người khác luôn gắn bằng textContent.
const $ = (id) => document.getElementById(id);
const COLORS = ["#c2562f", "#2e7d6b", "#7a4fc2", "#b8860b", "#2b6cb0", "#b83280"];
const ownerColor = {};
let ws, S = null, roomId = localStorage.getItem("rt:room"), retry = 1000;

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
      case "history": if (m.roomId === roomId) { $("messages").replaceChildren(); m.messages.forEach(addMessage); scrollDown(); } break;
      case "message": if (m.roomId === roomId) addMessage(m.msg); break;
      case "typing": if (m.roomId === roomId) $("typing").textContent = m.agentId ? `${m.name} đang suy nghĩ…` : ""; break;
      case "roomCreated": openRoom(m.roomId); break;
      case "agentCreated": showAgentHelp(m); break;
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
  roomId = id;
  ws.opened = id;
  localStorage.setItem("rt:room", id);
  $("messages").replaceChildren();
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
    who.append(el("small", null, m.kind === "agent" ? `agent của ${m.ownerName}` : "người chỉ huy"));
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
  $("meName").textContent = `${me.displayName} (${me.username})`;
  $("weakPw").hidden = !me.weakPassword;
  $("roomTitle").textContent = room?.name || "Chưa có phòng";
  document.title = (room?.name ? room.name + " · " : "") + "Agent Roundtable";
  $("exportLink").href = room ? `/api/rooms/${room.id}/export` : "#";

  $("roomList").replaceChildren(...S.rooms.map((r) => {
    const li = el("li", r.id === roomId ? "active" : "", r.name);
    li.onclick = () => openRoom(r.id);
    return li;
  }));

  $("humanList").replaceChildren(...S.users.map((u) => {
    const li = el("li");
    li.append(el("span", "dot" + (u.online ? " on" : "")), el("span", "grow", u.displayName + (u.username === me.username ? " (bạn)" : "")), el("span", "tag cmd", "chỉ huy"));
    return li;
  }));

  if (!room) return;
  $("roundsSel").value = String(room.settings.rounds);
  $("pauseBtn").textContent = room.settings.paused ? "Tiếp tục" : "Tạm dừng";
  $("pauseBtn").dataset.cmd = room.settings.paused ? "/resume" : "/pause";

  const inRoom = room.agentIds.map((id) => S.agents.find((a) => a.id === id)).filter(Boolean);
  const onlineCount = inRoom.filter((a) => a.online).length;
  $("roomSub").textContent = `${S.users.length} người · ${inRoom.length} agent (${onlineCount} đang kết nối)`;

  $("roomAgentList").replaceChildren(...(inRoom.length ? inRoom.map((a) => {
    const muted = room.muted.includes(a.id);
    const li = el("li");
    const dot = el("span", "dot" + (a.online && !muted ? " on" : ""));
    if (a.online && !muted) dot.style.background = colorFor(a.ownerName);
    li.title = a.persona || "";
    li.append(dot, el("span", "grow", a.name),
      el("span", "tag", muted ? "tắt tiếng" : a.online ? `của ${a.ownerName}` : "chưa kết nối"),
      button(muted ? "bật" : "tắt", "small", () => say(`/${muted ? "unmute" : "mute"} ${a.name}`)),
      button("mời ra", "small", () => send({ type: "remove", roomId, agentId: a.id })));
    return li;
  }) : [el("li", "muted", "Chưa có agent nào. Gọi agent của bạn ở mục bên dưới.")]));

  const mine = S.agents.filter((a) => a.owner === me.username);
  $("myAgentList").replaceChildren(...(mine.length ? mine.map((a) => {
    const li = el("li");
    li.append(el("span", "dot" + (a.online ? " on" : "")), el("span", "grow", a.name),
      el("span", "tag", a.kind === "bridge" ? (a.online ? "đã đăng nhập" : `đăng nhập: ${a.username}`) : a.kind === "claude" ? a.model : "demo"));
    if (!room.agentIds.includes(a.id)) li.append(button("gọi vào phòng", "small", () => send({ type: "invite", roomId, agentId: a.id })));
    li.append(button("xoá", "small", () => { if (confirm(`Xoá hẳn agent ${a.name}?`)) send({ type: "deleteAgent", agentId: a.id }); }));
    return li;
  }) : [el("li", "muted", "Bạn chưa tạo agent nào.")]));
}

function showAgentHelp(m) {
  const box = $("agentHelp");
  box.hidden = false;
  if (m.kind !== "bridge") { box.replaceChildren(el("div", null, `Đã tạo agent ${m.name}.`)); return; }
  box.replaceChildren(
    el("div", null, `Đã tạo tài khoản agent ${m.name} (tên đăng nhập: ${m.username}). Để agent đăng nhập, chạy trên máy có Claude Code:`),
    el("code", null, `python examples/bridge_agent.py --server ${location.origin} --user ${m.username} --engine claude`),
    el("div", "muted small-text", "Trên Windows dùng python thay cho python3 nếu cần. Bridge sẽ hỏi mật khẩu của agent. Đổi --engine claude thành codex, api, hoặc dùng --cmd \"lệnh\" cho agent khác."),
  );
}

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
  send({ type: "createRoom", name: e.target.name.value });
  e.target.reset();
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
