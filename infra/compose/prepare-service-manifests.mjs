// The API serves Mermaid's published browser bundle. Install its build graph only
// in the build stage, while ordinary workspace installs retain the full dependency.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";

const { parseDocument, stringify } = createRequire(resolve("packages/core/package.json"))("yaml");
const output = process.argv[2];
const api = JSON.parse(readFileSync("apps/api/package.json", "utf8"));
const lock = readFileSync("pnpm-lock.yaml", "utf8");
const document = parseDocument(lock);
if (document.errors.length) throw document.errors[0];
const importer = document.getIn(["importers", "apps/api"], true);
const service = importer.toJSON();

for (const manifest of [api, service]) {
  const { mermaid, ...runtime } = manifest.dependencies;
  if (!mermaid || "mermaid" in manifest.devDependencies) {
    throw new Error("Expected Mermaid in the API runtime dependencies");
  }
  manifest.dependencies = runtime;
  manifest.devDependencies = { mermaid, ...manifest.devDependencies };
}

// Rewrite only the API importer, leaving all resolved package and peer entries intact.
const [start, , end] = importer.range;
const line = lock.lastIndexOf("\n", start - 1) + 1;
const indent = lock.slice(line, start);
const replacement = stringify(service, { lineWidth: 0, singleQuote: true }).replace(
  /^./gm,
  `${indent}$&`,
);
mkdirSync(resolve(output, "apps/api"), { recursive: true });
writeFileSync(resolve(output, "apps/api/package.json"), `${JSON.stringify(api, null, 2)}\n`);
writeFileSync(
  resolve(output, "pnpm-lock.yaml"),
  lock.slice(0, line) + replacement + lock.slice(end),
);
