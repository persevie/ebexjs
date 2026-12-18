// The calibration every paired window is judged against. A window starts only
// if the budgets follow from the calibration, the measuring files are the ones
// that were calibrated, and the runtime is the calibrated one.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";
import { derive } from "./budgets.mjs";
import {
    assertDefaultNode,
    runtimeEnvironment,
} from "./paired-environment.mjs";

export const root = fileURLToPath(new URL("../", import.meta.url));
export const budgetPath = "benchmark/budgets.json";
export const timingPath = "benchmark/baseline/timing.jsonl.gz";
export const resourcePath = "benchmark/baseline/resources.jsonl";
export const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
export const read = (path) => readFileSync(join(root, path));

const lines = (bytes) =>
    bytes.toString("utf8").trimEnd().split("\n").map(JSON.parse);

function sameFiles(recorded, label) {
    assert.ok(recorded, `${label}: the calibration records no file hashes`);
    for (const [path, expected] of Object.entries(recorded)) {
        assert.equal(
            sha(read(path)),
            expected,
            `${label}: ${path} changed since calibration; run pnpm bench:calibrate`,
        );
    }
}

/** Checks the calibration and returns it with the hashes of every input. */
export function readBaseline(runnerFiles) {
    assertDefaultNode();
    const budget = JSON.parse(read(budgetPath));
    assert.deepEqual(
        budget,
        derive(join(root, timingPath), join(root, resourcePath)),
        "budgets.json does not follow from the calibration",
    );
    const calibration = lines(gunzipSync(read(timingPath)));
    const resources = lines(read(resourcePath));
    sameFiles(calibration[0].sha256, "Time calibration");
    sameFiles(
        resources[0].resourceSha256 &&
            Object.fromEntries(
                Object.entries(resources[0].resourceSha256).map(
                    ([name, hash]) => [`benchmark/${name}`, hash],
                ),
            ),
        "Resource calibration",
    );
    const environment = runtimeEnvironment();
    assert.deepEqual(
        environment,
        budget.environment,
        "The runtime differs from the calibration",
    );
    const sources = {};
    for (const path of [
        budgetPath,
        timingPath,
        resourcePath,
        ...Object.keys(calibration[0].sha256),
        "benchmark/baseline.mjs",
        "benchmark/budgets.mjs",
        "benchmark/paired-evaluate.mjs",
        "benchmark/paired-stage.mjs",
        "benchmark/paired-environment.mjs",
        "benchmark/host-load.mjs",
        ...runnerFiles,
    ]) {
        sources[path] = sha(read(path));
    }
    return { budget, calibration, resources, environment, sources };
}
