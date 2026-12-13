import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import {
  agentHome,
  defaultCapabilities,
  defaultPriority,
  normalizeBaseUrl,
  parseArgs,
} from "../agent/config.mjs";

test("normalizeBaseUrl accepts origins and rejects paths/credentials", () => {
  assert.equal(normalizeBaseUrl("https://job.example.workers.dev/"), "https://job.example.workers.dev");
  assert.equal(normalizeBaseUrl("http://localhost:8787"), "http://localhost:8787");
  assert.throws(() => normalizeBaseUrl(""), /required/);
  assert.throws(() => normalizeBaseUrl("ftp://example.com"), /http/);
  assert.throws(() => normalizeBaseUrl("https://example.com/api"), /origin/);
  assert.throws(() => normalizeBaseUrl("https://user:pass@example.com"), /credentials/);
});

test("platform defaults", () => {
  assert.equal(defaultPriority("linux"), 10);
  assert.equal(defaultPriority("win32"), 20);
  assert.equal(defaultPriority("android"), 90);
  assert.deepEqual(defaultCapabilities("linux"), [
    "playwright",
    "headless",
    "bb",
    "teletalk",
    "http",
  ]);
  assert.ok(defaultCapabilities("win32").includes("headed"));
  assert.ok(defaultCapabilities("linux", true).includes("headed"));
});

test("parseArgs handles booleans, inline values, and value pairs", () => {
  const args = parseArgs([
    "--server",
    "https://x.example",
    "--once",
    "--poll-ms=5000",
    "--headed",
    "--code",
    "123456",
    "positional",
  ]);
  assert.equal(args.server, "https://x.example");
  assert.equal(args.once, true);
  assert.equal(args.pollMs, "5000");
  assert.equal(args.headed, true);
  assert.equal(args.code, "123456");
  assert.deepEqual(args._, ["positional"]);
});

test("agentHome honors JOB_AGENT_CONFIG_DIR", () => {
  const dir = path.resolve("C:/tmp/job-agent-test");
  assert.equal(agentHome({ JOB_AGENT_CONFIG_DIR: dir }), dir);
});
