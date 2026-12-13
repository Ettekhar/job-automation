/**
 * Buffers command log lines and flushes them to the control plane.
 * Failures are logged locally but never fail the command itself.
 */

export function createEventStream({
  api,
  commandId,
  logger,
  flushIntervalMs = 2500,
  maxBatch = 20,
  maxQueue = 200,
}) {
  let queue = [];
  let flushing = false;
  let closed = false;

  async function flush() {
    if (flushing || queue.length === 0) return;
    flushing = true;
    try {
      while (queue.length > 0 && !closed) {
        const batch = queue.splice(0, maxBatch);
        try {
          await api.events(commandId, batch);
        } catch (err) {
          logger?.warn(`Could not stream command events: ${err.message}`);
          // Drop the failed batch; the local log still has every line.
          break;
        }
      }
    } finally {
      flushing = false;
    }
  }

  function push(level, message) {
    if (closed) return;
    const text = String(message ?? "").replace(/\s+$/g, "").slice(0, 2000);
    if (!text) return;
    if (queue.length >= maxQueue) queue.shift();
    queue.push({ level: ["info", "warn", "error"].includes(level) ? level : "info", message: text });
    if (queue.length >= maxBatch) void flush();
  }

  const timer = setInterval(() => {
    void flush();
  }, flushIntervalMs);
  timer.unref?.();

  return {
    push,
    flush,
    async close() {
      clearInterval(timer);
      await flush();
      closed = true;
      timer.unref?.();
    },
  };
}
