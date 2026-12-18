import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { measureBundle } from "./bundle.mjs";
import { gunzipSync } from "node:zlib";

const repetitions = 5;
const metrics = ["batch", "p50", "p95"];
const metricsWithBookkeeping = new Set([
    "register",
    "register-mixed",
    "stop",
    "clear",
    "once",
]);
const memoryMargins = {
    registered: { heapUsed: 256 * 1024, rss: 2 * 1024 ** 2 },
    blocked: { heapUsed: 1024 ** 2, rss: 2 * 1024 ** 2 },
    released: { heapUsed: 256 * 1024, rss: 2 * 1024 ** 2 },
};

if (fileURLToPath(import.meta.url) === process.argv[1]) {
    const [command, ...args] = process.argv.slice(2);
    if (command === "derive" && args.length === 2) {
        output(derive(...args));
    } else if (command === "audit" && args.length === 3) {
        const [budgets, timing, resources] = args;
        assert.deepEqual(readJson(budgets), derive(timing, resources));
        console.log("Budget matrix matches the retained calibration series");
    } else if (command === "compare-bundle" && args.length === 0) {
        const checks = compareBundle(
            readJson(new URL("./budgets.json", import.meta.url)),
            measureBundle(),
        );
        output(checks);
        process.exitCode = checks.every(({ status }) => status === "Pass")
            ? 0
            : 1;
    } else {
        throw new Error(
            "Usage: budgets.mjs derive TIMING RESOURCES | audit BUDGETS TIMING RESOURCES | compare-bundle",
        );
    }
}

function output(value) {
    console.log(JSON.stringify(value, null, 2));
}

function readJson(path) {
    return JSON.parse(readFileSync(path, "utf8"));
}

function readRows(path) {
    const bytes = readFileSync(path);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const data = path.endsWith(".gz") ? gunzipSync(bytes) : bytes;
    return {
        sha256,
        rows: data
            .toString("utf8")
            .trimEnd()
            .split("\n")
            .map((line) => JSON.parse(line)),
    };
}

function range(values) {
    assert.equal(
        values.length,
        repetitions,
        "Each metric needs five processes",
    );
    assert.ok(
        values.every(Number.isFinite),
        "Each process needs a finite value",
    );
    const sorted = values.toSorted((left, right) => left - right);
    return { min: sorted[0], median: sorted[2], max: sorted.at(-1), values };
}

function timingRange(values) {
    assert.ok(
        values.every((value) => value > 0),
        "Duration must be strictly positive",
    );
    return range(values);
}

function repeated(rows, key) {
    const sorted = rows.toSorted((left, right) => left[key] - right[key]);
    assert.deepEqual(
        sorted.map((row) => row[key]),
        [1, 2, 3, 4, 5],
    );
    assert.ok(
        sorted.every((row) => row.status === "Pass" && row.exitCode === 0),
    );
    return sorted;
}

function validDuration(value) {
    return Number.isFinite(value) && value >= 0;
}

function measuredAttempt(plan, report, blocks, profile) {
    const name = `${profile}/plan ${plan.planIndex}/${plan.sampling}/process ${plan.repetition}`;
    assert.equal(
        blocks?.length,
        plan.blocks,
        `${name}: incomplete block series`,
    );
    const ordered = blocks.toSorted((left, right) => left.block - right.block);
    for (const [index, block] of ordered.entries()) {
        assert.equal(
            block.sampling,
            plan.sampling,
            `${name}: invalid block sampling`,
        );
        assert.equal(
            block.repetition,
            plan.repetition,
            `${name}: invalid block repetition`,
        );
        assert.equal(block.block, index, `${name}: invalid block index`);
        assert.equal(
            block.operations,
            plan.count,
            `${name}: invalid operation count`,
        );
        assert.ok(validDuration(block.elapsedNs), `${name}: invalid elapsedNs`);
        for (const field of [
            "returnedNs",
            "deliveredNs",
            "releasedNs",
            "finishedNs",
        ]) {
            const values = block[field];
            if (
                plan.sampling === "batch" ||
                (field === "releasedNs" && profile !== "blocked-mutation")
            ) {
                assert.equal(
                    values,
                    null,
                    `${name}: unexpected ${field} samples`,
                );
                continue;
            }
            assert.ok(
                Array.isArray(values) &&
                    values.length === plan.count &&
                    values.every(
                        (value) =>
                            validDuration(value) ||
                            (value === null && field !== "finishedNs"),
                    ),
                `${name}: invalid ${field} samples`,
            );
        }
    }

    if (plan.sampling === "batch") {
        const operations = plan.count * plan.blocks;
        const elapsed = ordered.reduce(
            (total, block) => total + block.elapsedNs,
            0,
        );
        const batch = elapsed / operations;
        assert.equal(
            report.metrics.operations,
            operations,
            `${name}: inconsistent batch operations`,
        );
        assert.equal(
            report.metrics.nsPerOperation,
            batch,
            `${name}: inconsistent batch summary`,
        );
        return { batch };
    }

    const samples = ordered
        .flatMap((block) => block.finishedNs)
        .sort((left, right) => left - right);
    const finishedNs = {
        p50: samples[Math.ceil(samples.length * 0.5) - 1],
        p95: samples[Math.ceil(samples.length * 0.95) - 1],
    };
    assert.deepEqual(
        report.metrics.finishedNs,
        finishedNs,
        `${name}: inconsistent latency summary`,
    );
    return finishedNs;
}

function timingData(rows) {
    const [environment] = rows;
    assert.equal(environment.kind, "environment");
    assert.equal(environment.timings.repetitions, repetitions);
    const profiles = rows.filter((row) => row.kind === "profile");
    const indexes = profiles.map((row) => row.planIndex);
    assert.ok(
        indexes.every((index) => Number.isSafeInteger(index) && index >= 0),
        "Invalid profile plan index",
    );
    assert.equal(
        new Set(indexes).size,
        indexes.length,
        "Duplicate profile plan index",
    );
    const selected = profiles;
    const profilesByKey = new Set(
        selected.map(({ profile, mode, size }) =>
            JSON.stringify([profile, mode, size]),
        ),
    );
    assert.equal(
        profilesByKey.size,
        selected.length,
        "Duplicate timing profile",
    );
    const rowsByPlan = Map.groupBy(rows, (row) => row.planIndex);
    return selected.map(({ planIndex, profile, size, mode }) => {
        const matching = rowsByPlan.get(planIndex);
        const profileResults = matching.filter(
            (row) => row.kind === "profile-result",
        );
        assert.equal(
            profileResults.length,
            1,
            "Expected one result per profile",
        );
        assert.equal(profileResults[0].status, "Pass");
        const results = matching.filter((row) => row.kind === "attempt-result");
        const inputs = matching.filter((row) => row.kind === "attempt");
        assert.equal(
            results.length,
            2 * repetitions,
            "Invalid attempt result count",
        );
        assert.equal(inputs.length, 2 * repetitions, "Invalid attempt count");
        const blocksByAttempt = Map.groupBy(
            matching.filter((row) => row.kind === "block"),
            ({ sampling, repetition }) => `${sampling}/${repetition}`,
        );
        assert.equal(
            blocksByAttempt.size,
            2 * repetitions,
            "Invalid measured attempt count",
        );
        const stats = {};
        const protocol = {};
        for (const sampling of ["batch", "latency"]) {
            const reports = repeated(
                results.filter((row) => row.sampling === sampling),
                "repetition",
            );
            const plans = inputs.filter((row) => row.sampling === sampling);
            assert.deepEqual(
                plans.map((row) => row.repetition),
                [1, 2, 3, 4, 5],
            );
            const { count, warmup, blocks } = plans[0];
            assert.ok(
                [count, warmup, blocks].every(
                    (value) => Number.isSafeInteger(value) && value > 0,
                ),
            );
            assert.ok(
                plans.every(
                    (row) =>
                        row.count === count &&
                        row.warmup === warmup &&
                        row.blocks === blocks,
                ),
            );
            protocol[sampling] = { count, warmup, blocks };
            const measurements = plans.map((plan, index) =>
                measuredAttempt(
                    plan,
                    reports[index],
                    blocksByAttempt.get(`${sampling}/${plan.repetition}`),
                    profile,
                ),
            );
            if (sampling === "batch") {
                stats.batch = timingRange(measurements.map((row) => row.batch));
            } else {
                for (const quantile of ["p50", "p95"]) {
                    stats[quantile] = timingRange(
                        measurements.map((row) => row[quantile]),
                    );
                }
            }
        }
        return { profile, mode, size, protocol, stats };
    });
}

function resourceData(rows) {
    assert.equal(rows[0].runs, repetitions);
    const comparable = rows.filter(
        (row) => row.type === "memory" || row.type === "once",
    );
    const memoryRows = repeated(
        comparable.filter((row) => row.type === "memory"),
        "index",
    );
    const memory = Object.entries(memoryMargins).flatMap(([phase, margins]) =>
        Object.entries(margins).map(([metric, margin]) => ({
            phase,
            metric,
            margin,
            stats: range(
                memoryRows.map(({ observations, flags }) => {
                    assert.deepEqual(flags, ["--expose-gc"]);
                    const result = observations.find(
                        (row) => row.type === "result",
                    );
                    assert.deepEqual(
                        [
                            result.publications,
                            result.payloadLength,
                            result.removedCaptureLength,
                            result.gcPerSnapshot,
                        ],
                        [64, 16384, 262144, 1],
                    );
                    const snapshots = observations.filter(
                        (row) => row.type === "snapshot",
                    );
                    assert.deepEqual(
                        snapshots.map((row) => row.phase),
                        ["empty", "registered", "blocked", "released"],
                    );
                    const [, , blocked, released] = snapshots;
                    assert.deepEqual(
                        [blocked.starts, blocked.ends, blocked.settled],
                        [64, 0, 0],
                    );
                    assert.deepEqual(
                        [
                            released.starts,
                            released.ends,
                            released.settled,
                            released.registrations,
                        ],
                        [64, 64, 64, 0],
                    );
                    assert.deepEqual(
                        [released.removedCalls, released.replacementCalls],
                        [0, 0],
                    );
                    return (
                        snapshots.find((item) => item.phase === phase)[metric] -
                        snapshots[0][metric]
                    );
                }),
            ),
        })),
    );
    const once = [0, 1, 8, 64, 1024].map((size) => {
        const stats = {};
        for (const sampling of ["batch", "latency"]) {
            const results = repeated(
                comparable.filter(
                    (row) =>
                        row.type === "once" &&
                        row.args[0] === sampling &&
                        row.args[1] === size,
                ),
                "index",
            );
            const values = results.map(({ args, observations }) => {
                const result = observations.find(
                    (row) => row.type === "result",
                );
                assert.equal(result.size, size);
                assert.equal(
                    result.operationsPerBlock,
                    size <= 8 ? 512 : size === 64 ? 128 : 8,
                );
                assert.equal(result.operationsPerBlock, args[2]);
                assert.equal(result.secondPassCalls, 0);
                assert.equal(
                    result.calls,
                    3 * size * result.operationsPerBlock,
                );
                if (sampling === "latency") return result;
                const blocks = observations.filter(
                    (row) => row.type === "block",
                );
                assert.equal(blocks.length, 3);
                assert.ok(
                    blocks.every(
                        (row) => Number.isFinite(row.times) && row.times > 0,
                    ),
                    "Duration must be strictly positive",
                );
                const median = blocks
                    .map((row) => row.times)
                    .toSorted((left, right) => left - right)[1];
                return { batch: median / result.operationsPerBlock };
            });
            for (const metric of sampling === "batch"
                ? ["batch"]
                : ["p50", "p95"]) {
                stats[metric] = timingRange(
                    values.map((value) => value[metric]),
                );
            }
        }
        return { size, stats };
    });
    const bundle = ["package/ebexjs.js", "package/ebexjs.mjs"].map((file) => {
        const result = rows.find(
            (row) => row.type === "bundle" && row.source === file,
        );
        assert.equal(result.status, "Pass");
        assert.equal(result.gzipLevel, 9);
        assert.ok(
            [result.minifiedBytes, result.gzipBytes].every(
                (value) => Number.isSafeInteger(value) && value > 0,
            ),
        );
        return {
            file,
            minifiedBytes: result.minifiedBytes,
            gzipBytes: result.gzipBytes,
        };
    });
    return { memory, once, bundle };
}

function environment(timing, resource) {
    const { env } = timing.rows[0];
    const current = resource.rows[0];
    assert.equal(`v${env.node}`, current.node);
    assert.equal(env.v8, current.v8);
    assert.equal(env.arch, current.arch);
    assert.equal(env.cpu, current.cpu);
    assert.equal(env.kernel, current.release);
    return {
        node: env.node,
        v8: env.v8,
        arch: env.arch,
        cpu: env.cpu,
        kernel: env.kernel,
        os: env.os,
        logicalCpus: env.logicalCpus,
        zlib: current.zlib,
    };
}

/** Budgets from the reference calibration: the same rule for every recalibration. */
export function derive(timingPath, resourcePath) {
    const timing = readRows(timingPath);
    const resources = readRows(resourcePath);
    const refs = timingData(timing.rows);
    assert.equal(refs.length, 67, "All reference profiles are required");
    const clock = refs.find((row) => row.profile === "clock-read").stats;
    const stop = refs.filter((row) => row.profile === "stop");
    const current = resourceData(resources.rows);
    function timeBudget(metric, reference, { profile, mode, size }) {
        const ordinaryAsync =
            mode === "async" && ["stable", "mixed"].includes(profile);
        const multiplier = metric === "p95" ? 2.5 : ordinaryAsync ? 1.5 : 2;
        const clockAllowance = clock[metric].max * (metric === "p95" ? 4 : 2);
        const bookkeeping = metricsWithBookkeeping.has(profile)
            ? Math.max(
                  0,
                  stop.find((row) => row.size === size).stats[metric].median -
                      stop[0].stats[metric].median,
              )
            : 0;
        const ceiling = Math.ceil(
            reference.median * multiplier + clockAllowance + bookkeeping,
        );
        return metricBudget(reference, ceiling);
    }
    function timeStats(stats, profile) {
        return Object.fromEntries(
            metrics.map((metric) => [
                metric,
                timeBudget(metric, stats[metric], profile),
            ]),
        );
    }
    return {
        schema: 1,
        input: { timing: timing.sha256, resources: resources.sha256 },
        environment: environment(timing, resources),
        repetitions,
        timeUnit: "ns/complete operation",
        memoryUnit: "bytes above the same process empty stage",
        timing: refs
            .filter(
                (row) => !["clock-read", "empty-call"].includes(row.profile),
            )
            .map(({ stats, ...profile }) => ({
                ...profile,
                metrics: timeStats(stats, profile),
            })),
        controls: refs.filter((row) =>
            ["clock-read", "empty-call"].includes(row.profile),
        ),
        resourceOnce: current.once.map(({ size, stats }) => ({
            size,
            metrics: timeStats(stats, { profile: "once", mode: "sync", size }),
        })),
        onceGrowthBatchCeiling: 24,
        memory: current.memory.map(({ stats, margin, phase, metric }) => ({
            phase,
            metric,
            ...metricBudget(stats, Math.max(0, stats.max) + margin),
        })),
        bundle: current.bundle,
    };
}

function metricBudget(reference, ceiling) {
    const allowedSpan = ceiling - reference.median;
    assert.ok(
        reference.max - reference.min <= allowedSpan,
        `Calibration needs less noise: ${JSON.stringify(reference)} ceiling=${ceiling}`,
    );
    return { reference, ceiling, allowedSpan };
}

/** Package size is an exact byte comparison with the calibrated ceilings. */
export function compareBundle(budget, rows) {
    assert.equal(budget.schema, 1);
    return budget.bundle.flatMap(({ file, ...limits }) => {
        const result = rows.find(
            (row) => row.type === "bundle" && row.source === file,
        );
        assert.ok(result, `Missing bundle ${file}`);
        assert.equal(result.status, "Pass");
        assert.equal(result.gzipLevel, 9);
        return ["minifiedBytes", "gzipBytes"].map((metric) => {
            const value = result[metric];
            assert.ok(
                Number.isSafeInteger(value) && value > 0,
                `${file}: invalid ${metric}`,
            );
            return {
                name: `bundle/${file}/${metric}`,
                status: value <= limits[metric] ? "Pass" : "Fail",
                ceiling: limits[metric],
                measured: value,
            };
        });
    });
}
