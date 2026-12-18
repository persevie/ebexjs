import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { gunzipSync } from "node:zlib";
import {
    budgetRatio,
    evaluatePairs,
    evaluateStageTwo,
    pairedPlan,
    pooledVerdict,
    remeasureCells,
    stageOneVerdict,
    stageTwoPlan,
} from "./paired-evaluate.mjs";
import { claimStageTwo } from "./paired-stage.mjs";

const bytes = readFileSync(new URL("./budgets.json", import.meta.url));
const budget = JSON.parse(bytes);
const calibration = gunzipSync(
    readFileSync(new URL("./baseline/timing.jsonl.gz", import.meta.url)),
)
    .toString("utf8")
    .trimEnd()
    .split("\n")
    .map((line) => JSON.parse(line));
const budgetSha256 = createHash("sha256").update(bytes).digest("hex");
const samples = Map.groupBy(
    calibration.filter(({ kind }) => kind === "block"),
    ({ planIndex, repetition, sampling }) =>
        `${planIndex}/${repetition}/${sampling}`,
);

// Stage-2 pairs 6-20 reuse the calibration blocks of repetitions 1-5 in turn.
function fixture(
    mode = "sync",
    scope,
    plan = pairedPlan(budget, scope),
    stage = 1,
) {
    const profiles = calibration.filter(
        (row) =>
            row.kind === "profile" &&
            (row.mode === mode ||
                row.profile === "clock-read" ||
                row.profile === "empty-call"),
    );
    const header = {
        kind: "environment",
        stage,
        environment: budget.environment,
        artifactSha256: "a".repeat(64),
        sources: { "benchmark/budgets.json": budgetSha256 },
    };
    const runs = plan.map((job, index) => {
        const referenceIndex = profiles.findIndex(
            ({ profile, mode, size }) =>
                profile === job.profile &&
                mode === job.mode &&
                size === job.size,
        );
        assert.ok(referenceIndex >= 0);
        const input = samples.get(
            `${profiles[referenceIndex].planIndex}/${((job.repetition - 1) % 5) + 1}/${job.sampling}`,
        );
        return {
            kind: "run",
            job,
            ordinal: index + 1,
            planIndex: profiles[referenceIndex].planIndex,
            pid: index + 100,
            exitCode: 0,
            blocks: input.map(
                ({
                    planIndex: _planIndex,
                    sampling: _sampling,
                    repetition: _repetition,
                    ...block
                }) => block,
            ),
        };
    });
    return [header, ...runs];
}

function batch(
    rows,
    { profile = "stable", size = 0, phase = "pairs", executor = "candidate" },
    values,
) {
    let runs = 0;
    for (const row of rows.slice(1)) {
        const job = row.job;
        if (
            job.profile !== profile ||
            job.size !== size ||
            job.phase !== phase ||
            job.executor !== executor ||
            job.sampling !== "batch"
        )
            continue;
        const duration = values[runs++];
        row.blocks = row.blocks.map((block) => ({
            ...block,
            elapsedNs: duration * block.operations,
        }));
    }
    assert.equal(runs, values.length);
}

const stable = (metrics) =>
    metrics.find(({ name }) => name === "stable/sync/0/batch");

for (const { mode, scope, processes, orderCount, metrics } of [
    {
        mode: "sync",
        scope: undefined,
        processes: 1000,
        orderCount: 240,
        metrics: 144,
    },
    {
        mode: "async",
        scope: "async-full",
        processes: 380,
        orderCount: 85,
        metrics: 51,
    },
]) {
    test(`${mode} plan preserves frozen inputs and balances adjacent pairs`, () => {
        const plan = pairedPlan(budget, scope);
        assert.equal(plan.length, processes);
        assert.ok(plan.slice(0, 20).every(({ phase }) => phase === "before"));
        assert.ok(plan.slice(-20).every(({ phase }) => phase === "after"));
        assert.deepEqual(
            plan.slice(0, 20).map(({ phase, ...job }) => [phase, job]),
            plan
                .slice(-20)
                .map(({ phase, ...job }) => [
                    phase === "after" ? "before" : phase,
                    job,
                ]),
        );
        const pairs = plan.slice(20, -20);
        const first = { reference: 0, candidate: 0 };
        for (let index = 0; index < pairs.length; index += 2) {
            const { executor, ...left } = pairs[index];
            const { executor: mate, ...right } = pairs[index + 1];
            assert.deepEqual(left, right);
            assert.notEqual(executor, mate);
            assert.equal(left.phase, "pairs");
            first[executor]++;
        }
        assert.deepEqual(first, {
            reference: orderCount,
            candidate: orderCount,
        });
        assert.deepEqual(
            pairs
                .filter((_, index) => index % 10 === 0)
                .map(({ profile, mode, size, sampling, repetition }) => [
                    profile,
                    mode,
                    size,
                    sampling,
                    repetition,
                ]),
            budget.timing
                .filter((row) => row.mode === mode)
                .flatMap(({ profile, mode, size }) =>
                    ["batch", "latency"].map((sampling) => [
                        profile,
                        mode,
                        size,
                        sampling,
                        1,
                    ]),
                ),
        );
        for (const row of plan) {
            const profile = [...budget.controls, ...budget.timing].find(
                (item) =>
                    item.profile === row.profile &&
                    item.mode === row.mode &&
                    item.size === row.size,
            );
            assert.deepEqual(
                { count: row.count, warmup: row.warmup, blocks: row.blocks },
                profile.protocol[row.sampling],
            );
        }
    });

    test(`archived ${mode} blocks reproduce every historical metric as an A/A pass`, () => {
        const result = evaluatePairs(budget, fixture(mode, scope), scope);
        assert.equal(result.stage, 1);
        assert.equal(result.status, "Pass");
        assert.equal(result.metrics.length, metrics);
        assert.equal(result.controls.length, 12);
        for (const row of result.metrics) {
            const [profile, mode, size, metric] = row.name.split("/");
            const expected = budget.timing.find(
                (item) =>
                    item.profile === profile &&
                    item.mode === mode &&
                    item.size === Number(size),
            ).metrics[metric];
            assert.deepEqual(
                row.pairs.map(({ candidate }) => candidate),
                expected.reference.values,
            );
            assert.deepEqual(
                row.pairs.map(({ reference }) => reference),
                expected.reference.values,
            );
            assert.equal(
                row.budgetRatio,
                expected.ceiling / expected.reference.median,
            );
            assert.ok(row.budgetRatio > 1);
            assert.equal(row.status, "Pass");
            assert.equal(row.above, 0);
            assert.equal(row.medianRatio, 1);
            assert.equal(row.diagnostics.referenceShift, 1);
        }
        for (const row of result.controls) {
            assert.equal(row.shift, 1);
            assert.equal(row.median, row.frozenMedian);
        }
    });
}

test("async latency requires the return mark and a correctly ordered barrier mark", () => {
    const scope = "async-full";
    const rows = fixture("async", scope);
    const first = (profile) =>
        rows.find(
            ({ job }) => job?.profile === profile && job.sampling === "latency",
        ).blocks[0];
    const errors = first("errors");
    const returned = errors.returnedNs[0];
    errors.returnedNs[0] = null;
    assert.throws(
        () => evaluatePairs(budget, rows, scope),
        /invalid returnedNs/,
    );
    errors.returnedNs[0] = returned;

    const blocked = first("blocked-mutation");
    blocked.releasedNs[0] = blocked.deliveredNs[0] + 1;
    assert.throws(
        () => evaluatePairs(budget, rows, scope),
        /invalid releasedNs/,
    );
    blocked.releasedNs[0] = blocked.returnedNs[0] - 1;
    assert.throws(
        () => evaluatePairs(budget, rows, scope),
        /invalid releasedNs/,
    );
    assert.throws(() => evaluatePairs(budget, rows), /extra run records/);
    assert.throws(() => pairedPlan(budget, "all"), /Unknown paired scope/);
});

const stableBatch = budget.timing.find(
    ({ profile, mode, size }) =>
        profile === "stable" && mode === "sync" && size === 0,
).metrics.batch;
const stableLimit = stableBatch.ceiling / stableBatch.reference.median;
const reference = { executor: "reference" };

function stableRow(candidate, referenceValues) {
    const rows = fixture();
    batch(rows, {}, candidate);
    batch(rows, reference, referenceValues);
    const result = evaluatePairs(budget, rows);
    return { result, row: stable(result.metrics) };
}

test("stage 1 counts pairs above R and never fails a row", () => {
    // The limit itself passes. Ratios built from raw blocks are rounded, so the
    // full path below stays just under the limit for any calibration.
    assert.deepEqual(stageOneVerdict(stableLimit, Array(5).fill(stableLimit)), {
        above: 0,
        status: "Pass",
    });
    const base = 1024;
    const at = stableLimit * base * (1 - 1e-9);
    for (const [factors, above, expected] of [
        [[1, 1, 1, 1, 1], 0, "Pass"],
        [[3, 1, 1, 1, 1], 1, "Pass"],
        [[1, 1.2, 1, 1.2, 1], 2, "Remeasure"],
        [[1.1, 1.1, 1.1, 1.1, 1.1], 5, "Remeasure"],
    ]) {
        const { result, row } = stableRow(
            factors.map((factor) => factor * at),
            Array(5).fill(base),
        );
        assert.equal(row.budgetRatio, stableLimit);
        assert.equal(row.above, above, `${factors}`);
        assert.equal(row.status, expected);
        assert.equal(result.status, expected);
    }
});

test("a host slowdown shared by both arms of every pair does not fail a row", () => {
    const frozen = stableBatch.reference.median;
    const slow = Array(5).fill(10 * frozen);
    const { result, row } = stableRow(slow, slow);
    assert.ok(10 * frozen > stableBatch.ceiling);
    assert.equal(result.status, "Pass");
    assert.equal(row.above, 0);
    assert.equal(row.medianRatio, 1);
    assert.equal(row.diagnostics.referenceShift, 10);
});

test("a slow reference arm is reported as a diagnostic and never fails the candidate", () => {
    const { result, row } = stableRow(
        [10, 20, 30, 40, 50],
        [200, 400, 600, 800, 1000],
    );
    assert.equal(result.status, "Pass");
    assert.deepEqual(
        row.pairs.map(({ ratio }) => ratio),
        [0.05, 0.05, 0.05, 0.05, 0.05],
    );
    assert.equal(
        row.diagnostics.referenceShift,
        600 / stableBatch.reference.median,
    );
    assert.deepEqual(row.diagnostics.byOrder, {
        reference: { count: 3, medianRatio: 0.05 },
        candidate: { count: 2, medianRatio: 0.05 },
    });
    assert.deepEqual(
        row.pairs.map(({ repetition, first }) => [repetition, first]),
        [
            [1, "reference"],
            [2, "candidate"],
            [3, "reference"],
            [4, "candidate"],
            [5, "reference"],
        ],
    );
});

test("start and end controls are diagnostics, not window gates", () => {
    for (const [profile, phase] of [
        ["clock-read", "before"],
        ["empty-call", "after"],
    ]) {
        const rows = fixture();
        batch(rows, { ...reference, profile, phase }, Array(5).fill(1000));
        const result = evaluatePairs(budget, rows);
        assert.equal(result.status, "Pass");
        const changed = result.controls.filter(({ shift }) => shift !== 1);
        assert.deepEqual(
            changed.map((item) => [item.phase, item.name, item.median]),
            [[phase, `reference/${profile}/sync/0/batch`, 1000]],
        );
    }
});

test("the pooled stage-2 median decides the final verdict at the boundary", () => {
    const limit = 2.5;
    const pooled = (low, high, middle) => [
        ...Array(9).fill(low),
        middle[0],
        middle[1],
        ...Array(9).fill(high),
    ];
    for (const [ratios, expected] of [
        [pooled(1, 9, [2.5, 2.5]), "Pass"],
        [pooled(1, 9, [2.4, 2.6]), "Pass"],
        [pooled(1, 9, [2.5, 2.6]), "Fail"],
        [pooled(2.6, 2.6, [2.6, 2.6]), "Fail"],
    ]) {
        assert.equal(pooledVerdict(limit, ratios).status, expected);
    }
    assert.equal(pooledVerdict(limit, pooled(1, 9, [2.4, 2.6])).median, 2.5);
    assert.throws(
        () => pooledVerdict(limit, Array(19).fill(1)),
        /expected 20 paired values/,
    );
    assert.throws(
        () => pooledVerdict(limit, [...Array(19).fill(1), NaN]),
        /must be finite/,
    );
    assert.throws(
        () => stageOneVerdict(limit, Array(6).fill(1)),
        /expected 5 paired values/,
    );
    assert.throws(
        () => stageOneVerdict(limit, [1, 1, 1, 1, Infinity]),
        /must be finite/,
    );
    assert.throws(
        () => budgetRatio({ ceiling: 10, reference: { median: 0 } }),
        /Invalid ceiling/,
    );
});

test("a zero latency tick remains valid, while corrupted evidence is rejected", () => {
    const baseline = fixture();
    const latency = baseline.findIndex(
        (row) => row.job?.sampling === "latency",
    );
    const withBlock = (rows, index, modify) => {
        const target = rows[index];
        const blocks = structuredClone(target.blocks);
        modify(blocks);
        rows[index] = { ...target, blocks };
    };
    const valid = [...baseline];
    withBlock(valid, latency, ([block]) => {
        block.returnedNs[0] = 0;
        block.finishedNs[0] = 0;
    });
    assert.equal(evaluatePairs(budget, valid).status, "Pass");

    for (const [message, corrupt] of [
        [/extra run records/, (rows) => rows.pop()],
        [
            /Environment differs/,
            (rows) => {
                rows[0] = {
                    ...rows[0],
                    environment: { ...rows[0].environment, node: "22" },
                };
            },
        ],
        [
            /not measured against these budgets/,
            (rows) => {
                rows[0] = {
                    ...rows[0],
                    sources: {
                        ...rows[0].sources,
                        "benchmark/budgets.json": "0".repeat(64),
                    },
                };
            },
        ],
        [
            /invalid ordinal/,
            (rows) => {
                [rows[21], rows[22]] = [rows[22], rows[21]];
            },
        ],
        [
            /job differs/,
            (rows) => {
                rows[21] = {
                    ...rows[21],
                    job: { ...rows[21].job, warmup: 32 },
                };
            },
        ],
        [
            /invalid or reused PID/,
            (rows) => {
                rows[2] = { ...rows[2], pid: rows[1].pid };
            },
        ],
        [
            /invalid planIndex/,
            (rows) => {
                rows[22] = { ...rows[22], planIndex: -1 };
            },
        ],
        [
            /failed process/,
            (rows) => {
                rows[22] = { ...rows[22], exitCode: 1 };
            },
        ],
        [
            /invalid startedAt/,
            (rows) => {
                rows[22] = { ...rows[22], startedAt: "yesterday" };
            },
        ],
        [
            /incomplete block series/,
            (rows) => withBlock(rows, 1, (blocks) => blocks.pop()),
        ],
        [
            /invalid block index/,
            (rows) => withBlock(rows, 1, (blocks) => blocks.reverse()),
        ],
        [
            /invalid operation count/,
            (rows) => withBlock(rows, 1, ([block]) => block.operations--),
        ],
        [
            /unexpected returnedNs/,
            (rows) =>
                withBlock(rows, 1, ([block]) => {
                    block.returnedNs = [];
                }),
        ],
        [
            /invalid finishedNs samples/,
            (rows) =>
                withBlock(rows, latency, ([block]) => {
                    block.finishedNs[0] = NaN;
                }),
        ],
        [
            /invalid deliveredNs samples/,
            (rows) =>
                withBlock(rows, latency, ([block]) => {
                    block.deliveredNs[0] = 1;
                }),
        ],
        [
            /invalid returnedNs samples/,
            (rows) =>
                withBlock(rows, latency, ([block]) => {
                    block.returnedNs[0] = null;
                }),
        ],
        [
            /exceed block time/,
            (rows) =>
                withBlock(rows, latency, ([block]) => {
                    block.elapsedNs = 0;
                }),
        ],
    ]) {
        const rows = [...baseline];
        corrupt(rows);
        assert.throws(() => evaluatePairs(budget, rows), message);
    }
});

const stableCell = JSON.stringify(["stable", "sync", 0, "batch"]);
const latencyCell = JSON.stringify(["register", "sync", 64, "latency"]);

test("the stage-2 plan measures only the given cells in 15 alternating pairs", () => {
    const plan = stageTwoPlan(
        budget,
        "sync-full",
        new Set([stableCell, latencyCell]),
    );
    const pairs = plan.filter(({ phase }) => phase === "pairs");
    assert.equal(plan.filter(({ phase }) => phase === "before").length, 20);
    assert.equal(plan.filter(({ phase }) => phase === "after").length, 20);
    assert.equal(pairs.length, 2 * 15 * 2);
    for (const cell of [stableCell, latencyCell]) {
        const [profile, mode, size, sampling] = JSON.parse(cell);
        const runs = pairs.filter(
            (job) =>
                job.profile === profile &&
                job.mode === mode &&
                job.size === size &&
                job.sampling === sampling,
        );
        assert.deepEqual(
            [...new Set(runs.map(({ repetition }) => repetition))],
            Array.from({ length: 15 }, (_, index) => index + 6),
        );
        const firsts = runs
            .filter((_, index) => index % 2 === 0)
            .map(({ executor }) => executor);
        for (let index = 1; index < firsts.length; index++) {
            assert.notEqual(firsts[index], firsts[index - 1]);
        }
        // Pair 6 continues the stage-1 alternation of pairs 1-5.
        const stageOne = pairedPlan(budget).filter(
            (job) =>
                job.phase === "pairs" &&
                job.profile === profile &&
                job.size === size &&
                job.sampling === sampling,
        );
        assert.notEqual(firsts[0], stageOne.at(-2).executor);
    }
    assert.throws(
        () => stageTwoPlan(budget, "sync-full", new Set()),
        /at least one Remeasure cell/,
    );
    assert.throws(
        () =>
            stageTwoPlan(
                budget,
                "sync-full",
                new Set([JSON.stringify(["stable", "sync", 3, "batch"])]),
            ),
        /Unknown stage-2 cell/,
    );
});

function remeasuredStableWindow() {
    const base = 1024;
    const above = stableLimit * base * 1.1;
    const stageOne = fixture();
    batch(stageOne, {}, Array(5).fill(above));
    batch(stageOne, reference, Array(5).fill(base));
    const cells = remeasureCells(evaluatePairs(budget, stageOne));
    const stageTwo = fixture(
        "sync",
        "sync-full",
        stageTwoPlan(budget, "sync-full", cells),
        2,
    );
    batch(stageTwo, reference, Array(15).fill(base));
    return { stageOne, stageTwo, cells, base, above };
}

test("stage 2 pools all 20 pairs and decides only the Remeasure metric", () => {
    const { stageOne, stageTwo, cells, base, above } = remeasuredStableWindow();
    assert.deepEqual([...cells], [stableCell]);
    for (const [candidate, expected] of [
        [base, "Pass"],
        [above, "Fail"],
    ]) {
        batch(stageTwo, {}, Array(15).fill(candidate));
        const result = evaluateStageTwo(budget, stageOne, stageTwo);
        const row = stable(result.metrics);
        assert.equal(result.stage, 2);
        assert.equal(result.status, expected);
        assert.equal(row.status, expected);
        assert.equal(row.decidedAt, 2);
        assert.equal(row.stageOneStatus, "Remeasure");
        assert.equal(row.above, 5);
        assert.deepEqual(
            row.pairs.map(({ repetition }) => repetition),
            Array.from({ length: 20 }, (_, index) => index + 1),
        );
        // Batch values pass through per-block sums, so compare within 1e-12.
        const close = (actual, target) =>
            assert.ok(Math.abs(actual / target - 1) < 1e-12, `${actual}`);
        for (const { ratio } of row.pairs.slice(0, 5))
            close(ratio, above / base);
        close(row.medianRatio, expected === "Pass" ? 1 : above / base);
        const others = result.metrics.filter((metric) => metric !== row);
        assert.equal(others.length, 143);
        assert.ok(
            others.every(
                ({ status, decidedAt }) => status === "Pass" && decidedAt === 1,
            ),
        );
        assert.equal(
            result.controls.filter(({ stage }) => stage === 2).length,
            12,
        );
    }
});

test("stage 2 rejects a different window, a missing header and a passed stage 1", () => {
    const { stageOne, stageTwo } = remeasuredStableWindow();
    for (const [field, value] of [
        ["artifactSha256", "b".repeat(64)],
        ["sources", { ...stageTwo[0].sources, extra: "c".repeat(64) }],
    ]) {
        const rows = [{ ...stageTwo[0], [field]: value }, ...stageTwo.slice(1)];
        assert.throws(
            () => evaluateStageTwo(budget, stageOne, rows),
            new RegExp(`differs from stage 1: ${field}`),
        );
    }
    assert.throws(
        () =>
            evaluateStageTwo(budget, stageOne, [
                { ...stageTwo[0], stage: 1 },
                ...stageTwo.slice(1),
            ]),
        /Missing stage-2 header/,
    );
    assert.throws(
        () => evaluateStageTwo(budget, stageOne, stageTwo.slice(0, -1)),
        /extra run records/,
    );
    assert.throws(
        () => evaluateStageTwo(budget, fixture(), stageTwo),
        /requires a stage-1 Remeasure/,
    );
});

test("a stage-1 window admits exactly one stage 2 and never a third stage", () => {
    const directory = mkdtempSync(join(tmpdir(), "ebexjs-stage-"));
    try {
        const { stageOne, stageTwo, cells } = remeasuredStableWindow();
        const header = stageOne[0];
        const write = (rows) =>
            writeFileSync(
                join(directory, "raw.jsonl"),
                rows.map((row) => JSON.stringify(row)).join("\n") + "\n",
            );
        const claim = (changes = {}) =>
            claimStageTwo({
                remeasure: (rows) =>
                    remeasureCells(evaluatePairs(budget, rows)),
                directory,
                output: "stage-2",
                header: { ...header, ...changes },
            });

        write(fixture());
        assert.throws(() => claim(), /nothing to remeasure/);
        write(stageOne);
        assert.throws(
            () => claim({ artifactSha256: "b".repeat(64) }),
            /differs from stage 1: artifactSha256/,
        );
        assert.deepEqual(claim().cells, cells);
        assert.throws(() => claim(), { code: "EEXIST" });
        rmSync(join(directory, "stage-2.lock"));
        write(stageTwo);
        assert.throws(() => claim(), /starts only from a stage-1 window/);
    } finally {
        rmSync(directory, { recursive: true, force: true });
    }
});
