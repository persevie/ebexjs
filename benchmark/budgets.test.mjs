import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import process from "node:process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { compareBundle } from "./budgets.mjs";

const checker = fileURLToPath(new URL("./budgets.mjs", import.meta.url));
const budgetPath = fileURLToPath(new URL("./budgets.json", import.meta.url));
const budget = JSON.parse(readFileSync(budgetPath, "utf8"));
const evidence = new URL("./baseline/", import.meta.url);
const timingPath = fileURLToPath(new URL("timing.jsonl.gz", evidence));
const resourcePath = fileURLToPath(new URL("resources.jsonl", evidence));

function rows(text) {
    return text
        .trimEnd()
        .split("\n")
        .map((line) => JSON.parse(line));
}

function run(...args) {
    const result = spawnSync(process.execPath, [checker, ...args], {
        encoding: "utf8",
        timeout: 10_000,
    });
    if (result.error) throw result.error;
    return result;
}

test("accepted evidence regenerates every budget", () => {
    const result = run("audit", budgetPath, timingPath, resourcePath);
    assert.equal(result.status, 0, result.stderr);
});

test("package size is an exact byte comparison against the calibrated ceilings", () => {
    const bundle = rows(readFileSync(resourcePath, "utf8")).filter(
        ({ type }) => type === "bundle",
    );
    const pass = compareBundle(budget, bundle);
    assert.deepEqual(
        pass.map(({ name, status, measured }) => [name, status, measured]),
        budget.bundle.flatMap(({ file, minifiedBytes, gzipBytes }) => [
            [`bundle/${file}/minifiedBytes`, "Pass", minifiedBytes],
            [`bundle/${file}/gzipBytes`, "Pass", gzipBytes],
        ]),
    );
    bundle.find(({ source }) => source === "package/ebexjs.mjs").gzipBytes += 1;
    assert.deepEqual(
        compareBundle(budget, bundle)
            .filter(({ status }) => status !== "Pass")
            .map(({ name, status }) => [name, status]),
        [["bundle/package/ebexjs.mjs/gzipBytes", "Fail"]],
    );
});
