// Agent "demo" không cần API key: dùng để thử giao diện và luồng tranh luận.
const STYLES = {
  "ủng hộ": [
    "Mình thấy ý \"{topic}\" có tiềm năng. Điểm mạnh nhất là nó giải quyết đúng nhu cầu thật.",
    "Bổ sung cho {last}: nếu làm bản thử nhỏ trước thì rủi ro thấp mà học được nhiều.",
  ],
  "phản biện": [
    "Khoan đã, với \"{topic}\" mình lo về chi phí và ai sẽ duy trì nó lâu dài.",
    "Mình không đồng ý hoàn toàn với {last}. Cần số liệu trước khi kết luận.",
  ],
  "thực tế": [
    "Về triển khai \"{topic}\": chia 3 bước: thử nghiệm, đo kết quả, rồi mở rộng.",
    "Gộp ý của mọi người: làm bản nhỏ trong 2 tuần, đặt chỉ số đo rõ ràng, rồi hai bạn quyết.",
  ],
};

export async function demoRespond({ agent, lastHuman, lastSpeaker, round, signal, mode = "chat", task, workers = [] }) {
  await new Promise((res, rej) => {
    const t = setTimeout(res, 700 + Math.random() * 900);
    signal?.addEventListener("abort", () => { clearTimeout(t); rej(new DOMException("aborted", "AbortError")); });
  });
  // Các lượt của quy trình làm việc, để thử toàn bộ luồng mà không tốn hạn mức thật.
  const topic = (lastHuman || "ý tưởng").slice(0, 50);
  switch (mode) {
    case "plan":
      return `(demo) Kế hoạch: mỗi agent thực thi làm một phần nhỏ của "${topic}".\n` +
        workers.map((w) => `[TASK @${w}] Phần việc của ${w}\nViết 3 gạch đầu dòng cho "${topic}".\n[/TASK]`).join("\n");
    case "task": return `(demo) Đã làm xong "${task?.title}": 3 gạch đầu dòng mẫu.`;
    case "review": return "[DUYỆT] (demo) Đạt yêu cầu.";
    case "report": return `(demo) Báo cáo: các nhiệm vụ của "${topic}" đã xong. Mời Đức/Quyền góp ý.`;
    case "evaluate": return "(demo) Đánh giá: kết quả ổn, chưa cần làm thêm.";
    case "qa": return `(demo) Trả lời góp ý: phần của ${agent.name} có thể làm chi tiết hơn nếu cần.`;
    case "handoff": return `(demo) Bàn giao: ${agent.name} đã làm xong phần được giao.`;
  }
  const style = STYLES[agent.persona] ? agent.persona : Object.keys(STYLES)[agent.seed % 3];
  const lines = STYLES[style];
  const tpl = lines[Math.min(round - 1, lines.length - 1)];
  return `(demo, vai ${style}) ` + tpl.replace("{topic}", topic).replace("{last}", lastSpeaker || "ý trước");
}
