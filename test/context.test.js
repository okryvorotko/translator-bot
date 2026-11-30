import test from "node:test";
import assert from "node:assert/strict";
import { buildTranslationInput } from "../src/context.js";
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
  assert.deepEqual(input.recent_context, ["older", "newer"]);
  assert.equal(input.message_to_translate, "current");
});

test("the shared context budget counts Unicode characters and prioritizes newest history after the reply", () => {
  const input = buildTranslationInput("current", "😀".repeat(600), [
    { id: 1, text: "older" }, { id: 2, text: "ก".repeat(500) },
  ]);
  assert.equal(Array.from(input.reply_context).length, 600);
  assert.deepEqual(input.recent_context, ["ก".repeat(400)]);
  assert.equal(input.recent_context_truncated, true);
  assert.equal(Array.from(input.reply_context + input.recent_context.join("")).length, 1000);
});

test("a long reply consumes the budget without also including recent messages", () => {
  const input = buildTranslationInput("current", "a".repeat(1500), [{ id: 1, text: "recent" }]);
  assert.equal(input.reply_context.length, 1000);
  assert.equal(input.reply_context_truncated, true);
  assert.equal(input.recent_context, undefined);
});
