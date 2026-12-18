import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { arch, cpus, release, version } from "node:os";
import process, {
    argv,
    env,
    execArgv,
    execPath,
    hrtime,
    versions,
} from "node:process";
import { fileURLToPath } from "node:url";
import { expectedCalls, plans } from "./timing-profiles.mjs";

// Calibrates the reference scenarios: five processes per profile and sampling.
const [outputPath, ...extra] = argv.slice(2);
assert.ok(
    outputPath && extra.length === 0,
    "Usage: node benchmark/timing.mjs NEW_OUTPUT.jsonl",
);
assert.equal(execArgv.length, 0, "Calibration expects default Node flags");
assert.equal(
    env.NODE_OPTIONS ?? "",
    "",
    "Calibration expects default Node options",
);

const timings = {
    repetitions: 5,
    batch: { warmup: 8, blocks: 16 },
    latency: { warmup: 8, blocks: 12 },
};
const limitMs = 15 * 60 * 1000;
const seriesStarted = hrtime.bigint();
const workerPath = fileURLToPath(
    new URL("./timing-worker.mjs", import.meta.url),
);
const sourcePaths = [
    "benchmark/timing.mjs",
    "benchmark/timing-worker.mjs",
    "benchmark/timing-profiles.mjs",
    "benchmark/subjects.mjs",
];
const file = openSync(outputPath, "wx");
const save = (row) => writeFileSync(file, `${JSON.stringify(row)}\n`);

function quantiles(samples) {
    const sorted = samples
        .filter((value) => value !== null)
        .toSorted((left, right) => left - right);
    if (sorted.length === 0) {
        return null;
    }
    return {
        p50: sorted[Math.ceil(sorted.length * 0.5) - 1],
        p95: sorted[Math.ceil(sorted.length * 0.95) - 1],
    };
}

function summarizeProcess(records, sampling) {
    if (sampling === "batch") {
        const operations = records.reduce(
            (sum, block) => sum + block.operations,
            0,
        );
        const elapsedNs = records.reduce(
            (sum, block) => sum + block.elapsedNs,
            0,
        );
        return { operations, nsPerOperation: elapsedNs / operations };
    }
    const metrics = {};
    for (const key of [
        "returnedNs",
        "deliveredNs",
        "releasedNs",
        "finishedNs",
    ]) {
        metrics[key] = quantiles(records.flatMap((block) => block[key] ?? []));
    }
    return metrics;
}

function spread(values) {
    return {
        min: Math.min(...values),
        median: quantiles(values).p50,
        max: Math.max(...values),
    };
}

function summarizeProfile(attempts) {
    const batches = attempts.filter(({ sampling }) => sampling === "batch");
    const samples = attempts.filter(({ sampling }) => sampling === "latency");
    const latency = {};
    for (const metric of [
        "returnedNs",
        "deliveredNs",
        "releasedNs",
        "finishedNs",
    ]) {
        const values = samples
            .map(({ metrics }) => metrics[metric])
            .filter(Boolean);
        latency[metric] =
            values.length === 0
                ? null
                : {
                      p50: spread(values.map(({ p50 }) => p50)),
                      p95: spread(values.map(({ p95 }) => p95)),
                  };
    }
    return {
        batchNsPerOperation: spread(
            batches.map(({ metrics }) => metrics.nsPerOperation),
        ),
        latency,
    };
}

function measure(plan, planIndex, sampling, repetition, timeout) {
    const { blocks, warmup } = timings[sampling];
    const events = Math.max(plan.size, expectedCalls(plan).length) + 1;
    const count = Math.min(
        sampling === "batch" ? 1024 : 48,
        Math.floor(8192 / events),
    );
    save({
        kind: "attempt",
        planIndex,
        sampling,
        repetition,
        count,
        warmup,
        blocks,
    });
    const workerArgs = [
        workerPath,
        planIndex,
        sampling,
        count,
        warmup,
        blocks,
    ].map(String);
    const run = spawnSync(execPath, workerArgs, {
        encoding: "utf8",
        timeout,
        killSignal: "SIGKILL",
        maxBuffer: 256 * 1024,
    });
    const records = [];
    let diagnostic = null;
    for (const line of (run.stdout ?? "").split("\n")) {
        if (line.length === 0) {
            continue;
        }
        try {
            const record = JSON.parse(line);
            save({ ...record, planIndex, sampling, repetition });
            if (record.kind === "block") {
                records.push(record);
            } else {
                diagnostic = record;
            }
        } catch {
            diagnostic = {
                code: "INVALID_WORKER_OUTPUT",
                message: line.slice(0, 512),
            };
        }
    }
    const passed =
        run.status === 0 && records.length === blocks && diagnostic === null;
    const status = passed ? "Pass" : "Fail";
    const result = {
        kind: "attempt-result",
        planIndex,
        sampling,
        repetition,
        status,
        pid: run.pid,
        exitCode: run.status,
        signal: run.signal,
        processError: run.error?.code ?? null,
        diagnostic,
        stderr: run.stderr?.slice(0, 2048) ?? "",
        metrics: passed ? summarizeProcess(records, sampling) : null,
    };
    save(result);
    return result;
}

function measureProfile(plan, planIndex) {
    save({ kind: "profile", planIndex, ...plan });
    const attempts = [];
    for (const sampling of ["batch", "latency"]) {
        for (
            let repetition = 1;
            repetition <= timings.repetitions;
            repetition++
        ) {
            const remainingMs =
                limitMs - Number(hrtime.bigint() - seriesStarted) / 1e6;
            if (remainingMs <= 1) {
                const status = attempts.length > 0 ? "Fail" : "Not run";
                save({
                    kind: "profile-result",
                    planIndex,
                    status,
                    reason: "matrix wall-clock limit exhausted",
                });
                return status;
            }
            const result = measure(
                plan,
                planIndex,
                sampling,
                repetition,
                Math.floor(remainingMs),
            );
            attempts.push(result);
            if (result.status !== "Pass") {
                save({
                    kind: "profile-result",
                    planIndex,
                    status: result.status,
                    attempts: attempts.length,
                });
                return result.status;
            }
        }
    }
    save({
        kind: "profile-result",
        planIndex,
        status: "Pass",
        attempts: attempts.length,
        summary: summarizeProfile(attempts),
    });
    return "Pass";
}

try {
    save({
        kind: "environment",
        units: "ns",
        revision: execFileSync("git", ["rev-parse", "HEAD"], {
            encoding: "utf8",
        }).trim(),
        sha256: Object.fromEntries(
            sourcePaths.map((path) => [
                path,
                createHash("sha256").update(readFileSync(path)).digest("hex"),
            ]),
        ),
        env: {
            node: versions.node,
            v8: versions.v8,
            os: version(),
            kernel: release(),
            arch: arch(),
            cpu: cpus()[0]?.model,
            logicalCpus: cpus().length,
        },
        timings,
        limitMs,
    });
    const statuses = plans.map(measureProfile);
    const totals = Object.fromEntries(
        ["Pass", "Fail", "Not run"].map((status) => [
            status,
            statuses.filter((entry) => entry === status).length,
        ]),
    );
    save({ kind: "totals", ...totals });
    console.log(JSON.stringify(totals));
    if (totals.Fail > 0 || totals["Not run"] > 0) {
        process.exitCode = 1;
    }
} finally {
    closeSync(file);
}
