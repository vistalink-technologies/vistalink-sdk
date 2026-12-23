#!/usr/bin/env node
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { readFile, mkdir, writeFile } from "node:fs/promises";
import { dirname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const packageRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const vendorPath = resolve(packageRoot, "vendor/studio.mjs");
const manifestPath = resolve(packageRoot, "vendor/studio.source.json");
const [mode, ...rest] = process.argv.slice(2).filter((arg) => arg !== "--");
const sourceArg = rest[0] || process.env.VISTALINK_STUDIO_SOURCE;
if (!["--sync", "--check"].includes(mode) || !sourceArg) {
  process.stderr.write("Usage: pnpm studio:sync -- <website-checkout-or-studio.mjs>\n       pnpm studio:check -- <website-checkout-or-studio.mjs>\n");
  process.exitCode = 2;
} else {
  const sourcePath = resolve(sourceArg, sourceArg.endsWith(".mjs") ? "" : "scripts/studio.mjs");
  const source = await readFile(sourcePath);
  const sourceText = source.toString("utf8");
  const reviewLiteral = /^const REVIEW_ORIGIN = "https:\/\/[^"\r\n]+";$/gm;
  const reviewMatches = sourceText.match(reviewLiteral) || [];
  if (reviewMatches.length !== 1) throw new Error(`Expected one REVIEW_ORIGIN HTTPS literal in ${sourcePath}, found ${reviewMatches.length}`);
  let transformed = sourceText.replace(reviewLiteral, 'const REVIEW_ORIGIN = "";');
  for (const [from, to] of [
    ["HTTPS only, production/review or explicitly env-pinned", "HTTPS only, production or explicitly env-pinned"],
    ["Use VistaLink production/review or pin the HTTPS origin with VISTALINK_STUDIO_ORIGIN.", "Use VistaLink production or pin the HTTPS origin with VISTALINK_STUDIO_ORIGIN."],
    ["Staging Basic Auth requires an explicitly matching VISTALINK_STUDIO_BASIC_ORIGIN or a VistaLink staging host.", "Staging Basic Auth requires an explicitly matching VISTALINK_STUDIO_BASIC_ORIGIN."],
  ]) {
    const occurrences = transformed.split(from).length - 1;
    if (occurrences !== 1) throw new Error(`Expected one ${JSON.stringify(from)} phrase in ${sourcePath}, found ${occurrences}`);
    transformed = transformed.replace(from, to);
  }
  const vendor = Buffer.from(transformed);
  const sourceSha256 = createHash("sha256").update(source).digest("hex");
  const vendorSha256 = createHash("sha256").update(vendor).digest("hex");
  const current = await readFile(vendorPath);

  if (mode === "--check") {
    let manifest;
    try { manifest = JSON.parse(await readFile(manifestPath, "utf8")); } catch { manifest = null; }
    if (!current.equals(vendor) || manifest?.sourceSha256 !== sourceSha256 || manifest?.vendorSha256 !== vendorSha256) {
      process.stderr.write(`Vendored Studio CLI is out of sync with ${sourcePath} or its provenance manifest. Run pnpm studio:sync -- ${sourceArg}\n`);
      process.exitCode = 1;
    } else {
      process.stdout.write(`Studio vendor matches transformed source ${sourcePath} (source ${sourceSha256}, vendor ${vendorSha256}).\n`);
    }
  } else {
    let sourceCommit = null;
    let sourceRepository = null;
    let sourceDirty = null;
    try {
      const sourceDirectory = dirname(sourcePath);
      const root = execFileSync("git", ["-C", sourceDirectory, "rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim();
      sourceCommit = execFileSync("git", ["-C", root, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
      sourceRepository = execFileSync("git", ["-C", root, "remote", "get-url", "origin"], { encoding: "utf8" }).trim();
      try {
        execFileSync("git", ["-C", root, "diff", "--quiet", "HEAD", "--", relative(root, sourcePath)], { stdio: "ignore" });
        sourceDirty = false;
      } catch {
        sourceDirty = true;
      }
    } catch { /* A standalone source file still receives a content hash below. */ }

    await mkdir(dirname(vendorPath), { recursive: true });
    await writeFile(vendorPath, vendor);
    await writeFile(manifestPath, `${JSON.stringify({ sourceRepository, sourceFile: "scripts/studio.mjs", sourceCommit, sourceDirty, sourceSha256, vendorSha256 }, null, 2)}\n`);
    process.stdout.write(`Synced Studio CLI from ${sourcePath} (source ${sourceSha256}, vendor ${vendorSha256}).\n`);
  }
}
