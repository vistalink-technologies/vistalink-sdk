import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const vendorPath = fileURLToPath(new URL("../vendor/studio.mjs", import.meta.url));
const manifestPath = fileURLToPath(new URL("../vendor/studio.source.json", import.meta.url));

describe("vendored Studio CLI", () => {
  it("matches the recorded source digest", () => {
    const source = readFileSync(vendorPath);
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as { vendorSha256: string; sourceFile: string };
    expect(manifest.sourceFile).toBe("scripts/studio.mjs");
    expect(createHash("sha256").update(source).digest("hex")).toBe(manifest.vendorSha256);
    expect(source.toString("utf8")).toContain('const REVIEW_ORIGIN = "";');
  });
});
