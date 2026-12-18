// pnpm bench: builds the package, checks its behaviour, then judges it against
// the calibration in paired windows: sync, async, then once and memory. A
// window that asks to remeasure gets its single stage 2.
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import process from "node:process";
import { root } from "./baseline.mjs";

const output = join(
    root,
    "benchmark/results",
    new Date().toISOString().replaceAll(":", "-"),
);
const artifact = join(root, "packages/ebexjs/ebexjs.mjs");

function node(args, label) {
    console.log(`\n== ${label}`);
    const { status } = spawnSync(process.execPath, args, {
        cwd: root,
        stdio: "inherit",
    });
    return status;
}

function required(args, label) {
    if (node(args, label) !== 0) {
        console.error(`${label} failed`);
        process.exit(1);
    }
}

function window(runner, label, extra = []) {
    const stageOne = join(output, label);
    node([runner, artifact, stageOne, ...extra], `${label}, stage 1`);
    let report = JSON.parse(readFileSync(join(stageOne, "report.json")));
    if (report.status === "Remeasure") {
        const stageTwo = `${stageOne}-stage2`;
        node(
            [runner, artifact, stageTwo, ...extra, "--stage2", stageOne],
            `${label}, stage 2`,
        );
        report = JSON.parse(readFileSync(join(stageTwo, "report.json")));
    }
    console.log(`${label}: ${report.status}`);
    return report.status;
}

required(["scripts/build.mjs"], "Build");
required(["benchmark/budgets.mjs", "compare-bundle"], "Package size");
required(
    ["--expose-gc", "--test", "test/delivery/*.test.mjs"],
    "Delivery rules on the built package",
);
mkdirSync(output, { recursive: true });
const verdicts = {
    sync: window("benchmark/paired-run.mjs", "sync", ["sync-full"]),
    async: window("benchmark/paired-run.mjs", "async", ["async-full"]),
    resources: window("benchmark/paired-resources-run.mjs", "resources"),
};
console.log(`\n${JSON.stringify(verdicts)}\nEvidence: ${output}`);
process.exitCode = Object.values(verdicts).every((status) => status === "Pass")
    ? 0
    : 1;
