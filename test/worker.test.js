import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import worker, { containsThai, splitMessage, handleUpdate, translateWithAI } from "../src/worker.js";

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

function setup(t, { googleFails = false, aiFails = false, aiText = "AI translation" } = {}) {
  const calls = [];
  const mappings = new Map();
  const env = {
    TELEGRAM_BOT_TOKEN: "test-token",
    TELEGRAM_WEBHOOK_SECRET: "test-secret",
    GOOGLE_SERVICE_ACCOUNT_CREDENTIALS_BASE64: credentials,
    GEMINI_API_KEY: "test-key",
    MESSAGE_MAPPINGS: {
      async get(key) { return JSON.parse(mappings.get(key) ?? "null"); },
      async put(key, value) { mappings.set(key, value); },
    },
  };
  t.mock.method(console, "error", () => {});
  t.mock.method(globalThis, "fetch", async (url, options) => {
    const body = url.includes("oauth.example") ? null : JSON.parse(options.body);
    calls.push({ url, body, options });
    if (url.includes("oauth.example")) return Response.json({ access_token: "test-access", expires_in: 3600 });
    if (url.includes("translation.googleapis.com")) {
      return googleFails ? Response.json({ error: { message: "unavailable" } }, { status: 503 })
        : Response.json({ data: { translations: [{ translatedText: "Google translation" }] } });
    }
    if (url.includes("generativelanguage.googleapis.com")) {
      return aiFails ? Response.json({}, { status: 429 }) : Response.json({
        candidates: [{ finishReason: "STOP", content: { parts: [{ text: aiText }] } }],
      });
    }
    if (url.endsWith("/sendMessage")) return Response.json({ ok: true, result: { message_id: calls.length + 100 } });
    if (url.endsWith("/deleteMessage")) return Response.json({ ok: true, result: true });
    throw new Error(`Unexpected URL: ${url}`);
  });
  return { env, calls, mappings, sent: () => calls.filter((call) => call.url.endsWith("/sendMessage")) };
}

function update(text = "Hello") {
  return { update_id: 1, message: { message_id: 42, chat: { id: 7 }, from: { is_bot: false }, text } };
}

test("sends Google first then AI, with matching direction and independent replies", async (t) => {
  const { env, calls, mappings, sent } = setup(t);
  await handleUpdate(update("สวัสดี"), env);
  assert.deepEqual(sent().map((call) => call.body.text), ["Google:\nGoogle translation", "AI:\nAI translation"]);
  assert.ok(sent().every((call) => call.body.reply_parameters.message_id === 42));
  assert.equal(calls.find((call) => call.url.includes("translation.googleapis.com")).body.target, "en");
  const ai = calls.find((call) => call.url.includes("generativelanguage.googleapis.com"));
  assert.match(ai.body.systemInstruction.parts[0].text, /into English/);
  assert.deepEqual(JSON.parse(ai.body.contents[0].parts[0].text), { message_to_translate: "สวัสดี" });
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
  const parent = '😀"\n'.repeat(500);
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
  assert.deepEqual(JSON.parse(ai.body.contents[0].parts[0].text), { message_to_translate: "Hello" });
});

test("AI errors preserve Google reply and acknowledge the webhook", async (t) => {
  const { env, sent } = setup(t, { aiFails: true });
  const response = await worker.fetch(new Request("https://worker.example", {
    method: "POST", headers: { "X-Telegram-Bot-Api-Secret-Token": "test-secret" }, body: JSON.stringify(update()),
  }), env);
  assert.equal(response.status, 200);
  assert.deepEqual(sent().map((call) => call.body.text), [
    "Google:\nGoogle translation", "AI:\nTranslation unavailable. Please try again later.",
  ]);
});

test("missing AI credentials still allows the Google translation", async (t) => {
  const { env, calls, sent } = setup(t);
  delete env.GEMINI_API_KEY;
  await handleUpdate(update(), env);
  assert.equal(sent()[0].body.text, "Google:\nGoogle translation");
  assert.match(sent()[1].body.text, /^AI:\nTranslation unavailable/);
  assert.equal(calls.some((call) => call.url.includes("generativelanguage.googleapis.com")), false);
});

test("Google failure still allows the AI translation", async (t) => {
  const { env, sent } = setup(t, { googleFails: true });
  await handleUpdate(update(), env);
  assert.match(sent()[0].body.text, /^Google:\nTranslation unavailable/);
  assert.equal(sent()[1].body.text, "AI:\nAI translation");
});

test("edits remove every previous reply, including chunks, and replace both translations", async (t) => {
  const { env, calls, mappings, sent } = setup(t, { aiText: "a".repeat(5000) });
  await handleUpdate(update(), env);
  const previousIds = JSON.parse(mappings.get("7:42"));
  assert.equal(previousIds.length, 3);
  assert.ok(sent().every((call) => call.body.text.length <= 4096));
  const original = update();
  await handleUpdate({ update_id: 2, edited_message: original.message }, env);
  assert.deepEqual(calls.filter((call) => call.url.endsWith("/deleteMessage")).map((call) => call.body.message_id), previousIds);
  assert.equal(JSON.parse(mappings.get("7:42")).length, 3);
  assert.equal(sent().length, 6);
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
  assert.equal(sent()[0].body.text, "Google:\nGoogle translation");
  assert.match(sent()[1].body.text, /^AI:\nTranslation unavailable/);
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
