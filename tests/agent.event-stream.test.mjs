import test from "node:test";
import assert from "node:assert/strict";
import { createEventStream } from "../agent/lib/event-stream.mjs";

test("event stream batches and flushes on close", async () => {
  const calls = [];
  const api = {
    async events(commandId, events) {
      calls.push({ commandId, events });
    },
  };
  const stream = createEventStream({
    api,
    commandId: "cmd_1",
    logger: { warn() {} },
    flushIntervalMs: 60_000,
  });

  stream.push("info", "opening page");
  stream.push("warn", "captcha detected");
  stream.push("bogus", "normalized to info");
  await stream.close();

  assert.equal(calls.length, 1);
  assert.equal(calls[0].commandId, "cmd_1");
  assert.deepEqual(calls[0].events, [
    { level: "info", message: "opening page" },
    { level: "warn", message: "captcha detected" },
    { level: "info", message: "normalized to info" },
  ]);

  stream.push("info", "after close");
  await stream.flush();
  assert.equal(calls.length, 1);
});

test("event stream auto-flushes at maxBatch", async () => {
  const calls = [];
  const api = {
    async events(commandId, events) {
      calls.push(events);
    },
  };
  const stream = createEventStream({
    api,
    commandId: "cmd_2",
    logger: { warn() {} },
    flushIntervalMs: 60_000,
    maxBatch: 3,
  });

  stream.push("info", "1");
  stream.push("info", "2");
  stream.push("info", "3");
  await new Promise((resolve) => setTimeout(resolve, 10));
  await stream.close();

  assert.equal(calls.length, 1);
  assert.equal(calls[0].length, 3);
});

test("event stream swallows API failures and logs a warning", async () => {
  let warned = "";
  const api = {
    async events() {
      throw new Error("network down");
    },
  };
  const stream = createEventStream({
    api,
    commandId: "cmd_3",
    logger: { warn(message) { warned = message; } },
    flushIntervalMs: 60_000,
  });

  stream.push("info", "hello");
  await stream.close();
  assert.match(warned, /network down/);
});

test("event stream trims empty/oversized messages and bounds the queue", async () => {
  const calls = [];
  const api = {
    async events(commandId, events) {
      calls.push(events);
    },
  };
  const stream = createEventStream({
    api,
    commandId: "cmd_4",
    logger: { warn() {} },
    flushIntervalMs: 60_000,
    maxQueue: 2,
  });

  stream.push("info", "   ");
  stream.push("info", "a".repeat(3000));
  stream.push("info", "b");
  stream.push("info", "c");
  await stream.close();

  assert.equal(calls.length, 1);
  assert.equal(calls[0].length, 2);
  assert.equal(calls[0][0].message, "b");
  assert.equal(calls[0][1].message, "c");
});
