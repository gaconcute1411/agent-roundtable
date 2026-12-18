// Giao diện web. Mọi nội dung từ người khác đều gắn bằng textContent (không dùng innerHTML).
const $ = (id) => document.getElementById(id);
const params = new URLSearchParams(location.search);
const STORE = "roundtable:";
let ws, state, roomId = params.get("room"), token;
const COLORS = ["#c2562f", "#2e7d6b", "#7a4fc2", "#b8860b", "#2b6cb0", "#b83280"];
const ownerColor = {};

function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
}

// ---------- sảnh ----------
$("myName").value = localStorage.getItem(STORE + "name") || "";
if (roomId && localStorage.getItem(STORE + roomId)) {
  token = localStorage.getItem(STORE + roomId);
  enterChat();
} else if (roomId && params.get("code")) {
  $("createBox").hidden = true;
  $("joinBox").hidden = false;
}

async function api(path, body) {
  const r = await fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const data = await r.json();
  if (!r.ok) throw new Error(data.error || "Lỗi");
  return data;
}

function needName() {
  const name = $("myName").value.trim();
  if (!name) { $("lobbyErr").textContent = "Hãy nhập tên của bạn."; return null; }
  localStorage.setItem(STORE + "name", name);
  return name;
}

$("createBtn").onclick = async () => {
  const name = needName(); if (!name) return;
  try {
    const r = await api("/api/rooms", { name, roomName: $("roomName").value });
    roomId = r.roomId; token = r.token;
    localStorage.setItem(STORE + roomId, token);
    history.replaceState(null, "", `?room=${roomId}`);
    enterChat();
  } catch (e) { $("lobbyErr").textContent = e.message; }
};

$("joinBtn").onclick = async () => {
  const name = needName(); if (!name) return;
  try {
    const r = await api(`/api/rooms/${roomId}/join`, { name, inviteCode: params.get("code") });
    token = r.token;
    localStorage.setItem(STORE + roomId, token);
    history.replaceState(null, "", `?room=${roomId}`);
    enterChat();
  } catch (e) { $("lobbyErr").textContent = e.message; }
};

// ---------- phòng chat ----------
function enterChat() {
  $("lobby").hidden = true;
  $("chat").hidden = false;
  $("exportLink").href = `/api/rooms/${roomId}/export?token=${encodeURIComponent(token)}`;
  connect();
}

function connect() {
  const proto = location.protocol === "https:" ? "wss" : "ws";
  ws = new WebSocket(`${proto}://${location.host}/ws?room=${roomId}&token=${encodeURIComponent(token)}`);
  ws.onmessage = (ev) => {
    const m = JSON.parse(ev.data);
    if (m.type === "history") { $("messages").replaceChildren(); m.messages.forEach(addMessage); }
    else if (m.type === "message") addMessage(m.msg);
    else if (m.type === "state") renderState(m.room);
    else if (m.type === "typing") $("typing").textContent = m.agentId ? `${m.name} đang suy nghĩ…` : "";
    else if (m.type === "error") addLocal("Lỗi: " + m.text);
    else if (m.type === "notice") addLocal(m.text);
    else if (m.type === "agentToken") showToken(m);
  };
  ws.onclose = (ev) => {
    if (ev.code === 4004 || ev.code === 4003) {
      localStorage.removeItem(STORE + roomId);
      addLocal("Phòng không còn tồn tại (server có thể đã khởi động lại). Hãy tạo phòng mới.");
      return;
    }
    $("typing").textContent = "Mất kết nối, đang thử lại…";
    setTimeout(connect, 2000);
  };
}

function colorFor(ownerName) {
  if (!ownerColor[ownerName]) ownerColor[ownerName] = COLORS[Object.keys(ownerColor).length % COLORS.length];
  return ownerColor[ownerName];
}

function addMessage(m) {
  const box = $("messages");
  const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 80;
  const d = el("div", `msg ${m.kind}`);
  if (m.kind === "system") d.textContent = m.text;
  else {
    const who = el("div", "who", m.authorName);
    who.append(el("small", null, m.kind === "agent" ? `agent của ${m.ownerName}` : "người chỉ huy"));
    const text = el("div", "text", m.text);
    if (m.kind === "agent") d.style.setProperty("--c", colorFor(m.ownerName));
    d.append(who, text);
  }
  box.append(d);
  if (atBottom) box.scrollTop = box.scrollHeight;
}

function addLocal(text) {
  const d = el("div", "msg notice");
  d.append(el("div", "text", text));
  $("messages").append(d);
  $("messages").scrollTop = $("messages").scrollHeight;
}

function renderState(room) {
  state = room;
  const isCmd = room.me?.role === "commander";
  $("roomTitle").textContent = room.name;
  document.title = room.name + " · Agent Roundtable";
  $("inviteBox").hidden = !isCmd || room.humans.filter((h) => h.role === "commander").length >= 2;
  if (room.invite) $("inviteLink").value = `${location.origin}/?room=${room.id}&code=${room.invite}`;
  $("addAgentBox").hidden = !isCmd;
  $("sayForm").hidden = !isCmd;
  $("roundsSel").value = String(room.settings.rounds);
  $("pauseBtn").textContent = room.settings.paused ? "Tiếp tục" : "Tạm dừng";
  $("pauseBtn").dataset.cmd = room.settings.paused ? "/resume" : "/pause";

  $("humanList").replaceChildren(...room.humans.map((h) => {
    const li = el("li");
    li.append(el("span", "dot" + (h.online ? " on" : "")), el("span", null, h.name + (h.id === room.me?.id ? " (bạn)" : "")),
      el("span", "tag" + (h.role === "commander" ? " cmd" : ""), h.role === "commander" ? "chỉ huy" : "người xem"));
    return li;
  }));

  $("agentList").replaceChildren(...room.agents.map((a) => {
    const li = el("li");
    const dot = el("span", "dot" + (a.connected && !a.muted ? " on" : ""));
    dot.style.background = a.connected && !a.muted ? colorFor(a.ownerName) : "";
    li.title = a.persona || "";
    li.append(dot, el("span", null, a.name), el("span", "tag", a.muted ? "tắt tiếng" : !a.connected ? "chưa kết nối" : `của ${a.ownerName}`));
    if (isCmd) {
      const mute = el("button", "small x", a.muted ? "bật" : "tắt");
      mute.onclick = () => say(`/${a.muted ? "unmute" : "mute"} ${a.name}`);
      const del = el("button", "small", "xoá");
      del.style.padding = "0 6px"; del.style.fontSize = "12px";
      del.onclick = () => ws.send(JSON.stringify({ type: "removeAgent", agentId: a.id }));
      li.append(mute, del);
    }
    return li;
  }));
}

function showToken(m) {
  const box = $("tokenBox");
  box.hidden = false;
  box.replaceChildren(
    el("div", null, `Agent ${m.name} cần chạy bridge để kết nối. Chạy lệnh sau (chỉ bạn thấy mã này):`),
    el("code", null, `python examples/bridge_agent.py --server ${location.origin} --room ${roomId} --token ${m.token} --engine claude`),
    el("div", null, "Đổi --engine claude thành codex, api, hoặc --cmd \"lệnh của bạn\" để dùng agent khác."),
  );
}

function say(text) {
  if (ws?.readyState === 1) ws.send(JSON.stringify({ type: "say", text }));
}

$("sayForm").onsubmit = (e) => {
  e.preventDefault();
  const t = $("sayInput").value.trim();
  if (!t) return;
  say(t);
  $("sayInput").value = "";
};
$("sayInput").addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); $("sayForm").requestSubmit(); }
});
document.querySelectorAll("[data-cmd]").forEach((b) => b.addEventListener("click", () => say(b.dataset.cmd)));
$("roundsSel").onchange = () => say(`/rounds ${$("roundsSel").value}`);
$("copyInvite").onclick = () => { navigator.clipboard.writeText($("inviteLink").value); $("copyInvite").textContent = "Đã chép"; };

const form = $("agentForm");
const syncType = () => form.querySelectorAll("[data-for]").forEach((d) => { d.hidden = d.dataset.for !== form.type.value; });
form.type.onchange = syncType; syncType();
form.onsubmit = (e) => {
  e.preventDefault();
  const agent = Object.fromEntries(new FormData(form));
  ws.send(JSON.stringify({ type: "addAgent", agent }));
  form.name.value = ""; form.persona.value = ""; form.apiKey.value = "";
};
