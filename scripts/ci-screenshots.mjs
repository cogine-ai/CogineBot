import { hash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

// Playwright copies screenshots attached by path. Only omit the extra copies
// when every attachment has a byte-identical original in the same test.
function canOmitCopies(root) {
  const originals = new Set();
  const attachments = [];
  for (const entry of readdirSync(root, { recursive: true, withFileTypes: true })) {
    if (entry.isSymbolicLink()) return false;
    if (!entry.name.endsWith(".png")) continue;
    if (!entry.isFile()) return false;
    if (entry.name.startsWith(".")) continue;
    const digest = hash("sha256", readFileSync(path.join(entry.parentPath, entry.name)));
    if (path.basename(entry.parentPath) === "attachments") {
      attachments.push(path.join(path.dirname(entry.parentPath), digest));
    } else {
      originals.add(path.join(entry.parentPath, digest));
    }
  }
  return attachments.length > 0 && attachments.every((key) => originals.has(key));
}

const root = "apps/web/test-results";
try {
  if (canOmitCopies(root)) console.log(`exclude=!${root}/**/attachments/*.png`);
} catch {
  // Leave missing or unreadable files to the existing upload and validation steps.
  console.warn("Could not compare screenshot attachments. Keeping the full upload.");
}
