// Package size: the bytes of the built files and of their gzip at level 9.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { gunzipSync, gzipSync } from "node:zlib";

const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const packageFiles = ["ebexjs.js", "ebexjs.mjs"];

export function measureBundle() {
    return packageFiles.map((name) => {
        const bytes = readFileSync(
            new URL(`../packages/ebexjs/${name}`, import.meta.url),
        );
        const compressed = gzipSync(bytes, { level: 9 });
        assert.deepEqual(gunzipSync(compressed), bytes);
        return {
            type: "bundle",
            status: "Pass",
            source: `package/${name}`,
            sha256: hash(bytes),
            minifiedBytes: bytes.length,
            gzipBytes: compressed.length,
            gzipLevel: 9,
            gzipSha256: hash(compressed),
        };
    });
}
