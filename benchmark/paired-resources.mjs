import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import {
    budgetRatio,
    pooledVerdict,
    sameWindowFields,
    stageOneVerdict,
    validateEnvironment,
} from "./paired-evaluate.mjs";

// Resource once and memory are measured in the same adjacent pairs as time.
// Both arms run the same workers; only the fixture differs.
export const onceOperations = new Map([
    [0, 512],
    [1, 512],
    [8, 512],
    [64, 128],
    [1024, 8],
]);
const repetitions = 5;
const pooledPairs = 20;
const executors = ["reference", "candidate"];
const blocksPerProcess = 3;
const phases = ["empty", "registered", "blocked", "released"];
const counterKeys = [
    "starts",
    "ends",
    "settled",
    "registrations",
    "removedCalls",
    "replacementCalls",
];
const expectedCounters = [
    [0, 0, 0, 2, 0, 0],
    [64, 0, 0, 2, 0, 0],
    [64, 64, 64, 0, 0, 0],
];
export const maxChildOutput = 128 * 1024;
const growthName = "resource-once/1024-to-64/growth";

export const resourceCells = [
    ...["batch", "latency"].flatMap((mode) =>
        [...onceOperations].map(([size, operations]) => ({
            kind: "once",
            mode,
            size,
            operations,
        })),
    ),
    { kind: "memory" },
];

export const resourceCellKey = (cell) =>
    cell.kind === "memory" ? "memory" : `once/${cell.mode}/${cell.size}`;

/** Stage 1: every cell in pairs 1-5. Stage 2: the given cells in pairs 6-20. */
export function resourcePlan(cells) {
    if (cells !== undefined) {
        const known = new Set(resourceCells.map(resourceCellKey));
        assert.ok(
            cells instanceof Set &&
                cells.size > 0 &&
                [...cells].every((key) => known.has(key)),
            "Stage 2 needs known Remeasure cells",
        );
    }
    const [firstPair, lastPair] =
        cells === undefined ? [1, repetitions] : [repetitions + 1, pooledPairs];
    const plan = [];
    for (const [index, cell] of resourceCells.entries()) {
        const key = resourceCellKey(cell);
        if (cells?.has(key) === false) continue;
        for (let repetition = firstPair; repetition <= lastPair; repetition++) {
            const first = (index + repetition - 1) % 2;
            for (const executor of [executors[first], executors[1 - first]]) {
                plan.push({ cell: key, ...cell, repetition, executor });
            }
        }
    }
    return plan;
}

/** Both arms run the same worker; the candidate arm passes the package path. */
export function resourceCommand(job, worker, subject) {
    return job.kind === "memory"
        ? ["--expose-gc", worker, subject]
        : [worker, subject, job.mode, String(job.size), String(job.operations)];
}

const sorted = (values) => values.toSorted((left, right) => left - right);
const quantile = (ordered, fraction) =>
    ordered[Math.ceil(ordered.length * fraction) - 1];
const median = (values) => {
    const ordered = sorted(values);
    const middle = Math.floor(ordered.length / 2);
    return ordered.length % 2
        ? ordered[middle]
        : (ordered[middle - 1] + ordered[middle]) / 2;
};

function parseOutput(stdout, label) {
    assert.ok(
        typeof stdout === "string" &&
            Buffer.byteLength(stdout) <= maxChildOutput,
        `${label}: invalid process output`,
    );
    return stdout
        .trimEnd()
        .split("\n")
        .map((line) => JSON.parse(line));
}

function onceValues(job, observations, label) {
    assert.equal(observations.length, blocksPerProcess + 1, label);
    const blocks = observations.slice(0, -1);
    const result = observations.at(-1);
    assert.deepEqual(
        blocks.map(({ type, index, firstMismatch }) => [
            type,
            index,
            firstMismatch,
        ]),
        [
            ["block", 1, undefined],
            ["block", 2, undefined],
            ["block", 3, undefined],
        ],
        `${label}: invalid once blocks`,
    );
    assert.deepEqual(
        [
            result.type,
            result.status,
            result.unit,
            result.size,
            result.operationsPerBlock,
            result.blocks,
            result.calls,
            result.secondPassCalls,
        ],
        [
            "result",
            "Pass",
            "ns",
            job.size,
            job.operations,
            blocksPerProcess,
            job.size * job.operations * blocksPerProcess,
            0,
        ],
        `${label}: invalid once result`,
    );
    if (job.mode === "batch") {
        const times = blocks.map(({ times }) => times);
        assert.ok(
            times.every((value) => Number.isFinite(value) && value > 0),
            `${label}: invalid once block time`,
        );
        return { batch: quantile(sorted(times), 0.5) / job.operations };
    }
    assert.ok(
        blocks.every(
            ({ times }) =>
                Array.isArray(times) && times.length === job.operations,
        ),
        `${label}: invalid once samples`,
    );
    const times = sorted(blocks.flatMap(({ times }) => times));
    assert.ok(
        times.every((value) => Number.isFinite(value) && value >= 0),
        `${label}: invalid once sample time`,
    );
    const p50 = quantile(times, 0.5);
    const p95 = quantile(times, 0.95);
    assert.equal(result.p50, p50, `${label}: p50 does not match samples`);
    assert.equal(result.p95, p95, `${label}: p95 does not match samples`);
    assert.ok(p50 > 0 && p95 > 0, `${label}: duration must be positive`);
    return { p50, p95 };
}

function memoryValues(observations, label) {
    const result = observations.at(-1);
    assert.deepEqual(
        result,
        {
            type: "result",
            status: "Pass",
            publications: 64,
            payloadLength: 16384,
            removedCaptureLength: 262144,
            gcPerSnapshot: 1,
        },
        `${label}: invalid memory result`,
    );
    const snapshots = observations.slice(0, -1);
    assert.deepEqual(
        snapshots.map(({ type, phase }) => [type, phase]),
        phases.map((phase) => ["snapshot", phase]),
        `${label}: invalid memory phases`,
    );
    const values = {};
    for (const [index, snapshot] of snapshots.entries()) {
        assert.deepEqual(
            counterKeys.map((key) => snapshot[key]),
            index === 0
                ? counterKeys.map(() => undefined)
                : expectedCounters[index - 1],
            `${label}: unexpected counters at ${snapshot.phase}`,
        );
        for (const metric of ["heapUsed", "rss"]) {
            assert.ok(
                Number.isSafeInteger(snapshot[metric]) && snapshot[metric] > 0,
                `${label}: invalid ${snapshot.phase}/${metric} byte count`,
            );
            if (index > 0) {
                values[`${snapshot.phase}/${metric}`] =
                    snapshot[metric] - snapshots[0][metric];
            }
        }
    }
    return values;
}

function measure(run, job, ordinal, pids) {
    const label = `Run ${ordinal} (${job.cell}/${job.repetition}/${job.executor})`;
    assert.equal(run?.kind, "run", `${label}: expected a run record`);
    assert.equal(run.ordinal, ordinal, `${label}: invalid ordinal`);
    assert.deepEqual(run.job, job, `${label}: job differs from the plan`);
    assert.deepEqual(
        [run.exitCode, run.signal, run.stderr],
        [0, null, ""],
        `${label}: failed process`,
    );
    assert.ok(
        Number.isSafeInteger(run.pid) && run.pid > 0 && !pids.has(run.pid),
        `${label}: invalid or reused PID`,
    );
    pids.add(run.pid);
    const observations = parseOutput(run.stdout, label);
    return job.kind === "memory"
        ? memoryValues(observations, label)
        : onceValues(job, observations, label);
}

function measuredCells(budget, rows, plan) {
    assert.ok(
        Array.isArray(rows) && rows.length === plan.length + 1,
        "Incomplete or extra run records",
    );
    validateEnvironment(budget, rows[0]);
    assert.ok(
        ["reference", "candidate"].includes(rows[0].candidateArm),
        "Invalid candidate arm",
    );
    const pids = new Set();
    const measured = plan.map((job, index) => ({
        job,
        values: measure(rows[index + 1], job, index + 1, pids),
    }));
    return Map.groupBy(measured, ({ job }) => job.cell);
}

function pairsOf(attempts, metric, compare) {
    const pairs = [];
    for (let index = 0; index < attempts.length; index += 2) {
        const [first, second] = [attempts[index], attempts[index + 1]];
        const [reference, candidate] =
            first.job.executor === "reference"
                ? [first, second]
                : [second, first];
        pairs.push({
            repetition: first.job.repetition,
            first: first.job.executor,
            reference: reference.values[metric],
            candidate: candidate.values[metric],
            value: compare(candidate.values[metric], reference.values[metric]),
        });
    }
    return pairs;
}

const ratio = (candidate, reference) => candidate / reference;
const difference = (candidate, reference) => candidate - reference;

// Each definition names its cell, the paired quantity and its calibrated limit.
function definitions(budget) {
    const once = budget.resourceOnce.flatMap(({ size, metrics }) =>
        Object.entries(metrics).map(([metric, limit]) => ({
            name: `resource-once/${size}/${metric}`,
            cell: `once/${metric === "batch" ? "batch" : "latency"}/${size}`,
            metric,
            unit: "ratio",
            compare: ratio,
            limit: budgetRatio(limit),
        })),
    );
    const memory = budget.memory.map(
        ({ phase, metric, ceiling, reference }) => ({
            name: `memory/${phase}/${metric}`,
            cell: "memory",
            metric: `${phase}/${metric}`,
            unit: "bytes",
            compare: difference,
            limit: ceiling - reference.median,
        }),
    );
    assert.equal(once.length, 15, "Expected 15 resource once metrics");
    assert.equal(memory.length, 6, "Expected six memory metrics");
    return [...once, ...memory];
}

function candidateBatch(cells, size) {
    return cells
        .get(`once/batch/${size}`)
        .filter(({ job }) => job.executor === "candidate")
        .map(({ values }) => values.batch);
}

/** Stage 1 of resource once and memory: k pairs above the limit, Pass for k <= 1. */
export function evaluateResources(budget, rows) {
    const cells = measuredCells(budget, rows, resourcePlan());
    const metrics = definitions(budget).map(
        ({ name, cell, metric, unit, compare, limit }) => {
            const pairs = pairsOf(cells.get(cell), metric, compare);
            const values = pairs.map(({ value }) => value);
            return {
                name,
                cells: [cell],
                metric,
                unit,
                limit,
                ...stageOneVerdict(limit, values),
                median: median(values),
                pairs,
            };
        },
    );
    // Growth rule: the slowest 1024 run over the fastest 64 run.
    const large = candidateBatch(cells, 1024);
    const small = candidateBatch(cells, 64);
    const growth = Math.max(...large) / Math.min(...small);
    const limit = budget.onceGrowthBatchCeiling;
    metrics.push({
        name: growthName,
        cells: ["once/batch/64", "once/batch/1024"],
        unit: "growth",
        limit,
        status: growth <= limit ? "Pass" : "Remeasure",
        growth,
        large,
        small,
    });
    return {
        stage: 1,
        status: metrics.every(({ status }) => status === "Pass")
            ? "Pass"
            : "Remeasure",
        metrics,
    };
}

export function remeasureResourceCells(stageOne) {
    assert.equal(stageOne.stage, 1, "Stage 2 starts only from stage 1");
    return new Set(
        stageOne.metrics
            .filter(({ status }) => status === "Remeasure")
            .flatMap(({ cells }) => cells),
    );
}

/** Stage 2: pooled 20 pairs decide each Remeasure metric; the verdict is final. */
export function evaluateResourcesStageTwo(budget, stageOneRows, stageTwoRows) {
    const stageOne = evaluateResources(budget, stageOneRows);
    assert.equal(
        stageOne.status,
        "Remeasure",
        "Stage 2 requires a stage-1 Remeasure",
    );
    const [first, second] = [stageOneRows[0], stageTwoRows?.[0]];
    assert.equal(second?.stage, 2, "Missing stage-2 header");
    for (const field of [...sameWindowFields, "candidateArm"]) {
        assert.deepEqual(
            second[field],
            first[field],
            `Stage 2 differs from stage 1: ${field}`,
        );
    }
    const cells = measuredCells(
        budget,
        stageTwoRows,
        resourcePlan(remeasureResourceCells(stageOne)),
    );
    const byName = new Map(
        definitions(budget).map((definition) => [definition.name, definition]),
    );
    const metrics = stageOne.metrics.map((row) => {
        if (row.status === "Pass") {
            const definition = byName.get(row.name);
            return definition && cells.has(definition.cell)
                ? {
                      ...row,
                      decidedAt: 1,
                      stageTwoPairs: pairsOf(
                          cells.get(definition.cell),
                          definition.metric,
                          definition.compare,
                      ),
                  }
                : { ...row, decidedAt: 1 };
        }
        if (row.name === growthName) {
            const large = [...row.large, ...candidateBatch(cells, 1024)];
            const small = [...row.small, ...candidateBatch(cells, 64)];
            assert.equal(large.length, pooledPairs, "Incomplete growth pool");
            const growth = median(large) / median(small);
            return {
                ...row,
                status: growth <= row.limit ? "Pass" : "Fail",
                decidedAt: 2,
                stageOneStatus: row.status,
                stageOneGrowth: row.growth,
                growth,
                large,
                small,
            };
        }
        const { cell, metric, compare } = byName.get(row.name);
        const pairs = [
            ...row.pairs,
            ...pairsOf(cells.get(cell), metric, compare),
        ];
        const { median: center, status } = pooledVerdict(
            row.limit,
            pairs.map(({ value }) => value),
        );
        return {
            ...row,
            status,
            decidedAt: 2,
            stageOneStatus: row.status,
            median: center,
            pairs,
        };
    });
    return {
        stage: 2,
        status: metrics.some(({ status }) => status === "Fail")
            ? "Fail"
            : "Pass",
        metrics,
    };
}
