const MAX_CONTEXT_CHARACTERS = 1000;
const MAX_HISTORY_MESSAGES = 10;

export function messageSenderKey(message) {
  if (message?.sender_chat) {
    // Anonymous group admins share a group identity; don't imply they are one person.
    return message.sender_chat.type === "channel" && Number.isSafeInteger(message.sender_chat.id)
      ? `chat:${message.sender_chat.id}` : undefined;
  }
  return Number.isSafeInteger(message?.from?.id) ? `user:${message.from.id}` : undefined;
}

export function buildTranslationInput(text, reply, history = [], currentSender) {
  const speakers = new Map();
  const speaker = (sender) => {
    if (!sender) return "Unknown speaker";
    if (!speakers.has(sender)) speakers.set(sender, `Speaker ${speakers.size + 1}`);
    return speakers.get(sender);
  };
  const input = { message_to_translate: text, message_speaker: speaker(currentSender) };
  let remaining = MAX_CONTEXT_CHARACTERS;
  const replyText = typeof reply === "string" ? reply : reply?.text ?? reply?.caption;
  const replyId = typeof reply === "object" ? reply?.message_id : undefined;
  const replySender = messageSenderKey(reply) ?? history.find((message) => replyId !== undefined && message.id === replyId)?.sender;
  const duplicateKey = (sender, content) => JSON.stringify([sender ?? null, content.trim()]);
  const seen = new Set();
  if (typeof replyText === "string" && replyText.trim()) {
    const characters = Array.from(replyText);
    input.reply_context = characters.slice(0, remaining).join("");
    input.reply_speaker = speaker(replySender);
    input.reply_context_truncated = characters.length > remaining;
    remaining -= Array.from(input.reply_context).length;
    seen.add(duplicateKey(replySender, replyText));
  }
  const recent = [];
  let truncated = false;
  // Select newest first, then restore chronological order for the model.
  for (const message of history.slice(-MAX_HISTORY_MESSAGES).reverse()) {
    if ((replyId !== undefined && message.id === replyId) || typeof message.text !== "string"
      || !message.text.trim() || seen.has(duplicateKey(message.sender, message.text))) continue;
    seen.add(duplicateKey(message.sender, message.text));
    const characters = Array.from(message.text);
    if (!remaining) { truncated = true; continue; }
    recent.push({ sender: message.sender, text: characters.slice(0, remaining).join("") });
    if (characters.length > remaining) truncated = true;
    remaining -= Math.min(characters.length, remaining);
  }
  if (recent.length) input.recent_context = recent.reverse().map((message) => ({ speaker: speaker(message.sender), text: message.text }));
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
    const { id, text, sender } = await request.json();
    if (!Number.isSafeInteger(id) || id <= 0 || typeof text !== "string" || !text.trim()) {
      return new Response("Invalid history message", { status: 400 });
    }
    if (sender !== undefined && (typeof sender !== "string" || !/^(user|chat):-?\d+$/.test(sender))) {
      return new Response("Invalid history sender", { status: 400 });
    }
    const preceding = await this.storage.transaction(async (transaction) => {
      const stored = await transaction.get("messages") ?? [];
      const history = stored.filter((message) => message.id < id);
      const previous = stored.find((message) => message.id === id);
      const knownSender = sender ?? previous?.sender;
      const updated = [...stored.filter((message) => message.id !== id), { id, text, ...(knownSender ? { sender: knownSender } : {}) }]
        .sort((a, b) => a.id - b.id).slice(-MAX_HISTORY_MESSAGES);
      // No expiration or alarm: retention is bounded by message count only.
      await transaction.put("messages", updated);
      return history;
    });
    return Response.json(preceding);
  }
}
