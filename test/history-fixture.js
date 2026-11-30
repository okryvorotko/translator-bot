import { ChatHistory } from "../src/context.js";

export function historyNamespace() {
  const objects = new Map();
  const records = new Map();
  return {
    records,
    idFromName(name) { return name; },
    get(name) {
      if (!objects.has(name)) {
        const values = new Map();
        records.set(name, values);
        let pending = Promise.resolve();
        const transaction = {
          async get(key) { return structuredClone(values.get(key)); },
          async put(key, value, options) {
            if (options) throw new Error("History must not expire");
            values.set(key, structuredClone(value));
          },
        };
        const object = new ChatHistory({ storage: {
          transaction(callback) {
            const result = pending.then(() => callback(transaction));
            pending = result.catch(() => {});
            return result;
          },
        } });
        objects.set(name, { fetch: (url, options) => object.fetch(new Request(url, options)) });
      }
      return objects.get(name);
    },
  };
}
