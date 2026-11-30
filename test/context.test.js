import test from "node:test";
import assert from "node:assert/strict";
import { buildTranslationInput, messageSenderKey } from "../src/context.js";
import { historyNamespace } from "./history-fixture.js";

const store = (namespace, id, text, key = "chat:topic") => namespace.get(key).fetch("https://history/message", {
  method: "POST", body: JSON.stringify({ id, text }),
}).then((response) => response.json());

test("history persists only the last ten messages and supplies preceding messages before adding the current one", async () => {
  const namespace = historyNamespace();
  for (let id = 1; id <= 12; id += 1) {
    const history = await store(namespace, id, `message ${id}`);
    assert.ok(history.length <= 10);
    assert.ok(history.every((message) => message.id < id));
  }
  assert.deepEqual(namespace.records.get("chat:topic").get("messages").map((message) => message.id), [3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
});

test("edits replace the same entry, retries do not duplicate it, and later messages are excluded from edit context", async () => {
  const namespace = historyNamespace();
  await store(namespace, 1, "first");
  await store(namespace, 2, "old");
  await store(namespace, 3, "future");
  assert.deepEqual(await store(namespace, 2, "edited"), [{ id: 1, text: "first" }]);
  await store(namespace, 2, "edited");
  assert.deepEqual(namespace.records.get("chat:topic").get("messages"), [
    { id: 1, text: "first" }, { id: 2, text: "edited" }, { id: 3, text: "future" },
  ]);
});

test("concurrent arrivals retain all messages and separate topics retain separate history", async () => {
  const namespace = historyNamespace();
  await Promise.all(Array.from({ length: 10 }, (_, index) => store(namespace, index + 1, `text ${index}`)));
  assert.equal(namespace.records.get("chat:topic").get("messages").length, 10);
  assert.deepEqual(await store(namespace, 20, "other", "chat:other-topic"), []);
});

test("reply context has priority, overlap is deduplicated, and recent messages remain chronological", () => {
  const input = buildTranslationInput("current", { message_id: 2, text: "reply" }, [
    { id: 1, text: "older" }, { id: 2, text: "reply" }, { id: 3, text: "newer" },
  ]);
  assert.equal(input.reply_context, "reply");
  assert.deepEqual(input.recent_context, [{ speaker: "Unknown speaker", text: "older" }, { speaker: "Unknown speaker", text: "newer" }]);
  assert.equal(input.message_to_translate, "current");
});

test("the shared context budget counts Unicode characters and prioritizes newest history after the reply", () => {
  const input = buildTranslationInput("current", "😀".repeat(600), [
    { id: 1, text: "older" }, { id: 2, text: "ก".repeat(500) },
  ]);
  assert.equal(Array.from(input.reply_context).length, 600);
  assert.deepEqual(input.recent_context, [{ speaker: "Unknown speaker", text: "ก".repeat(400) }]);
  assert.equal(input.recent_context_truncated, true);
  assert.equal(Array.from(input.reply_context + input.recent_context.map(message => message.text).join("")).length, 1000);
});

test("a long reply consumes the budget without also including recent messages", () => {
  const input = buildTranslationInput("current", "a".repeat(1500), [{ id: 1, text: "recent" }]);
  assert.equal(input.reply_context.length, 1000);
  assert.equal(input.reply_context_truncated, true);
  assert.equal(input.recent_context, undefined);
});

test("speaker labels consistently identify current, reply, and history senders without exposing identities", () => {
  const input = buildTranslationInput("mine", {
    message_id: 2, text: "yours", from: { id: 876543210, first_name: "Private name" },
  }, [
    { id: 1, text: "first", sender: "user:987654321" },
    { id: 2, text: "yours", sender: "user:876543210" },
    { id: 3, text: "third", sender: "user:765432109" },
    { id: 4, text: "second sender again", sender: "user:876543210" },
  ], "user:987654321");
  assert.equal(input.message_speaker, "Speaker 1");
  assert.equal(input.reply_speaker, "Speaker 2");
  assert.deepEqual(input.recent_context, [
    { speaker: "Speaker 1", text: "first" },
    { speaker: "Speaker 3", text: "third" },
    { speaker: "Speaker 2", text: "second sender again" },
  ]);
  assert.doesNotMatch(JSON.stringify(input), /987654321|876543210|765432109|user:|first_name|Private name/);
});

test("identical text from different senders stays distinct while duplicates from the same sender are removed", () => {
  const input = buildTranslationInput("now", undefined, [
    { id: 1, text: "yes", sender: "user:1" },
    { id: 2, text: "yes", sender: "user:2" },
    { id: 3, text: "yes", sender: "user:1" },
  ], "user:1");
  assert.deepEqual(input.recent_context, [{ speaker: "Speaker 2", text: "yes" }, { speaker: "Speaker 1", text: "yes" }]);
});

test("unknown and anonymous senders are not assigned a shared numbered identity", () => {
  assert.equal(messageSenderKey({ sender_chat: { id: -1, type: "supergroup" }, from: { id: 99 } }), undefined);
  assert.equal(messageSenderKey({ sender_chat: { id: -2, type: "channel" } }), "chat:-2");
  const input = buildTranslationInput("now", { text: "earlier" }, [{ id: 1, text: "legacy" }], "user:1");
  assert.equal(input.reply_speaker, "Unknown speaker");
  assert.equal(input.recent_context[0].speaker, "Unknown speaker");
});

test("history retains sender keys through edits and unknown edits preserve previously known senders", async () => {
  const namespace = historyNamespace();
  const stub = namespace.get("chat:topic");
  await stub.fetch("https://history/message", { method: "POST", body: JSON.stringify({ id: 1, text: "original", sender: "user:123" }) });
  await store(namespace, 1, "edited");
  assert.deepEqual(await store(namespace, 2, "next"), [{ id: 1, text: "edited", sender: "user:123" }]);
});
