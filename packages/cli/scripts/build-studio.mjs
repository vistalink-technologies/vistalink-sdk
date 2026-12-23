#!/usr/bin/env node
import { readFile, mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const packageRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const vendorPath = join(packageRoot, "vendor", "studio.mjs");
const outputPath = join(packageRoot, "dist", "studio.mjs");
let source = await readFile(vendorPath, "utf8");
if (/vistalink-studio-review-[a-z0-9-]+\.run\.app/i.test(source)) throw new Error("Review host must not be included in the Studio vendor");

// The vendored source keeps its website invocation. The published package uses
// this command's entry point so help and validation errors lead users back here.
for (const [from, to] of [
  ["Usage: node scripts/studio.mjs", "Usage: vistalink studio"],
  ["node scripts/studio.mjs --help", "vistalink studio --help"],
]) {
  const occurrences = source.split(from).length - 1;
  if (occurrences !== 1) throw new Error(`Expected one ${JSON.stringify(from)} reference in the vendored Studio CLI, found ${occurrences}`);
  source = source.replace(from, to);
}
if (source.includes("node scripts/studio.mjs")) throw new Error("Standalone Studio invocation remains in the bundled source");

await mkdir(dirname(outputPath), { recursive: true });
await writeFile(outputPath, source);
