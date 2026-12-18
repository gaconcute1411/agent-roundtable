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

export async function demoRespond({ agent, lastHuman, lastSpeaker, round, signal }) {
  await new Promise((res, rej) => {
    const t = setTimeout(res, 700 + Math.random() * 900);
    signal?.addEventListener("abort", () => { clearTimeout(t); rej(new DOMException("aborted", "AbortError")); });
  });
  const style = STYLES[agent.persona] ? agent.persona : Object.keys(STYLES)[agent.seed % 3];
  const lines = STYLES[style];
  const tpl = lines[Math.min(round - 1, lines.length - 1)];
  const topic = (lastHuman || "ý tưởng này").slice(0, 60);
  return `(demo, vai ${style}) ` + tpl.replace("{topic}", topic).replace("{last}", lastSpeaker || "ý trước");
}
