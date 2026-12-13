/** Tiny file+console logger with size-based rotation. */

import fs from "node:fs/promises";
import path from "node:path";

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };
const MAX_BYTES = 5 * 1024 * 1024;

function metaString(meta) {
  if (!meta) return "";
  try {
    return ` ${JSON.stringify(meta).slice(0, 2000)}`;
  } catch (_) {
    return "";
  }
}

export function createLogger({ level = "info", file = null } = {}) {
  const threshold = LEVELS[level] ?? LEVELS.info;
  let queue = Promise.resolve();

  function appendToFile(line) {
    if (!file) return;
    queue = queue
      .then(async () => {
        await fs.mkdir(path.dirname(file), { recursive: true });
        const stat = await fs.stat(file).catch(() => null);
        if (stat && stat.size > MAX_BYTES) {
          await fs.rename(file, `${file}.1`).catch(() => {});
        }
        await fs.appendFile(file, `${line}\n`, "utf8");
      })
      .catch(() => {});
  }

  function write(levelName, message, meta) {
    if ((LEVELS[levelName] ?? LEVELS.info) < threshold) return;
    const line = `${new Date().toISOString()} ${levelName.toUpperCase()} ${message}${metaString(meta)}`;
    if (levelName === "error") console.error(line);
    else if (levelName === "warn") console.warn(line);
    else console.log(line);
    appendToFile(line);
  }

  return {
    debug: (message, meta) => write("debug", message, meta),
    info: (message, meta) => write("info", message, meta),
    warn: (message, meta) => write("warn", message, meta),
    error: (message, meta) => write("error", message, meta),
    flush: () => queue,
    file,
  };
}
