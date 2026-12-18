import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
    evaluateResources,
    evaluateResourcesStageTwo,
    remeasureResourceCells,
    resourcePlan,
} from "./paired-resources.mjs";

const read = (file) => readFileSync(new URL(file, import.meta.url), "utf8");
const bytes = readFileSync(new URL("./budgets.json", import.meta.url));
const budget = JSON.parse(bytes);
const budgetSha256 = createHash("sha256").update(bytes).digest("hex");
const calibration = read("./baseline/resources.jsonl")
    .trimEnd()
    .split("\n")
    .map((row) => JSON.parse(row));
const encode = (observations) =>
    `${observations.map((row) => JSON.stringify(row)).join("\n")}\n`;

// Both arms replay the calibration processes, so this is an A/A window.
function archived(job) {
    const index = ((job.repetition - 1) % 5) + 1;
    const row = calibration.find(
        ({ type, args, index: number }) =>
            number === index &&
            (job.kind === "memory"
                ? type === "memory"
                : type === "once" &&
                  args[0] === job.mode &&
                  args[1] === job.size),
    );
    assert.ok(row, `No calibration process for ${job.cell}`);
    return structuredClone(row.observations);
}

function fixture(plan = resourcePlan(), stage = 1) {
    const header = {
        kind: "environment",
        stage,
        candidateArm: "candidate",
        environment: budget.environment,
        artifactSha256: "a".repeat(64),
        sources: { "benchmark/budgets.json": budgetSha256 },
    };
    return [
        header,
        ...plan.map((job, index) => ({
            kind: "run",
            ordinal: index + 1,
            job,
            pid: index + 1000 * stage,
            exitCode: 0,
            signal: null,
            stderr: "",
            stdout: encode(archived(job)),
        })),
    ];
}

// Applies change(observations) to the selected arm of one cell.
function modify(rows, cell, change, { executor = "candidate", only } = {}) {
    let count = 0;
    for (const row of rows.slice(1)) {
        if (row.job.cell !== cell || row.job.executor !== executor) continue;
        if (only !== undefined && row.job.repetition !== only) continue;
        const observations = row.stdout
            .trimEnd()
            .split("\n")
            .map((line) => JSON.parse(line));
        change(observations);
        row.stdout = encode(observations);
        count++;
    }
    assert.ok(count > 0);
}

const scaleBatch = (factor) => (observations) => {
    for (const block of observations.filter(({ type }) => type === "block"))
        block.times *= factor;
};
const growHeap = (bytes, phases) => (observations) => {
    for (const snapshot of observations.filter(({ phase }) =>
        phases.includes(phase),
    ))
        snapshot.heapUsed += bytes;
};
const metric = (report, name) =>
    report.metrics.find((row) => row.name === name);
const onceLimit = (size, name) => {
    const limit = budget.resourceOnce.find((row) => row.size === size).metrics[
        name
    ];
    return limit.ceiling / limit.reference.median;
};
const memoryLimit = (phase, name) => {
    const limit = budget.memory.find(
        (row) => row.phase === phase && row.metric === name,
    );
    return limit.ceiling - limit.reference.median;
};

test("the stage-1 plan alternates the first arm over eleven cells and five pairs", () => {
    const plan = resourcePlan();
    assert.equal(plan.length, 11 * 5 * 2);
    const cells = [...new Set(plan.map(({ cell }) => cell))];
    assert.deepEqual(cells, [
        "once/batch/0",
        "once/batch/1",
        "once/batch/8",
        "once/batch/64",
        "once/batch/1024",
        "once/latency/0",
        "once/latency/1",
        "once/latency/8",
        "once/latency/64",
        "once/latency/1024",
        "memory",
    ]);
    for (const cell of cells) {
        const runs = plan.filter((job) => job.cell === cell);
        const firsts = runs
            .filter((_, index) => index % 2 === 0)
            .map(({ executor }) => executor);
        for (let index = 1; index < firsts.length; index++)
            assert.notEqual(firsts[index], firsts[index - 1]);
        for (let index = 0; index < runs.length; index += 2)
            assert.notEqual(runs[index].executor, runs[index + 1].executor);
    }
    const stageTwo = resourcePlan(new Set(["memory", "once/latency/64"]));
    assert.equal(stageTwo.length, 2 * 15 * 2);
    assert.deepEqual(
        [...new Set(stageTwo.map(({ repetition }) => repetition))],
        Array.from({ length: 15 }, (_, index) => index + 6),
    );
    assert.throws(() => resourcePlan(new Set()), /known Remeasure cells/);
    assert.throws(
        () => resourcePlan(new Set(["once/batch/2"])),
        /known Remeasure cells/,
    );
});

test("calibration processes in both arms pass every once and memory metric", () => {
    const report = evaluateResources(budget, fixture());
    assert.equal(report.status, "Pass");
    assert.equal(report.metrics.length, 15 + 6 + 1);
    for (const row of report.metrics.filter(({ unit }) => unit === "ratio")) {
        const [, size, name] = row.name.split("/");
        assert.equal(row.limit, onceLimit(Number(size), name));
        assert.deepEqual(
            row.pairs.map(({ value }) => value),
            [1, 1, 1, 1, 1],
        );
    }
    for (const row of report.metrics.filter(({ unit }) => unit === "bytes")) {
        const [, phase, name] = row.name.split("/");
        assert.equal(row.limit, memoryLimit(phase, name));
        assert.deepEqual(
            row.pairs.map(({ value }) => value),
            [0, 0, 0, 0, 0],
        );
    }
    const growth = metric(report, "resource-once/1024-to-64/growth");
    assert.equal(growth.limit, 24);
    assert.ok(growth.growth > 1 && growth.growth < 24);
});

test("a memory leak above the byte margin goes to stage 2 and fails there", () => {
    const leak = memoryLimit("blocked", "heapUsed") + 1;
    const stageOne = fixture();
    modify(stageOne, "memory", growHeap(leak, ["blocked"]));
    const first = evaluateResources(budget, stageOne);
    const blocked = metric(first, "memory/blocked/heapUsed");
    assert.deepEqual(
        [first.status, blocked.status, blocked.above],
        ["Remeasure", "Remeasure", 5],
    );
    assert.deepEqual([...remeasureResourceCells(first)], ["memory"]);
    const stageTwo = fixture(resourcePlan(new Set(["memory"])), 2);
    modify(stageTwo, "memory", growHeap(leak, ["blocked"]));
    const final = evaluateResourcesStageTwo(budget, stageOne, stageTwo);
    const decided = metric(final, "memory/blocked/heapUsed");
    assert.deepEqual(
        [final.status, decided.status, decided.decidedAt],
        ["Fail", "Fail", 2],
    );
    assert.equal(decided.pairs.length, 20);
    assert.equal(decided.median, leak);
    assert.equal(metric(final, "memory/blocked/rss").status, "Pass");
});

test("a byte difference may be negative, and one outlier pair passes stage 1", () => {
    const rows = fixture();
    const outlier = memoryLimit("released", "heapUsed") * 10;
    modify(rows, "memory", growHeap(outlier, ["released"]), { only: 3 });
    modify(rows, "memory", growHeap(-4096, ["registered"]));
    const report = evaluateResources(budget, rows);
    const released = metric(report, "memory/released/heapUsed");
    const registered = metric(report, "memory/registered/heapUsed");
    assert.deepEqual([released.status, released.above], ["Pass", 1]);
    assert.equal(registered.status, "Pass");
    assert.deepEqual(
        registered.pairs.map(({ value }) => value),
        Array(5).fill(-4096),
    );
});

test("a slower once ratio is decided by the pooled median of 20 pairs", () => {
    const factor = onceLimit(8, "batch") * 1.1;
    const stageOne = fixture();
    modify(stageOne, "once/batch/8", scaleBatch(factor));
    const first = evaluateResources(budget, stageOne);
    assert.deepEqual(
        [metric(first, "resource-once/8/batch").status, first.status],
        ["Remeasure", "Remeasure"],
    );
    for (const [stageTwoFactor, expected] of [
        [1, "Pass"],
        [factor, "Fail"],
    ]) {
        const stageTwo = fixture(resourcePlan(new Set(["once/batch/8"])), 2);
        if (stageTwoFactor !== 1)
            modify(stageTwo, "once/batch/8", scaleBatch(stageTwoFactor));
        const final = evaluateResourcesStageTwo(budget, stageOne, stageTwo);
        assert.equal(final.status, expected);
        assert.equal(metric(final, "resource-once/8/batch").pairs.length, 20);
        assert.equal(metric(final, "resource-once/0/batch").decidedAt, 1);
    }
});

test("once growth above 24x remeasures both batch cells and fails on the pooled medians", () => {
    const stageOne = fixture();
    modify(stageOne, "once/batch/1024", scaleBatch(4));
    const first = evaluateResources(budget, stageOne);
    const growth = metric(first, "resource-once/1024-to-64/growth");
    assert.equal(growth.status, "Remeasure");
    assert.ok(growth.growth > 24);
    const cells = remeasureResourceCells(first);
    assert.ok(cells.has("once/batch/64") && cells.has("once/batch/1024"));
    const stageTwo = fixture(resourcePlan(cells), 2);
    modify(stageTwo, "once/batch/1024", scaleBatch(4));
    const final = evaluateResourcesStageTwo(budget, stageOne, stageTwo);
    const decided = metric(final, "resource-once/1024-to-64/growth");
    assert.deepEqual([decided.status, decided.large.length], ["Fail", 20]);
});

test("corrupted or incomplete resource processes are not comparable", () => {
    const baseline = fixture();
    for (const [message, corrupt] of [
        [/extra run records/, (rows) => rows.pop()],
        [
            /invalid ordinal/,
            (rows) => ([rows[1], rows[2]] = [rows[2], rows[1]]),
        ],
        [/failed process/, (rows) => (rows[3] = { ...rows[3], exitCode: 1 })],
        [
            /invalid or reused PID/,
            (rows) => (rows[4] = { ...rows[4], pid: rows[3].pid }),
        ],
        [
            /not measured against these budgets/,
            (rows) =>
                (rows[0] = {
                    ...rows[0],
                    sources: { "benchmark/budgets.json": "0".repeat(64) },
                }),
        ],
        [
            /Invalid candidate SHA-256/,
            (rows) => (rows[0] = { ...rows[0], artifactSha256: null }),
        ],
        [
            /unexpected counters at blocked/,
            (rows) =>
                modify(rows, "memory", (observations) => {
                    observations.find(
                        ({ phase }) => phase === "blocked",
                    ).settled = 64;
                }),
        ],
        [
            /p50 does not match samples/,
            (rows) =>
                modify(rows, "once/latency/8", (observations) => {
                    observations.at(-1).p50 += 1;
                }),
        ],
    ]) {
        const rows = structuredClone(baseline);
        corrupt(rows);
        assert.throws(() => evaluateResources(budget, rows), message);
    }
    const aa = structuredClone(baseline);
    aa[0] = { ...aa[0], candidateArm: "reference", artifactSha256: null };
    assert.equal(evaluateResources(budget, aa).status, "Pass");
});

test("stage 2 must share the stage-1 window and needs a stage-1 Remeasure", () => {
    const stageOne = fixture();
    modify(stageOne, "memory", growHeap(2 ** 24, ["blocked"]));
    const stageTwo = fixture(resourcePlan(new Set(["memory"])), 2);
    for (const field of ["artifactSha256", "candidateArm"]) {
        const rows = structuredClone(stageTwo);
        rows[0][field] =
            field === "candidateArm" ? "reference" : "b".repeat(64);
        assert.throws(
            () => evaluateResourcesStageTwo(budget, stageOne, rows),
            new RegExp(`differs from stage 1: ${field}`),
        );
    }
    assert.throws(
        () => evaluateResourcesStageTwo(budget, fixture(), stageTwo),
        /requires a stage-1 Remeasure/,
    );
});

// Functional negative control: a publisher Promise that settles before its
// listeners must fail the memory worker.
test("a real dispatch with a premature publisher Promise fails the memory worker", () => {
    const directory = mkdtempSync(join(tmpdir(), "ebexjs-memory-control-"));
    try {
        const built = fileURLToPath(
            new URL("../packages/ebexjs/ebexjs.mjs", import.meta.url),
        );
        const artifact = join(directory, "premature.mjs");
        writeFileSync(
            artifact,
            `import { createEventBus as create } from ${JSON.stringify(built)};
export function createEventBus() {
    const bus = create();
    return {
        ...bus,
        emitAsync(name, payload) {
            void bus.emitAsync(name, payload);
            return Promise.resolve();
        },
    };
}
`,
        );
        const worker = fileURLToPath(
            new URL("./resources-memory.mjs", import.meta.url),
        );
        const child = spawnSync(
            process.execPath,
            ["--expose-gc", worker, artifact],
            {
                encoding: "utf8",
                timeout: 30000,
                maxBuffer: 128 * 1024,
                killSignal: "SIGKILL",
            },
        );
        assert.equal(child.status, 1, child.stderr);
        assert.match(
            child.stderr,
            /independent pass starts and own Promise settlement/,
        );
        const trace = child.stdout
            .trimEnd()
            .split("\n")
            .map((line) => JSON.parse(line));
        assert.deepEqual(
            trace.map(({ phase, starts, ends, settled, registrations }) => [
                phase,
                starts,
                ends,
                settled,
                registrations,
            ]),
            [
                ["empty", undefined, undefined, undefined, undefined],
                ["registered", 0, 0, 0, 2],
                ["blocked", 64, 0, 64, 2],
                ["released", 64, 64, 64, 0],
            ],
        );
    } finally {
        rmSync(directory, { recursive: true, force: true });
    }
});
