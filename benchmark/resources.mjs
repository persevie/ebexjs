import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { arch, cpus, platform, release } from "node:os";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { measureBundle } from "./bundle.mjs";

const operationsBySize = new Map([
    [0, 512],
    [1, 512],
    [8, 512],
    [64, 128],
    [1024, 8],
]);
// Calibrates the reference resource workers and measures the built package.
assert.equal(process.argv.length, 2, "Usage: node benchmark/resources.mjs");
assert.equal(
    process.env.NODE_OPTIONS || "",
    "",
    "Use the pinned Node without NODE_OPTIONS",
);

const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const write = (value) => console.log(JSON.stringify(value));
const bundle = measureBundle();

const runs = 5;
const resourceFiles = [
    "bundle.mjs",
    "resources.mjs",
    "resources-memory.mjs",
    "resources-once.mjs",
];
const power =
    platform() === "darwin"
        ? spawnSync("pmset", ["-g", "batt"], {
              encoding: "utf8",
              timeout: 1000,
          }).stdout?.split("\n")[0]
        : undefined;
write({
    type: "environment",
    runs,
    node: process.version,
    v8: process.versions.v8,
    zlib: process.versions.zlib,
    os: platform(),
    release: release(),
    arch: arch(),
    cpu: cpus()[0]?.model,
    power: power || "unknown",
    flags: process.execArgv,
    bundleSha256: Object.fromEntries(
        bundle.map(({ source, sha256 }) => [source, sha256]),
    ),
    resourceSha256: Object.fromEntries(
        resourceFiles.map((name) => [
            name,
            hash(readFileSync(new URL(name, import.meta.url))),
        ]),
    ),
});

const deadline = performance.now() + 15 * 60 * 1000;
let failures = 0;

function runChild(name, flags, args, index) {
    const remaining = Math.floor(deadline - performance.now());
    if (remaining <= 0) {
        write({
            type: name,
            status: "Not run",
            args,
            index,
            reason: "series timeout",
        });
        failures++;
        return;
    }
    const entry = fileURLToPath(
        new URL(`resources-${name}.mjs`, import.meta.url),
    );
    const child = spawnSync(
        process.execPath,
        [...flags, entry, "reference", ...args],
        {
            encoding: "utf8",
            timeout: Math.min(remaining, 30000),
            killSignal: "SIGKILL",
            maxBuffer: 128 * 1024,
        },
    );
    const partial = [];
    let parseError;
    for (const line of child.stdout?.trim().split("\n").filter(Boolean) ?? []) {
        try {
            partial.push(JSON.parse(line));
        } catch (error) {
            parseError = String(error);
        }
    }
    const result = partial.at(-1);
    const completed =
        child.status === 0 &&
        !child.error &&
        !parseError &&
        child.stderr === "" &&
        result?.type === "result" &&
        result.status === "Pass";
    write({
        type: name,
        args,
        index,
        flags,
        exitCode: child.status,
        signal: child.signal,
        status: completed ? result.status : "Fail",
        observations: partial,
        diagnostic: completed
            ? undefined
            : {
                  error: child.error?.code || parseError,
                  stderr: child.stderr?.slice(-4096),
                  stdout: parseError ? child.stdout?.slice(-4096) : undefined,
              },
    });
    if (!completed) failures++;
}

for (let index = 1; index <= runs; index++) {
    runChild("memory", ["--expose-gc"], [], index);
}

for (const mode of ["batch", "latency"]) {
    for (const [size, operations] of operationsBySize) {
        for (let index = 1; index <= runs; index++) {
            runChild("once", [], [mode, size, operations], index);
        }
    }
}

for (const row of bundle) write(row);

if (failures > 0) process.exitCode = 1;
