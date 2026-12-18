// pnpm bench:calibrate: measures the reference on this host and rewrites the
// calibration and the budgets that follow from it. Run it on a quiet host after
// a change to the measuring files or the runtime; review the diff before commit.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { gzipSync } from "node:zlib";
import { budgetPath, resourcePath, root, timingPath } from "./baseline.mjs";
import { derive } from "./budgets.mjs";

function node(args) {
    const result = spawnSync(process.execPath, args, {
        cwd: root,
        stdio: ["ignore", "pipe", "inherit"],
        maxBuffer: 256 * 1024 * 1024,
    });
    assert.equal(result.status, 0, `node ${args.join(" ")} failed`);
    return result.stdout;
}

node(["scripts/build.mjs"]);
const scratch = mkdtempSync(join(tmpdir(), "ebexjs-calibration-"));
try {
    const timing = join(scratch, "timing.jsonl");
    node(["benchmark/timing.mjs", timing]);
    const resources = node(["benchmark/resources.mjs"]);
    const timingFile = join(scratch, "timing.jsonl.gz");
    const resourceFile = join(scratch, "resources.jsonl");
    writeFileSync(timingFile, gzipSync(readFileSync(timing), { level: 9 }));
    writeFileSync(resourceFile, resources);
    const budget = derive(timingFile, resourceFile);
    writeFileSync(join(root, timingPath), readFileSync(timingFile));
    writeFileSync(join(root, resourcePath), resources);
    writeFileSync(
        join(root, budgetPath),
        `${JSON.stringify(budget, null, 2)}\n`,
    );
    console.log(`Calibrated on Node ${budget.environment.node}`);
} finally {
    rmSync(scratch, { recursive: true, force: true });
}
