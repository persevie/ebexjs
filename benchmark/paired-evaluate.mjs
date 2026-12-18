import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { expectedCalls, plans } from "./timing-profiles.mjs";

const repetitions = 5;
const stageTwoPairs = 15;
const pooledPairs = repetitions + stageTwoPairs;
const samplings = ["batch", "latency"];
const executors = ["reference", "candidate"];
const controls = ["clock-read", "empty-call"];
const sampleFields = ["returnedNs", "deliveredNs", "releasedNs", "finishedNs"];
const sha256 = /^[a-f0-9]{64}$/;
const utcTimestamp = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

const profileKey = ({ profile, mode, size }) =>
    JSON.stringify([profile, mode, size]);

export function pairedSubjectMode(scope) {
    assert.ok(
        scope === "sync-full" || scope === "async-full",
        `Unknown paired scope: ${scope}`,
    );
    return scope === "sync-full" ? "sync" : "async";
}

// A plan index names the same profile in the calibration and in both arms.
const planIndexes = new Map(
    plans.map((plan, index) => [profileKey(plan), index]),
);

function job(row, phase, sampling, repetition, executor) {
    const { count, warmup, blocks } = row.protocol[sampling];
    assert.ok(
        Number.isSafeInteger(count) &&
            count > 0 &&
            count <= 1024 &&
            [warmup, blocks].every(
                (value) =>
                    Number.isSafeInteger(value) && value > 0 && value <= 64,
            ),
        `Invalid protocol for ${row.profile}/${row.size}/${sampling}`,
    );
    return {
        phase,
        profile: row.profile,
        mode: row.mode,
        size: row.size,
        sampling,
        repetition,
        executor,
        count,
        warmup,
        blocks,
    };
}

const cellKey = ({ profile, mode, size, sampling }) =>
    JSON.stringify([profile, mode, size, sampling]);

function buildPlan(budget, scope, cells) {
    assert.equal(budget.schema, 1, "Invalid budget schema");
    assert.equal(budget.repetitions, repetitions, "Invalid repetition count");
    const mode = pairedSubjectMode(scope);
    const subject = budget.timing.filter((row) => row.mode === mode);
    const patterns = new Set(subject.map(profileKey));
    const expected = mode === "sync" ? 48 : 17;
    assert.equal(
        patterns.size,
        expected,
        `Expected ${expected} distinct ${mode} profiles`,
    );
    assert.equal(subject.length, patterns.size, `Duplicate ${mode} profile`);
    assert.ok(
        [...patterns].every((key) => planIndexes.has(key)),
        `Unexpected ${mode} profile`,
    );
    assert.deepEqual(
        budget.controls.map(({ profile, mode, size }) => [profile, mode, size]),
        controls.map((profile) => [profile, "sync", 0]),
        "Invalid control profiles",
    );
    // Stage 1 measures every cell in pairs 1-5. Stage 2 measures only the given
    // cells in pairs 6-20; the first arm keeps the same alternation formula.
    const [firstPair, lastPair] =
        cells === undefined ? [1, repetitions] : [repetitions + 1, pooledPairs];
    const runs = [];
    for (const phase of ["before", "pairs", "after"]) {
        const rows = phase === "pairs" ? subject : budget.controls;
        for (const [profileIndex, row] of rows.entries()) {
            for (const [samplingIndex, sampling] of samplings.entries()) {
                if (phase === "pairs") {
                    if (cells?.has(cellKey({ ...row, sampling })) === false)
                        continue;
                    for (
                        let repetition = firstPair;
                        repetition <= lastPair;
                        repetition++
                    ) {
                        const first =
                            (profileIndex + samplingIndex + repetition - 1) % 2;
                        runs.push(
                            job(
                                row,
                                phase,
                                sampling,
                                repetition,
                                executors[first],
                            ),
                            job(
                                row,
                                phase,
                                sampling,
                                repetition,
                                executors[1 - first],
                            ),
                        );
                    }
                    continue;
                }
                for (
                    let repetition = 1;
                    repetition <= repetitions;
                    repetition++
                ) {
                    runs.push(
                        job(row, phase, sampling, repetition, "reference"),
                    );
                }
            }
        }
    }
    return runs;
}

export function pairedPlan(budget, scope = "sync-full") {
    return buildPlan(budget, scope);
}

/** Stage 2 plan: 15 more pairs for each cell that has a stage-1 Remeasure metric. */
export function stageTwoPlan(budget, scope, cells) {
    assert.ok(
        cells instanceof Set && cells.size > 0,
        "Stage 2 needs at least one Remeasure cell",
    );
    const plan = buildPlan(budget, scope, cells);
    const planned = new Set(
        plan.filter(({ phase }) => phase === "pairs").map(cellKey),
    );
    assert.equal(planned.size, cells.size, "Unknown stage-2 cell");
    return plan;
}

/** SHA-256 of budgets.json as committed: two-space JSON with a final newline. */
/** SHA-256 of budgets.json as `budgets.mjs derive` writes it. */
export function budgetFileSha256(budget) {
    return createHash("sha256")
        .update(JSON.stringify(budget, null, 2) + "\n")
        .digest("hex");
}

// An A/A window runs the reference in both arms and has no artifact.
export function validateEnvironment(budget, header) {
    assert.equal(header?.kind, "environment", "Missing environment record");
    assert.deepEqual(
        header.environment,
        budget.environment,
        "Environment differs from the calibration",
    );
    assert.ok(
        header.candidateArm === "reference"
            ? header.artifactSha256 === null
            : typeof header.artifactSha256 === "string" &&
                  sha256.test(header.artifactSha256),
        "Invalid candidate SHA-256",
    );
    assert.ok(
        header.sources &&
            typeof header.sources === "object" &&
            !Array.isArray(header.sources),
        "Invalid source hashes",
    );
    assert.ok(
        Object.values(header.sources).every(
            (hash) => typeof hash === "string" && sha256.test(hash),
        ),
        "Invalid source SHA-256",
    );
    assert.equal(
        header.sources["benchmark/budgets.json"],
        budgetFileSha256(budget),
        "The window was not measured against these budgets",
    );
}

const validDuration = (value) => Number.isFinite(value) && value >= 0;
const positiveInt = (value) => Number.isSafeInteger(value) && value > 0;

function measure(run, expected, ordinal, pids) {
    const label = `Run ${ordinal} (${expected.profile}/${expected.size}/${expected.sampling})`;
    assert.equal(run?.kind, "run", `${label}: expected a run record`);
    assert.equal(run.ordinal, ordinal, `${label}: invalid ordinal`);
    assert.deepEqual(run.job, expected, `${label}: job differs from the plan`);
    assert.equal(
        run.planIndex,
        planIndexes.get(profileKey(expected)),
        `${label}: invalid planIndex`,
    );
    assert.equal(run.exitCode, 0, `${label}: failed process`);
    assert.ok(
        positiveInt(run.pid) && !pids.has(run.pid),
        `${label}: invalid or reused PID`,
    );
    pids.add(run.pid);
    if (Object.hasOwn(run, "startedAt")) {
        assert.ok(
            typeof run.startedAt === "string" &&
                utcTimestamp.test(run.startedAt) &&
                Number.isFinite(Date.parse(run.startedAt)),
            `${label}: invalid startedAt`,
        );
    }
    if (Object.hasOwn(run, "elapsedNs")) {
        assert.ok(
            positiveInt(run.elapsedNs),
            `${label}: invalid process elapsedNs`,
        );
    }
    assert.ok(
        Array.isArray(run.blocks) && run.blocks.length === expected.blocks,
        `${label}: incomplete block series`,
    );

    const samples = [];
    let elapsed = 0;
    const sampled = expected.sampling === "latency";
    const delivered = sampled && expectedCalls(expected).length > 0;
    for (const [index, block] of run.blocks.entries()) {
        const context = `${label}/block ${index}`;
        assert.equal(block?.kind, "block", `${context}: invalid kind`);
        assert.equal(block.block, index, `${context}: invalid block index`);
        assert.equal(
            block.operations,
            expected.count,
            `${context}: invalid operation count`,
        );
        assert.ok(
            validDuration(block.elapsedNs),
            `${context}: invalid elapsedNs`,
        );
        elapsed += block.elapsedNs;
        if (!sampled) {
            for (const field of sampleFields) {
                assert.equal(
                    block[field],
                    null,
                    `${context}: unexpected ${field}`,
                );
            }
            continue;
        }
        const blocked = expected.profile === "blocked-mutation";
        const fields = ["finishedNs", "returnedNs", "deliveredNs"];
        if (blocked) {
            fields.push("releasedNs");
        } else {
            assert.equal(
                block.releasedNs,
                null,
                `${context}: unexpected releasedNs`,
            );
        }
        for (const field of fields) {
            assert.ok(
                Array.isArray(block[field]) &&
                    block[field].length === expected.count,
                `${context}: invalid ${field} samples`,
            );
        }
        let finishedTotal = 0;
        for (let operation = 0; operation < expected.count; operation++) {
            const finished = block.finishedNs[operation];
            const returned = block.returnedNs[operation];
            const delivery = block.deliveredNs[operation];
            assert.ok(
                validDuration(finished),
                `${context}: invalid finishedNs samples`,
            );
            if (expected.mode === "sync") {
                assert.equal(
                    returned,
                    expected.profile === "errors" ? null : finished,
                    `${context}: invalid returnedNs samples`,
                );
            } else {
                assert.ok(
                    validDuration(returned) && returned <= finished,
                    `${context}: invalid returnedNs samples`,
                );
            }
            assert.ok(
                delivered
                    ? validDuration(delivery) && delivery <= finished
                    : delivery === null,
                `${context}: invalid deliveredNs samples`,
            );
            if (blocked) {
                const released = block.releasedNs[operation];
                assert.ok(
                    validDuration(released) &&
                        returned <= released &&
                        released <= delivery,
                    `${context}: invalid releasedNs samples`,
                );
            }
            finishedTotal += finished;
            samples.push(finished);
        }
        assert.ok(
            finishedTotal <= block.elapsedNs,
            `${context}: operation times exceed block time`,
        );
    }

    if (!sampled) {
        return {
            batch: positiveMeasurement(
                elapsed / (expected.count * expected.blocks),
                label,
            ),
        };
    }
    samples.sort((left, right) => left - right);
    return {
        p50: positiveMeasurement(
            samples[Math.ceil(samples.length * 0.5) - 1],
            label,
        ),
        p95: positiveMeasurement(
            samples[Math.ceil(samples.length * 0.95) - 1],
            label,
        ),
    };
}

function positiveMeasurement(value, label) {
    assert.ok(
        Number.isFinite(value) && value > 0,
        `${label}: duration must be strictly positive`,
    );
    return value;
}

// The ceiling is applied as a ratio to the reference of the same pair,
// so a host slowdown shared by both arms of a pair cancels out of the verdict.
function median(values) {
    assert.ok(values.length > 0, "Median of an empty series");
    const sorted = values.toSorted((left, right) => left - right);
    const middle = Math.floor(sorted.length / 2);
    return sorted.length % 2
        ? sorted[middle]
        : (sorted[middle - 1] + sorted[middle]) / 2;
}

// Ratios (time) and byte differences (memory) share the stage rules; a difference
// may be negative, so only finiteness is required here.
function validValues(values, count, label) {
    assert.ok(
        Array.isArray(values) && values.length === count,
        `${label}: expected ${count} paired values`,
    );
    assert.ok(
        values.every((value) => Number.isFinite(value)),
        `${label}: paired values must be finite`,
    );
}

/** R = ceiling / calibrated reference median. */
export function budgetRatio({ ceiling, reference }) {
    const ratio = ceiling / reference?.median;
    assert.ok(
        Number.isFinite(ratio) && ratio > 0,
        "Invalid ceiling or calibrated reference median",
    );
    return ratio;
}

/** Stage 1: Pass when at most one of five pairs exceeds the limit, otherwise Remeasure. */
export function stageOneVerdict(limit, values) {
    validValues(values, repetitions, "Stage 1");
    const above = values.filter((value) => value > limit).length;
    return { above, status: above <= 1 ? "Pass" : "Remeasure" };
}

/** Stage 2: the median of all 20 pooled values decides, and the verdict is final. */
export function pooledVerdict(limit, values) {
    validValues(values, pooledPairs, "Stage 2");
    const center = median(values);
    return { median: center, status: center <= limit ? "Pass" : "Fail" };
}

function orderDiagnostics(pairs) {
    return Object.fromEntries(
        executors.map((executor) => {
            const ratios = pairs
                .filter(({ first }) => first === executor)
                .map(({ ratio }) => ratio);
            return [
                executor,
                { count: ratios.length, medianRatio: median(ratios) },
            ];
        }),
    );
}

function pairsOf(attempts, metric) {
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
            ratio: candidate.values[metric] / reference.values[metric],
        });
    }
    return pairs;
}

function metricDiagnostics(pairs, limit) {
    return {
        ceiling: limit.ceiling,
        frozenReferenceMedian: limit.reference.median,
        referenceShift:
            median(pairs.map((pair) => pair.reference)) /
            limit.reference.median,
        byOrder: orderDiagnostics(pairs),
    };
}

function pairedMetric(cell, metric, attempts, limit) {
    const pairs = pairsOf(attempts, metric);
    const ratios = pairs.map(({ ratio }) => ratio);
    const limitRatio = budgetRatio(limit);
    const { above, status } = stageOneVerdict(limitRatio, ratios);
    return {
        name: `${cell.profile}/${cell.mode}/${cell.size}/${metric}`,
        cell: cellKey(cell),
        metric,
        status,
        budgetRatio: limitRatio,
        above,
        medianRatio: median(ratios),
        pairs,
        diagnostics: metricDiagnostics(pairs, limit),
    };
}

function controlDiagnostics(phase, name, attempts, metric, frozen) {
    const values = attempts.map(({ values }) => values[metric]);
    assert.equal(values.length, repetitions, `${name}: incomplete control`);
    const measured = median(values);
    return {
        phase,
        name,
        values,
        median: measured,
        frozenMedian: frozen.median,
        shift: measured / frozen.median,
    };
}

function measuredCells(budget, rows, plan) {
    assert.ok(
        Array.isArray(rows) && rows.length === plan.length + 1,
        "Incomplete or extra run records",
    );
    validateEnvironment(budget, rows[0]);
    const pids = new Set();
    const measured = plan.map((job, index) => ({
        job,
        values: measure(rows[index + 1], job, index + 1, pids),
    }));
    return Map.groupBy(measured, ({ job }) =>
        JSON.stringify([job.phase, cellKey(job)]),
    );
}

const metricsOf = (sampling) =>
    sampling === "batch" ? ["batch"] : ["p50", "p95"];

function budgetRows(budget, mode) {
    return new Map(
        [
            ...budget.controls,
            ...budget.timing.filter((row) => row.mode === mode),
        ].map((row) => [profileKey(row), row]),
    );
}

function controlsOf(cells, budgets) {
    const results = [];
    for (const attempts of cells.values()) {
        const { job } = attempts[0];
        if (job.phase === "pairs") continue;
        for (const metric of metricsOf(job.sampling)) {
            results.push(
                controlDiagnostics(
                    job.phase,
                    `reference/${job.profile}/${job.mode}/${job.size}/${metric}`,
                    attempts,
                    metric,
                    budgets.get(profileKey(job)).stats[metric],
                ),
            );
        }
    }
    return results;
}

export function evaluatePairs(budget, rows, scope = "sync-full") {
    const mode = pairedSubjectMode(scope);
    const cells = measuredCells(budget, rows, pairedPlan(budget, scope));
    const budgets = budgetRows(budget, mode);
    const metrics = [];
    for (const attempts of cells.values()) {
        const { job } = attempts[0];
        if (job.phase !== "pairs") continue;
        for (const metric of metricsOf(job.sampling)) {
            metrics.push(
                pairedMetric(
                    job,
                    metric,
                    attempts,
                    budgets.get(profileKey(job)).metrics[metric],
                ),
            );
        }
    }
    const status = metrics.every((metric) => metric.status === "Pass")
        ? "Pass"
        : "Remeasure";
    return {
        stage: 1,
        status,
        metrics,
        controls: controlsOf(cells, budgets),
    };
}

/** Cells (profile × sampling) that stage 2 measures again. */
export function remeasureCells(stageOne) {
    assert.equal(stageOne.stage, 1, "Stage 2 starts only from stage 1");
    return new Set(
        stageOne.metrics
            .filter(({ status }) => status === "Remeasure")
            .map(({ cell }) => cell),
    );
}

/** Header fields that stage 2 must share with stage 1: same host, inputs and code. */
export const sameWindowFields = ["environment", "artifactSha256", "sources"];

/**
 * Stage 2 re-evaluates stage 1 from its raw records, measures the Remeasure cells
 * in pairs 6-20 and decides each Remeasure metric by the pooled median of all 20
 * pairs. Metrics that passed stage 1 keep that verdict. The result is final.
 */
export function evaluateStageTwo(
    budget,
    stageOneRows,
    stageTwoRows,
    scope = "sync-full",
) {
    const stageOne = evaluatePairs(budget, stageOneRows, scope);
    assert.equal(
        stageOne.status,
        "Remeasure",
        "Stage 2 requires a stage-1 Remeasure",
    );
    const mode = pairedSubjectMode(scope);
    const plan = stageTwoPlan(budget, scope, remeasureCells(stageOne));
    const [first, second] = [stageOneRows[0], stageTwoRows?.[0]];
    assert.equal(second?.stage, 2, "Missing stage-2 header");
    for (const field of sameWindowFields) {
        assert.deepEqual(
            second[field],
            first[field],
            `Stage 2 differs from stage 1: ${field}`,
        );
    }
    const cells = measuredCells(budget, stageTwoRows, plan);
    const budgets = budgetRows(budget, mode);
    const added = new Map();
    for (const attempts of cells.values()) {
        const { job } = attempts[0];
        if (job.phase !== "pairs") continue;
        for (const metric of metricsOf(job.sampling)) {
            added.set(JSON.stringify([cellKey(job), metric]), {
                pairs: pairsOf(attempts, metric),
                limit: budgets.get(profileKey(job)).metrics[metric],
            });
        }
    }
    const metrics = stageOne.metrics.map((row) => {
        const stageTwo = added.get(JSON.stringify([row.cell, row.metric]));
        if (row.status === "Pass") {
            return stageTwo === undefined
                ? { ...row, decidedAt: 1 }
                : { ...row, decidedAt: 1, stageTwoPairs: stageTwo.pairs };
        }
        assert.ok(stageTwo, `${row.name}: no stage-2 pairs`);
        const pooled = [...row.pairs, ...stageTwo.pairs];
        const { median: medianRatio, status } = pooledVerdict(
            row.budgetRatio,
            pooled.map(({ ratio }) => ratio),
        );
        return {
            ...row,
            status,
            decidedAt: 2,
            stageOneStatus: row.status,
            medianRatio,
            pairs: pooled,
            diagnostics: metricDiagnostics(pooled, stageTwo.limit),
        };
    });
    return {
        stage: 2,
        status: metrics.some(({ status }) => status === "Fail")
            ? "Fail"
            : "Pass",
        metrics,
        controls: [
            ...stageOne.controls.map((row) => ({ ...row, stage: 1 })),
            ...controlsOf(cells, budgets).map((row) => ({ ...row, stage: 2 })),
        ],
    };
}
