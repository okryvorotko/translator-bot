import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import worker, { containsThai, splitMessage, handleUpdate, translateWithAI } from "../src/worker.js";
import { historyNamespace } from "./history-fixture.js";

test("detects Thai characters", () => {
  assert.equal(containsThai("สวัสดีครับ"), true);
  assert.equal(containsThai("Hello world"), false);
  assert.equal(containsThai("Hello สวัสดี"), true);
});

test("splits messages without breaking Unicode code points", () => {
  assert.deepEqual(splitMessage("abcdef", 4), ["abcd", "ef"]);
  assert.deepEqual(splitMessage("😀😀😀", 2), ["😀😀", "😀"]);
});

const { privateKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
});
const credentials = Buffer.from(JSON.stringify({
  client_email: "test@example.com", private_key: privateKey, token_uri: "https://oauth.example/token",
})).toString("base64");

function setup(t, { googleFails = false, aiFails = false, aiText = "AI translation", googleText = "Google translation" } = {}) {
  const calls = [];
  const mappings = new Map();
  const metadata = new Map();
  const env = {
    TELEGRAM_BOT_TOKEN: "test-token",
    TELEGRAM_WEBHOOK_SECRET: "test-secret",
    GOOGLE_SERVICE_ACCOUNT_CREDENTIALS_BASE64: credentials,
    GEMINI_API_KEY: "test-key",
    OWNER_USER_ID: "7",
    CHAT_HISTORY: historyNamespace(),
    MESSAGE_MAPPINGS: {
      async get(key) { return JSON.parse(mappings.get(key) ?? "null"); },
      async put(key, value, options) { mappings.set(key, value); metadata.set(key, options?.metadata); },
      async delete(key) { mappings.delete(key); metadata.delete(key); },
      async list({ prefix }) {
        return { list_complete: true, keys: [...mappings.keys()].filter((key) => key.startsWith(prefix)).map((name) => ({ name, metadata: metadata.get(name) })) };
      },
    },
  };
  t.mock.method(console, "error", () => {});
  t.mock.method(globalThis, "fetch", async (url, options = {}) => {
    const body = url.includes("oauth.example") || !options.body ? null : JSON.parse(options.body);
    calls.push({ url, body, options });
    if (url.includes("oauth.example")) return Response.json({ access_token: "test-access", expires_in: 3600 });
    if (url.includes("translation.googleapis.com")) {
      return googleFails ? Response.json({ error: { message: "unavailable" } }, { status: 503 })
        : Response.json({ data: { translations: [{ translatedText: googleText }] } });
    }
    if (url.includes("generativelanguage.googleapis.com")) {
      return aiFails ? Response.json({}, { status: 429 }) : Response.json({
        candidates: [{ finishReason: "STOP", content: { parts: [{ text: aiText }] } }],
      });
    }
    if (url.endsWith("/sendMessage")) return Response.json({ ok: true, result: { message_id: calls.length + 100 } });
    if (url.endsWith("/deleteMessage")) return Response.json({ ok: true, result: true });
    if (url.endsWith("/getMe")) return Response.json({ ok: true, result: { username: "translator_test_bot" } });
    throw new Error(`Unexpected URL: ${url}`);
  });
  return { env, calls, mappings, sent: () => calls.filter((call) => call.url.endsWith("/sendMessage")) };
}

function update(text = "Hello") {
  return { update_id: 1, message: { message_id: 42, chat: { id: 7, type: "private" }, from: { id: 7, is_bot: false }, text } };
}

function groupUpdate(text = "Hello", senderId = 7) {
  const incoming = update(text);
  incoming.message.chat = { id: -10042, type: "supergroup", title: "Test group" };
  incoming.message.from.id = senderId;
  return incoming;
}

test("existing translation mappings never authorize a group, even for the owner", async (t) => {
  const { env, calls, mappings } = setup(t);
  mappings.set("-10042:42", "[123]");
  await handleUpdate(groupUpdate(), env);
  await handleUpdate({ edited_message: groupUpdate().message }, env);
  assert.equal(calls.length, 0);
});

test("only the configured owner can enable a group; all members can then translate", async (t) => {
  const { env, calls, mappings, sent } = setup(t);
  await handleUpdate(groupUpdate("/enable", 8), env);
  assert.equal(calls.length, 0);
  assert.equal(mappings.has("approved-chat:7:-10042"), false);
  await handleUpdate(groupUpdate("/enable"), env);
  assert.equal(JSON.parse(mappings.get("approved-chat:7:-10042")).enabled, true);
  assert.match(sent()[0].body.text, /enabled for everyone/);
  assert.equal(calls.some((call) => call.url.includes("googleapis.com")), false);
  await handleUpdate(groupUpdate("Hello", 8), env);
  assert.equal(sent().length, 2);
});

test("non-owner commands cannot disable approved groups or reveal the group list", async (t) => {
  const { env, mappings, calls } = setup(t);
  mappings.set("approved-chat:7:-10042", '{"enabled":true}');
  for (const text of ["/disable", "/groups", "/status", "/help"]) await handleUpdate(groupUpdate(text, 8), env);
  assert.equal(calls.length, 0);
  assert.ok(mappings.has("approved-chat:7:-10042"));
});

test("owner can disable a group and subsequent edits and messages spend no API quota", async (t) => {
  const { env, mappings, calls } = setup(t);
  mappings.set("approved-chat:7:-10042", '{"enabled":true}');
  await handleUpdate(groupUpdate("/disable"), env);
  const count = calls.length;
  await handleUpdate(groupUpdate(), env);
  await handleUpdate({ edited_message: groupUpdate().message }, env);
  assert.equal(calls.length, count);
  assert.equal(mappings.has("approved-chat:7:-10042"), false);
});

test("private translations are owner-only and group approvals do not authorize other private chats", async (t) => {
  const { env, calls, mappings } = setup(t);
  const incoming = update();
  incoming.message.chat.id = incoming.message.from.id = 8;
  mappings.set("approved-chat:7:8", '{"enabled":true}');
  await handleUpdate(incoming, env);
  assert.equal(calls.length, 0);
});

test("missing or malformed owner configuration blocks every translation and approval", async (t) => {
  const { env, calls, mappings } = setup(t);
  mappings.set("approved-chat:7:-10042", '{"enabled":true}');
  for (const ownerId of [undefined, "", "0", "-7", "abc", "7,8", "9007199254740992"]) {
    env.OWNER_USER_ID = ownerId;
    await handleUpdate(update(), env);
    await handleUpdate(groupUpdate(), env);
    await handleUpdate(groupUpdate("/enable"), env);
  }
  assert.equal(calls.length, 0);
});

test("whoami works privately without owner setup but never claims ownership", async (t) => {
  const { env, calls, mappings, sent } = setup(t);
  delete env.OWNER_USER_ID;
  await handleUpdate(update("/whoami"), env);
  assert.equal(sent()[0].body.text, "Your Telegram user ID: 7");
  await handleUpdate(groupUpdate("/whoami"), env);
  await handleUpdate(groupUpdate("/enable"), env);
  assert.equal(calls.length, 1);
  assert.equal(mappings.size, 0);
});

test("quota is owner-only, private-only, and reports missing configuration without translation calls", async (t) => {
  const { env, calls, sent } = setup(t);
  const outsider = update("/quota");
  outsider.message.from.id = outsider.message.chat.id = 8;
  await handleUpdate(outsider, env);
  assert.equal(calls.length, 0);
  await handleUpdate(groupUpdate("/quota"), env);
  assert.equal(sent().at(-1).body.text, "Send /quota in your private chat with the bot.");
  await handleUpdate(update("/quota"), env);
  assert.equal(sent().at(-1).body.text, "Daily limit: unknown requests\nUsed today: unknown\nEstimated remaining: unknown\n\nPer-minute token limit: unknown\nEstimated per-minute tokens remaining: unknown");
  assert.equal(calls.every((call) => call.url.endsWith("/sendMessage")), true);
});

test("quota reads monitoring metrics with its own OAuth scope and reports estimated remaining", async (t) => {
  const { env, sent, calls } = setup(t);
  env.GEMINI_PROJECT_ID = "gemini-project";
  const originalFetch = globalThis.fetch;
  const scopes = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    if (url.includes("oauth.example")) {
      const assertion = options.body.get("assertion");
      scopes.push(JSON.parse(Buffer.from(assertion.split(".")[1], "base64url").toString()).scope);
    }
    if (url.includes("monitoring.googleapis.com")) {
      const filter = new URL(url).searchParams.get("filter");
      const isLimit = filter.includes('/limit"');
      if (filter.includes("input_token_count")) return Response.json({ timeSeries: [
        { metric: { labels: { limit_name: "GenerateContentInputTokensPerModelPerMinute-FreeTier" } }, metricKind: isLimit ? "GAUGE" : "DELTA",
          points: [{ value: { int64Value: isLimit ? "250000" : "634" }, interval: { endTime: new Date().toISOString() } }] },
        { metric: { labels: { limit_name: "GenerateContentInputTokensPerModelPerDay-FreeTier" } }, metricKind: isLimit ? "GAUGE" : "DELTA",
          points: [{ value: { int64Value: isLimit ? "9223372036854775807" : "1500" }, interval: { endTime: new Date().toISOString() } }] },
      ] });
      return Response.json({ timeSeries: [{
        metric: { labels: { limit_name: "GenerateRequestsPerDayPerProjectPerModel-FreeTier" } },
        metricKind: isLimit ? "GAUGE" : "DELTA",
        points: [{ value: { int64Value: isLimit ? "500" : "75" }, interval: { endTime: new Date().toISOString() } }],
      }] });
    }
    return originalFetch(url, options);
  });
  await handleUpdate(update("/quota"), env);
  assert.ok(scopes.includes("https://www.googleapis.com/auth/monitoring.read"));
  assert.equal(sent()[0].body.text, "Daily limit: 500 requests\nUsed today: 75\nEstimated remaining: 425\n\nPer-minute token limit: 250,000\nEstimated per-minute tokens remaining: 249,366");
  assert.equal(calls.some((call) => call.url.includes("translation.googleapis.com") || call.url.includes("generativelanguage.googleapis.com")), false);
});

for (const unavailable of ["requests", "tokens"]) {
  test(`compact quota preserves available values when ${unavailable} metrics fail`, async (t) => {
    const { env, sent } = setup(t);
    env.GEMINI_PROJECT_ID = "gemini-project";
    const originalFetch = globalThis.fetch;
    t.mock.method(globalThis, "fetch", async (url, options) => {
      if (!url.includes("monitoring.googleapis.com")) return originalFetch(url, options);
      const filter = new URL(url).searchParams.get("filter");
      const isTokens = filter.includes("input_token_count");
      if (isTokens === (unavailable === "tokens")) return Response.json({}, { status: 403 });
      const isLimit = filter.includes('/limit"');
      return Response.json({ timeSeries: [{
        metric: { labels: { limit_name: isTokens ? "GenerateContentInputTokensPerModelPerMinute-FreeTier" : "GenerateRequestsPerDayPerProjectPerModel-FreeTier" } },
        metricKind: isLimit ? "GAUGE" : "DELTA",
        points: [{ value: { int64Value: isLimit ? (isTokens ? "250000" : "500") : "100" }, interval: { endTime: new Date().toISOString() } }],
      }] });
    });
    await handleUpdate(update("/quota"), env);
    assert.equal(sent().length, 1);
    assert.equal(sent()[0].body.text, unavailable === "tokens"
      ? "Daily limit: 500 requests\nUsed today: 100\nEstimated remaining: 400\n\nPer-minute token limit: unknown\nEstimated per-minute tokens remaining: unknown"
      : "Daily limit: unknown requests\nUsed today: unknown\nEstimated remaining: unknown\n\nPer-minute token limit: 250,000\nEstimated per-minute tokens remaining: 249,900");
  });
}

test("anonymous, forwarded, edited, or bot-sent commands cannot approve a group", async (t) => {
  const { env, calls, mappings } = setup(t);
  const anonymous = groupUpdate("/enable");
  anonymous.message.sender_chat = anonymous.message.chat;
  const forwarded = groupUpdate("/enable");
  forwarded.message.forward_origin = { type: "user" };
  const viaBot = groupUpdate("/enable");
  viaBot.message.via_bot = { id: 99 };
  const fromBot = groupUpdate("/enable");
  fromBot.message.from.is_bot = true;
  for (const incoming of [anonymous, forwarded, viaBot, fromBot, { edited_message: groupUpdate("/enable").message }]) await handleUpdate(incoming, env);
  assert.equal(calls.length, 0);
  assert.equal(mappings.has("approved-chat:7:-10042"), false);
});

test("commands addressed to a different bot are ignored", async (t) => {
  const { env, mappings, sent } = setup(t);
  await handleUpdate(groupUpdate("/enable@another_bot"), env);
  assert.equal(mappings.has("approved-chat:7:-10042"), false);
  assert.equal(sent().length, 0);
  await handleUpdate(groupUpdate("/enable@translator_test_bot"), env);
  assert.ok(mappings.has("approved-chat:7:-10042"));
});

test("owner can privately list and revoke group approvals", async (t) => {
  const { env, mappings, sent } = setup(t);
  await handleUpdate(groupUpdate("/enable"), env);
  await handleUpdate(update("/groups"), env);
  assert.equal(sent()[1].body.text, "[Approved] Test group: -10042");
  await handleUpdate(update("/disable -10042"), env);
  assert.equal(mappings.has("approved-chat:7:-10042"), false);
  await handleUpdate(update("/groups"), env);
  assert.equal(sent().at(-1).body.text, "[Not approved] Test group: -10042");
});

test("unapproved groups are discovered from non-text messages without translator calls", async (t) => {
  const { env, calls, mappings, sent } = setup(t);
  const incoming = groupUpdate("Hello", 8);
  delete incoming.message.text;
  incoming.message.photo = [{}];
  await handleUpdate(incoming, env);
  assert.equal(calls.length, 0);
  assert.equal(mappings.has("approved-chat:7:-10042"), false);
  assert.ok(mappings.has("known-group:7:-10042"));
  await handleUpdate(update("/groups"), env);
  assert.equal(sent()[0].body.text, "[Not approved] Test group: -10042");
});

test("membership updates discover groups and list removed and re-added groups as unapproved", async (t) => {
  const { env, sent } = setup(t);
  const membership = (status) => ({ my_chat_member: { chat: groupUpdate().message.chat, new_chat_member: { status } } });
  await handleUpdate(membership("member"), env);
  await handleUpdate(update("/groups"), env);
  assert.match(sent().at(-1).body.text, /\[Not approved\]/);
  await handleUpdate(groupUpdate("/enable"), env);
  await handleUpdate(membership("left"), env);
  await handleUpdate(update("/groups"), env);
  assert.equal(sent().at(-1).body.text, "[Removed] Test group: -10042");
  await handleUpdate(membership("member"), env);
  await handleUpdate(update("/groups"), env);
  assert.match(sent().at(-1).body.text, /\[Not approved\]/);
});

test("group discovery avoids repeated writes and updates renamed groups", async (t) => {
  const { env, sent } = setup(t);
  const put = t.mock.method(env.MESSAGE_MAPPINGS, "put");
  await handleUpdate(groupUpdate("Hello", 8), env);
  await handleUpdate(groupUpdate("Hello again", 8), env);
  assert.equal(put.mock.callCount(), 1);
  const renamed = groupUpdate("Hello", 8);
  renamed.message.chat.title = "New title";
  await handleUpdate(renamed, env);
  assert.equal(put.mock.callCount(), 2);
  await handleUpdate(update("/groups"), env);
  assert.equal(sent().at(-1).body.text, "[Not approved] New title: -10042");
});

test("groups merges old approvals with discovered groups across KV pages without duplicates", async (t) => {
  const { env, sent } = setup(t);
  await env.MESSAGE_MAPPINGS.put("approved-chat:7:-1", '{"enabled":true}', { metadata: { title: "Old group" } });
  await env.MESSAGE_MAPPINGS.put("known-group:7:-2", '{}', { metadata: { title: "New group", presence: "present" } });
  await env.MESSAGE_MAPPINGS.put("known-group:7:-1", '{}', { metadata: { title: "Updated title", presence: "present" } });
  const originalList = env.MESSAGE_MAPPINGS.list;
  t.mock.method(env.MESSAGE_MAPPINGS, "list", async ({ prefix, cursor }) => {
    const all = await originalList({ prefix });
    const offset = Number(cursor ?? 0);
    const complete = offset + 1 >= all.keys.length;
    return { keys: all.keys.slice(offset, offset + 1), list_complete: complete, cursor: complete ? undefined : String(offset + 1) };
  });
  await handleUpdate(update("/groups"), env);
  assert.equal(sent()[0].body.text, "[Approved] Updated title: -1\n[Not approved] New group: -2");
});

test("group registry remains private and does not reveal other owners' groups", async (t) => {
  const { env, sent, mappings } = setup(t);
  mappings.set("known-group:8:-1", '{"title":"Other owner group"}');
  await handleUpdate(groupUpdate("Hello", 8), env);
  const nonOwner = update("/groups");
  nonOwner.message.from.id = nonOwner.message.chat.id = 8;
  await handleUpdate(nonOwner, env);
  assert.equal(sent().length, 0);
  await handleUpdate(groupUpdate("/groups"), env);
  assert.equal(sent().at(-1).body.text, "Send /groups in your private chat with the bot.");
  await handleUpdate(update("/groups"), env);
  assert.equal(sent().at(-1).body.text, "[Not approved] Test group: -10042");
});

test("owner status shows disabled until explicitly enabled and approvals are scoped to the owner", async (t) => {
  const { env, sent } = setup(t);
  await handleUpdate(groupUpdate("/status"), env);
  assert.match(sent().at(-1).body.text, /disabled/);
  await handleUpdate(groupUpdate("/enable"), env);
  await handleUpdate(groupUpdate("/status"), env);
  assert.match(sent().at(-1).body.text, /enabled/);
  env.OWNER_USER_ID = "8";
  await handleUpdate(groupUpdate("/status", 8), env);
  assert.match(sent().at(-1).body.text, /disabled/);
});

test("removal revokes approval and re-adding the bot does not approve it", async (t) => {
  const { env, mappings, calls } = setup(t);
  for (const status of ["left", "kicked"]) {
    mappings.set("approved-chat:7:-10042", '{"enabled":true}');
    await handleUpdate({ my_chat_member: { chat: groupUpdate().message.chat, new_chat_member: { status } } }, env);
    assert.equal(mappings.has("approved-chat:7:-10042"), false);
  }
  await handleUpdate({ my_chat_member: { chat: groupUpdate().message.chat, new_chat_member: { status: "member" } } }, env);
  await handleUpdate(groupUpdate(), env);
  assert.equal(calls.length, 0);
});

test("Telegram migration moves existing approval but never approves an unapproved group", async (t) => {
  const { env, mappings } = setup(t);
  mappings.set("approved-chat:7:-42", '{"enabled":true}');
  const incoming = groupUpdate();
  delete incoming.message.text;
  incoming.message.chat = { id: -42, type: "group", title: "Migrating group" };
  incoming.message.migrate_to_chat_id = -10042;
  await handleUpdate(incoming, env);
  assert.equal(mappings.has("approved-chat:7:-42"), false);
  assert.equal(JSON.parse(mappings.get("approved-chat:7:-10042")).enabled, true);
  incoming.message.chat.id = -43;
  incoming.message.migrate_to_chat_id = -10043;
  await handleUpdate(incoming, env);
  assert.equal(mappings.has("approved-chat:7:-10043"), false);
});

test("sends AI then Google in one reply, with matching translation direction", async (t) => {
  const { env, calls, mappings, sent } = setup(t);
  await handleUpdate(update("สวัสดี"), env);
  assert.deepEqual(sent().map((call) => call.body.text), ["AI:\nAI translation\n\nGoogle:\nGoogle translation"]);
  assert.ok(sent().every((call) => call.body.reply_parameters.message_id === 42));
  assert.equal(calls.find((call) => call.url.includes("translation.googleapis.com")).body.target, "en");
  const ai = calls.find((call) => call.url.includes("generativelanguage.googleapis.com"));
  assert.match(ai.body.systemInstruction.parts[0].text, /into English/);
  assert.deepEqual(JSON.parse(ai.body.contents[0].parts[0].text), { message_to_translate: "สวัสดี", message_speaker: "Speaker 1" });
  assert.equal(ai.options.headers["x-goog-api-key"], "test-key");
  assert.equal(ai.url, "https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent");
  assert.equal(ai.body.generationConfig.maxOutputTokens, 8192);
  assert.deepEqual(JSON.parse(mappings.get("7:42")), sent().map((call) => call.body && calls.indexOf(call) + 101));
});

test("translates English to Thai and allows a configured AI model", async (t) => {
  const { env, calls } = setup(t);
  env.GEMINI_MODEL = "custom-model";
  await handleUpdate(update(), env);
  assert.equal(calls.find((call) => call.url.includes("translation.googleapis.com")).body.target, "th");
  const ai = calls.find((call) => call.url.includes("generativelanguage.googleapis.com"));
  assert.match(ai.body.systemInstruction.parts[0].text, /into Thai/);
  assert.match(ai.url, /\/models\/custom-model:generateContent$/);
});

test("reply context goes only to Gemini in a single request, without parent metadata or nested history", async (t) => {
  const { env, calls } = setup(t);
  const incoming = update("เฉพาะคนค่ะ");
  incoming.message.reply_to_message = {
    text: "Do you mean everyone, or only certain people?",
    from: { first_name: "Private name" },
    reply_to_message: { text: "Older conversation" },
  };
  await handleUpdate(incoming, env);
  const aiCalls = calls.filter((call) => call.url.includes("generativelanguage.googleapis.com"));
  assert.equal(aiCalls.length, 1);
  assert.deepEqual(JSON.parse(aiCalls[0].body.contents[0].parts[0].text), {
    message_to_translate: "เฉพาะคนค่ะ",
    message_speaker: "Speaker 1",
    reply_speaker: "Unknown speaker",
    reply_context: incoming.message.reply_to_message.text,
    reply_context_truncated: false,
  });
  assert.deepEqual(calls.find((call) => call.url.includes("translation.googleapis.com")).body,
    { q: "เฉพาะคนค่ะ", target: "en", format: "text" });
});

test("edited replies use caption context when the parent has no text", async (t) => {
  const { env, calls } = setup(t);
  const incoming = update("Yes");
  incoming.message.reply_to_message = { caption: "Is this your bag?" };
  await handleUpdate({ update_id: 2, edited_message: incoming.message }, env);
  const ai = calls.find((call) => call.url.includes("generativelanguage.googleapis.com"));
  assert.equal(JSON.parse(ai.body.contents[0].parts[0].text).reply_context, "Is this your bag?");
});

test("reply context is bounded without splitting Unicode characters or changing the current message", async (t) => {
  const { env, calls } = setup(t);
  const parent = '😀"\n'.repeat(1000);
  await translateWithAI("Current message", "en", env, parent);
  const input = JSON.parse(calls[0].body.contents[0].parts[0].text);
  assert.equal(input.reply_context, Array.from(parent).slice(0, 1000).join(""));
  assert.equal(Array.from(input.reply_context).length, 1000);
  assert.equal(input.reply_context_truncated, true);
  assert.equal(input.message_to_translate, "Current message");
});

test("non-text reply targets add no context", async (t) => {
  const { env, calls } = setup(t);
  const incoming = update();
  incoming.message.reply_to_message = { photo: [{}] };
  await handleUpdate(incoming, env);
  const ai = calls.find((call) => call.url.includes("generativelanguage.googleapis.com"));
  assert.deepEqual(JSON.parse(ai.body.contents[0].parts[0].text), { message_to_translate: "Hello", message_speaker: "Speaker 1" });
});

test("preceding history is stored only after authorization and isolated by chat and topic", async (t) => {
  const { env, calls } = setup(t);
  await handleUpdate(groupUpdate("unapproved", 8), env);
  const outsider = update("private outsider");
  outsider.message.chat.id = outsider.message.from.id = 8;
  await handleUpdate(outsider, env);
  assert.equal(env.CHAT_HISTORY.records.size, 0);
  const first = update("first private message");
  first.message.message_id = 1;
  await handleUpdate(first, env);
  const second = update("next private message");
  second.message.message_id = 2;
  await handleUpdate(second, env);
  let ai = calls.filter((call) => call.url.includes("generativelanguage.googleapis.com")).at(-1);
  assert.deepEqual(JSON.parse(ai.body.contents[0].parts[0].text).recent_context, [{ speaker: "Speaker 1", text: "first private message" }]);
  await handleUpdate(groupUpdate("/enable"), env);
  for (const [topic, messageId, text] of [[10, 3, "topic ten"], [20, 4, "topic twenty"], [10, 5, "topic ten again"]]) {
    const incoming = groupUpdate(text, 8);
    incoming.message.message_thread_id = topic;
    incoming.message.message_id = messageId;
    await handleUpdate(incoming, env);
    ai = calls.filter((call) => call.url.includes("generativelanguage.googleapis.com")).at(-1);
    assert.deepEqual(JSON.parse(ai.body.contents[0].parts[0].text).recent_context, messageId === 5 ? [{ speaker: "Speaker 1", text: "topic ten" }] : undefined);
  }
  assert.deepEqual([...env.CHAT_HISTORY.records.keys()], ["7:7:0", "7:-10042:10", "7:-10042:20"]);
});

test("captions contribute context, commands and bot output do not, and reply overlap is removed", async (t) => {
  const { env, calls } = setup(t);
  const caption = update();
  delete caption.message.text;
  caption.message.caption = "picture caption";
  caption.message.message_id = 1;
  await handleUpdate(caption, env);
  assert.equal(calls.length, 0);
  await handleUpdate(update("/help"), env);
  const bot = update("bot translation");
  bot.message.from.is_bot = true;
  await handleUpdate(bot, env);
  const incoming = update("reply");
  incoming.message.message_id = 2;
  incoming.message.reply_to_message = caption.message;
  await handleUpdate(incoming, env);
  const ai = calls.find((call) => call.url.includes("generativelanguage.googleapis.com"));
  const input = JSON.parse(ai.body.contents[0].parts[0].text);
  assert.equal(input.reply_context, "picture caption");
  assert.equal(input.recent_context, undefined);
  assert.deepEqual(env.CHAT_HISTORY.records.get("7:7:0").get("messages"), [{ id: 1, text: "picture caption", sender: "user:7" }, { id: 2, text: "reply", sender: "user:7" }]);
});

test("group participants are linked across history, reply target, and current message using anonymous labels", async (t) => {
  const { env, calls } = setup(t);
  await handleUpdate(groupUpdate("/enable"), env);
  const first = groupUpdate("Is this yours?", 80001);
  first.message.message_id = 1;
  first.message.from.first_name = "Private first name";
  await handleUpdate(first, env);
  const second = groupUpdate("Yes, mine", 90002);
  second.message.message_id = 2;
  await handleUpdate(second, env);
  const third = groupUpdate("Then take it", 80001);
  third.message.message_id = 3;
  third.message.reply_to_message = second.message;
  await handleUpdate(third, env);
  const ai = calls.filter((call) => call.url.includes("generativelanguage.googleapis.com")).at(-1);
  const input = JSON.parse(ai.body.contents[0].parts[0].text);
  assert.deepEqual(input, {
    message_to_translate: "Then take it", message_speaker: "Speaker 1",
    reply_context: "Yes, mine", reply_speaker: "Speaker 2", reply_context_truncated: false,
    recent_context: [{ speaker: "Speaker 1", text: "Is this yours?" }],
  });
  assert.doesNotMatch(ai.body.contents[0].parts[0].text, /80001|90002|Private first name|user:/);
});

test("AI errors preserve Google reply and acknowledge the webhook", async (t) => {
  const { env, sent } = setup(t, { aiFails: true });
  const response = await worker.fetch(new Request("https://worker.example", {
    method: "POST", headers: { "X-Telegram-Bot-Api-Secret-Token": "test-secret" }, body: JSON.stringify(update()),
  }), env);
  assert.equal(response.status, 200);
  assert.deepEqual(sent().map((call) => call.body.text), [
    "AI:\nTranslation unavailable. Please try again later.\n\nGoogle:\nGoogle translation",
  ]);
});

test("missing AI credentials still allows the Google translation", async (t) => {
  const { env, calls, sent } = setup(t);
  delete env.GEMINI_API_KEY;
  await handleUpdate(update(), env);
  assert.match(sent()[0].body.text, /\n\nGoogle:\nGoogle translation$/);
  assert.match(sent()[0].body.text, /^AI:\nTranslation unavailable/);
  assert.equal(calls.some((call) => call.url.includes("generativelanguage.googleapis.com")), false);
});

test("Google failure still allows the AI translation", async (t) => {
  const { env, sent } = setup(t, { googleFails: true });
  await handleUpdate(update(), env);
  assert.match(sent()[0].body.text, /\n\nGoogle:\nTranslation unavailable/);
  assert.match(sent()[0].body.text, /^AI:\nAI translation\n\nGoogle:/);
});

test("edits remove every previous reply, including chunks, and replace both translations", async (t) => {
  const { env, calls, mappings, sent } = setup(t, { aiText: "a".repeat(5000) });
  await handleUpdate(update(), env);
  const previousIds = JSON.parse(mappings.get("7:42"));
  assert.equal(previousIds.length, 2);
  assert.ok(sent().every((call) => call.body.text.length <= 4096));
  assert.equal(sent().map((call) => call.body.text).join(""), `AI:\n${"a".repeat(5000)}\n\nGoogle:\nGoogle translation`);
  assert.equal(sent()[0].body.reply_parameters.message_id, 42);
  assert.equal(sent()[1].body.reply_parameters, undefined);
  const original = update();
  await handleUpdate({ update_id: 2, edited_message: original.message }, env);
  assert.deepEqual(calls.filter((call) => call.url.endsWith("/deleteMessage")).map((call) => call.body.message_id), previousIds);
  assert.equal(JSON.parse(mappings.get("7:42")).length, 2);
  assert.equal(sent().length, 4);
});

test("editing a legacy two-reply translation replaces both messages with one combined reply", async (t) => {
  const { env, calls, mappings, sent } = setup(t);
  mappings.set("7:42", "[501,502]");
  await handleUpdate({ update_id: 2, edited_message: update().message }, env);
  assert.deepEqual(calls.filter((call) => call.url.endsWith("/deleteMessage")).map((call) => call.body.message_id), [501, 502]);
  assert.equal(sent().length, 1);
  assert.equal(sent()[0].body.text, "AI:\nAI translation\n\nGoogle:\nGoogle translation");
  assert.equal(JSON.parse(mappings.get("7:42")).length, 1);
});

test("both provider failures produce one combined unavailable reply", async (t) => {
  const { env, sent } = setup(t, { googleFails: true, aiFails: true });
  await handleUpdate(update(), env);
  assert.deepEqual(sent().map((call) => call.body.text), [
    "AI:\nTranslation unavailable. Please try again later.\n\nGoogle:\nTranslation unavailable. Please try again later.",
  ]);
});

test("native Telegram blockquotes cover translations only and preserve literal formatting characters", async (t) => {
  const googleText = 'Hello 😀\n<tags> & **literal** > text';
  const aiText = 'สวัสดี\n_second line_ [link](text)';
  const { env, sent } = setup(t, { googleText, aiText });
  await handleUpdate(update(), env);
  assert.equal(sent().length, 1);
  const body = sent()[0].body;
  assert.equal(body.text, `AI:\n${aiText}\n\nGoogle:\n${googleText}`);
  assert.deepEqual(body.entities, [
    { type: "blockquote", offset: "AI:\n".length, length: aiText.length },
    { type: "blockquote", offset: `AI:\n${aiText}\n\nGoogle:\n`.length, length: googleText.length },
  ]);
  assert.equal(body.parse_mode, undefined);
});

test("split blockquotes use valid per-message UTF-16 offsets and preserve all emoji text", async (t) => {
  const googleText = "😀".repeat(2100);
  const aiText = "ก😀\n".repeat(1500);
  const { env, sent } = setup(t, { googleText, aiText });
  await handleUpdate(update(), env);
  assert.ok(sent().length > 1);
  assert.equal(sent().map((call) => call.body.text).join(""), `AI:\n${aiText}\n\nGoogle:\n${googleText}`);
  const quoted = [];
  for (const { body } of sent()) {
    assert.ok(body.text.length <= 4096);
    assert.ok(body.text.isWellFormed());
    for (const entity of body.entities ?? []) {
      assert.equal(entity.type, "blockquote");
      assert.ok(entity.offset >= 0 && entity.length > 0 && entity.offset + entity.length <= body.text.length);
      const text = body.text.slice(entity.offset, entity.offset + entity.length);
      assert.ok(text.isWellFormed());
      quoted.push(text);
    }
  }
  assert.equal(quoted.join(""), aiText + googleText);
});

test("AI rejects incomplete, empty, and refused translations", async (t) => {
  for (const result of [
    { candidates: [{ finishReason: "MAX_TOKENS", content: { parts: [{ text: "partial" }] } }] },
    { candidates: [{ finishReason: "STOP", content: { parts: [] } }] },
    { promptFeedback: { blockReason: "SAFETY" } },
    { candidates: [{ finishReason: "SAFETY" }] },
    { candidates: [{ finishReason: "STOP", content: { parts: [{ thought: true, text: "internal thought" }] } }] },
  ]) {
    t.mock.method(globalThis, "fetch", async () => Response.json(result));
    await assert.rejects(translateWithAI("hello", "th", { GEMINI_API_KEY: "test" }));
    t.mock.restoreAll();
  }
});

test("AI joins translation parts and excludes thought text", async (t) => {
  t.mock.method(globalThis, "fetch", async () => Response.json({
    candidates: [{ finishReason: "STOP", content: { parts: [
      { thought: true, text: "internal thought" }, { text: "Hello " }, { text: "world" },
    ] } }],
  }));
  assert.equal(await translateWithAI("สวัสดี", "en", { GEMINI_API_KEY: "test" }), "Hello world");
});

test("Gemini timeouts preserve the Google reply without retrying", async (t) => {
  const { env, calls, sent } = setup(t);
  const mockedFetch = globalThis.fetch;
  t.mock.method(globalThis, "fetch", async (url, options) => {
    if (url.includes("generativelanguage.googleapis.com")) throw new DOMException("Timed out", "TimeoutError");
    return mockedFetch(url, options);
  });
  await handleUpdate(update(), env);
  assert.match(sent()[0].body.text, /\n\nGoogle:\nGoogle translation$/);
  assert.match(sent()[0].body.text, /^AI:\nTranslation unavailable/);
  assert.equal(calls.some((call) => call.url.includes("openai")), false);
});

test("commands and bot messages do not call either translator", async (t) => {
  const { env, calls, sent } = setup(t);
  await handleUpdate(update("/help"), env);
  const botUpdate = update();
  botUpdate.message.from.is_bot = true;
  await handleUpdate(botUpdate, env);
  assert.equal(calls.length, 1);
  assert.match(sent()[0].body.text, /Google and AI/);
});
