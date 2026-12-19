// Thư mục project trên máy (đặt bằng PROJECT_FILES_DIR, VD <thư mục máy chạy agent>\workspaces).
// Đặt tên giống hệt bridge_agent.project_dir để server, bridge và Dot cùng nhìn một chỗ.
// Server ghi vào đây: nhiem-vu/<task>.md (đề giao cho Dot), kiem-tra/<task>-lanN.md (báo cáo kiểm tra).
// Bản Cloudflare không có ổ đĩa: setFileSink() chuyển việc ghi cho máy chạy agent (xem hosts.sendFile).
import fs from "node:fs";
import path from "node:path";

let sink = null;
// fn(room, dirName, rel, content) — null để quay về ghi thẳng ổ đĩa.
export function setFileSink(fn) { sink = fn; }

// Tên thư mục của project (không kèm thư mục gốc). Python: re.sub(r"[^\w\-]+", "-", name).strip("-")[:40] or "project"
export function projectDirName(room) {
  if (room?.dirName) return room.dirName; // đã đổi tên project: giữ thư mục cũ
  const name = String(room?.name || "project").replace(/[^\p{L}\p{N}_-]+/gu, "-").replace(/^-+|-+$/g, "");
  return `${[...name].slice(0, 40).join("") || "project"}-${room?.id}`;
}

export function projectDirFor(room) {
  const root = process.env.PROJECT_FILES_DIR;
  if (!root || !room) return null;
  return path.join(root, projectDirName(room));
}

// Ghi file trong thư mục project; lỗi thì bỏ qua (không làm hỏng quy trình).
export function writeProjectFile(room, rel, content) {
  if (sink) {
    try { sink(room, projectDirName(room), rel, content); } catch (e) { console.error("gửi file project", e.message); }
    return projectDirFor(room) && path.join(projectDirFor(room), rel);
  }
  const dir = projectDirFor(room);
  if (!dir) return null;
  try {
    const file = path.join(dir, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content, "utf8");
    return file;
  } catch (e) {
    console.error("ghi file project", e.message);
    return null;
  }
}
