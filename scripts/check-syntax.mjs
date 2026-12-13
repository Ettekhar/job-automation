#!/usr/bin/env node
/**
 * Parse-check every JavaScript module in the project without running it.
 * CI uses this to catch syntax errors in the Worker, agent, tests and browser
 * helpers before deploying.
 */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ROOTS = ["worker.js", "server.mjs", "src", "agent", "scripts", "tests", "public"];
const EXTENSIONS = new Set([".js", ".mjs"]);
const IGNORE = new Set(["node_modules", ".git", ".wrangler", "dist", "icons"]);

function collect(entry, files) {
  const absolute = path.join(ROOT, entry);
  let stat;
  try {
    stat = fs.statSync(absolute);
  } catch (_) {
    return;
  }
  if (stat.isDirectory()) {
    for (const name of fs.readdirSync(absolute)) {
      if (IGNORE.has(name)) continue;
      collect(path.join(entry, name), files);
    }
    return;
  }
  if (EXTENSIONS.has(path.extname(absolute))) files.push(absolute);
}

const files = [];
for (const entry of ROOTS) collect(entry, files);
files.sort();

let failed = 0;
for (const file of files) {
  const result = spawnSync(process.execPath, ["--check", file], {
    cwd: ROOT,
    encoding: "utf8",
    windowsHide: true,
  });
  if (result.status !== 0) {
    failed += 1;
    console.error(`\nSyntax error: ${path.relative(ROOT, file)}`);
    if (result.stderr) console.error(result.stderr.trim());
  }
}

if (failed > 0) {
  console.error(`\n${failed} file(s) failed syntax checks.`);
  process.exit(1);
}

console.log(`Syntax OK: ${files.length} files.`);
