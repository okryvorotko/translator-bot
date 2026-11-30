const MAX_CONTEXT_CHARACTERS = 1000;
const MAX_HISTORY_MESSAGES = 10;

export function buildTranslationInput(text, reply, history = []) {
  const input = { message_to_translate: text };
  let remaining = MAX_CONTEXT_CHARACTERS;
  const replyText = typeof reply === "string" ? reply : reply?.text ?? reply?.caption;
  const replyId = typeof reply === "object" ? reply?.message_id : undefined;
  const seen = new Set();
  if (typeof replyText === "string" && replyText.trim()) {
    const characters = Array.from(replyText);
    input.reply_context = characters.slice(0, remaining).join("");
    input.reply_context_truncated = characters.length > remaining;
    remaining -= Array.from(input.reply_context).length;
    seen.add(replyText.trim());
  }
  const recent = [];
  let truncated = false;
  // Select newest first, then restore chronological order for the model.
  for (const message of history.slice(-MAX_HISTORY_MESSAGES).reverse()) {
    if ((replyId !== undefined && message.id === replyId) || typeof message.text !== "string"
      || !message.text.trim() || seen.has(message.text.trim())) continue;
    seen.add(message.text.trim());
    const characters = Array.from(message.text);
    if (!remaining) { truncated = true; continue; }
    recent.push(characters.slice(0, remaining).join(""));
    if (characters.length > remaining) truncated = true;
    remaining -= Math.min(characters.length, remaining);
  }
  if (recent.length) input.recent_context = recent.reverse();
  if (truncated) input.recent_context_truncated = true;
  return input;
}

// One object per owner/chat/topic. Transactions serialize overlapping arrivals.
export class ChatHistory {
  constructor(state) {
    this.storage = state.storage;
  }

  async fetch(request) {
    if (request.method !== "POST") return new Response("Method not allowed", { status: 405 });
    const { id, text } = await request.json();
    if (!Number.isSafeInteger(id) || id <= 0 || typeof text !== "string" || !text.trim()) {
      return new Response("Invalid history message", { status: 400 });
    }
    const preceding = await this.storage.transaction(async (transaction) => {
      const stored = await transaction.get("messages") ?? [];
      const history = stored.filter((message) => message.id < id);
      const updated = [...stored.filter((message) => message.id !== id), { id, text }]
        .sort((a, b) => a.id - b.id).slice(-MAX_HISTORY_MESSAGES);
      // No expiration or alarm: retention is bounded by message count only.
      await transaction.put("messages", updated);
      return history;
    });
    return Response.json(preceding);
  }
}
