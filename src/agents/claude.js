import Anthropic from "@anthropic-ai/sdk";

const clients = new Map(); // apiKey -> client (key "" = credentials from env / `ant auth login`)

function clientFor(apiKey) {
  const k = apiKey || "";
  if (!clients.has(k)) clients.set(k, k ? new Anthropic({ apiKey: k }) : new Anthropic());
  return clients.get(k);
}

// Gọi Claude để lấy câu trả lời cho một lượt nói.
export async function claudeRespond({ agent, system, transcript, instruction, signal }) {
  const client = clientFor(agent.apiKey);
  const params = {
    model: agent.model || "claude-opus-5-5",
    max_tokens: 16000,
    thinking: { type: "adaptive" },
    output_config: { effort: agent.effort || "low" },
    system,
    messages: [{ role: "user", content: `${transcript}\n\n---\n${instruction}` }],
  };
  // Fallback phía server khi một model từ chối (chỉ các model hỗ trợ).
  const supportsFallback = /^claude-(opus-5|fable-5|sonnet-5-5)/.test(params.model);
  const response = supportsFallback
    ? await client.beta.messages.create(
        { ...params, betas: ["server-side-fallback-2026-07-01"], fallbacks: "default" },
        { signal },
      )
    : await client.messages.create(params, { signal });

  if (response.stop_reason === "refusal") return "[PASS]";
  return response.content
    .filter((b) => b.type === "text")
    .map((b) => b.text)
    .join("\n")
    .trim();
}

export function describeClaudeError(err) {
  if (err instanceof Anthropic.AuthenticationError) return "API key không hợp lệ hoặc chưa đăng nhập";
  if (err instanceof Anthropic.RateLimitError) return "đang bị giới hạn tốc độ, thử lại sau";
  if (err instanceof Anthropic.APIStatusError) return `lỗi API ${err.status}: ${err.message}`;
  if (err instanceof Anthropic.APIConnectionError) return "không kết nối được tới Anthropic";
  return err?.message || String(err);
}
