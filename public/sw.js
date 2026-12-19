// Service worker tối giản: cho phép cài app, và mở được giao diện khi mạng chập chờn.
const CACHE = "roundtable-v18";
const SHELL = ["/", "/index.html", "/style.css", "/app.js", "/manifest.webmanifest", "/icon-192.png"];
self.addEventListener("install", (e) => { e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL))); self.skipWaiting(); });
self.addEventListener("activate", (e) => {
  e.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)))));
  self.clients.claim();
});
self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== "GET" || url.pathname.startsWith("/api/") || url.pathname === "/ws") return;
  // Ưu tiên mạng để luôn có bản mới nhất; mất mạng thì dùng bản đã lưu.
  // cache: "no-cache": luôn hỏi lại server (bản app vừa cập nhật hiện ngay, không kẹt bản cũ trong bộ nhớ trình duyệt).
  // (Yêu cầu mở trang - mode "navigate" - không gắn thêm tuỳ chọn được, nên gọi lại bằng địa chỉ.)
  const req = e.request.mode === "navigate" ? new Request(url.href, { cache: "no-cache", credentials: "same-origin" }) : new Request(e.request, { cache: "no-cache" });
  e.respondWith(fetch(req).then((r) => {
    const copy = r.clone();
    caches.open(CACHE).then((c) => c.put(e.request, copy));
    return r;
  }).catch(() => caches.match(e.request)));
});
