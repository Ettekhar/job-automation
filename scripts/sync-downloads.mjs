import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");
const src = path.join(root, "data", "downloads");
const dst = path.join(root, "public", "downloads");

if (!fs.existsSync(src)) {
  console.log("[sync-downloads] no data/downloads directory - nothing to sync");
  process.exit(0);
}

fs.mkdirSync(dst, { recursive: true });
let copied = 0;
for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
  if (!entry.isFile()) continue;
  fs.copyFileSync(path.join(src, entry.name), path.join(dst, entry.name));
  copied += 1;
}
console.log(`[sync-downloads] synced ${copied} file(s) to public/downloads`);