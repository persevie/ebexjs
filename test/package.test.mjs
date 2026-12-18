// Checks the publishable package as npm users receive it.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const directory = fileURLToPath(
    new URL("../packages/ebexjs/", import.meta.url),
);
const require = createRequire(import.meta.url);

function exercise(createEventBus) {
    const bus = createEventBus();
    const seen = [];
    bus.on("ready", (value) => seen.push(value));
    bus.emit("ready", 1);
    assert.deepEqual(seen, [1]);
}

test("CommonJS consumers get the bus through require", () => {
    exercise(require(directory).createEventBus);
});

test("ESM consumers get the same API through import", async () => {
    const esm = await import(new URL("ebexjs.mjs", `file://${directory}`).href);
    assert.deepEqual(Object.keys(esm), ["createEventBus"]);
    exercise(esm.createEventBus);
});

test("an uncaught error does not print the whole bundle", () => {
    for (const file of ["ebexjs.js", "ebexjs.mjs"]) {
        const lines = readFileSync(join(directory, file), "utf8").split("\n");
        const longest = Math.max(...lines.map((line) => line.length));
        assert.ok(longest <= 1500, `${file}: a line of ${longest} characters`);
    }
});

test("the archive holds only the build, docs and manifest", () => {
    const [pack] = JSON.parse(
        execFileSync("npm", ["pack", "--dry-run", "--json"], {
            cwd: directory,
            encoding: "utf8",
        }),
    );
    assert.equal(pack.name, "@persevie/ebexjs");
    assert.deepEqual(pack.files.map(({ path }) => path).sort(), [
        "LICENSE",
        "README.md",
        "ebexjs.d.mts",
        "ebexjs.d.ts",
        "ebexjs.js",
        "ebexjs.js.map",
        "ebexjs.mjs",
        "ebexjs.mjs.map",
        "package.json",
    ]);
});
