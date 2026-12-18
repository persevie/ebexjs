import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
    closeSync,
    mkdirSync,
    mkdtempSync,
    openSync,
    readFileSync,
    realpathSync,
    rmSync,
    statSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import process from "node:process";
import { readBaseline, read, root, sha } from "./baseline.mjs";
import { hostLoad, hostSnapshot } from "./host-load.mjs";
import {
    evaluatePairs,
    evaluateStageTwo,
    pairedPlan,
    pairedSubjectMode,
    remeasureCells,
    stageTwoPlan,
} from "./paired-evaluate.mjs";
import { claimStageTwo } from "./paired-stage.mjs";

const workerPath = "benchmark/timing-worker.mjs";
// A window may take 15 minutes or 0.9 s per process, the rate of a full sync stage 1.
const maxWindowMs = 15 * 60 * 1000;
const maxProcessMs = 900;
const maxWorkerMs = 30_000;
const maxOutputBytes = 256 * 1024;

const profileKey = ({ profile, mode, size }) =>
    JSON.stringify([profile, mode, size]);
const attemptKey = (planIndex, sampling, repetition) =>
    JSON.stringify([planIndex, sampling, repetition]);

function prepareJobs(budget, calibration, scope, plan) {
    const mode = pairedSubjectMode(scope);
    const controls = new Set(budget.controls.map(profileKey));
    const indices = new Map(
        calibration
            .filter((row) => row.kind === "profile")
            .map((row) => [profileKey(row), row.planIndex]),
    );
    const attempts = new Map(
        calibration
            .filter((row) => row.kind === "attempt")
            .map((row) => [
                attemptKey(row.planIndex, row.sampling, row.repetition),
                row,
            ]),
    );
    assert.ok(budget.timing.some((row) => row.mode === mode));
    const unique = new Set();
    return plan.map((job, index) => {
        const key = profileKey(job);
        const control = controls.has(key);
        if (control) {
            assert.ok(job.phase === "before" || job.phase === "after");
            assert.equal(job.executor, "reference");
        } else {
            assert.equal(job.phase, "pairs");
        }
        const planIndex = indices.get(key);
        assert.ok(Number.isInteger(planIndex), `No calibrated plan for ${key}`);
        // Every process uses the settings of all five calibration processes.
        for (
            let repetition = 1;
            repetition <= budget.repetitions;
            repetition++
        ) {
            const origin = attempts.get(
                attemptKey(planIndex, job.sampling, repetition),
            );
            assert.ok(origin, `No calibration attempt for ${key}`);
            for (const field of ["count", "warmup", "blocks"]) {
                assert.equal(
                    job[field],
                    origin[field],
                    `Calibration settings changed for ${key}`,
                );
            }
        }
        const identity = JSON.stringify([
            key,
            job.phase,
            job.sampling,
            job.repetition,
            job.executor,
        ]);
        assert.ok(!unique.has(identity), `Duplicate paired task ${identity}`);
        unique.add(identity);
        return { job, ordinal: index + 1, planIndex };
    });
}

function describeError(error) {
    return {
        name: error.name,
        code: error.code ?? null,
        message: error.message,
    };
}

function measureJob(task, artifact, timeout, seen, host) {
    const { job, planIndex } = task;
    const startedAt = new Date().toISOString();
    const started = process.hrtime.bigint();
    const result = spawnSync(
        process.execPath,
        [
            join(root, workerPath),
            planIndex,
            job.sampling,
            job.count,
            job.warmup,
            job.blocks,
            ...(job.executor === "candidate" ? [artifact] : []),
        ].map(String),
        {
            cwd: root,
            encoding: "utf8",
            stdio: ["ignore", "pipe", "pipe"],
            timeout,
            killSignal: "SIGKILL",
            maxBuffer: maxOutputBytes,
        },
    );
    const blocks = [];
    const row = {
        ...task,
        host,
        startedAt,
        elapsedNs: Number(process.hrtime.bigint() - started),
        pid: result.pid ?? null,
        exitCode: result.status,
        blocks,
    };
    try {
        for (const line of (result.stdout ?? "").split("\n")) {
            if (line.length === 0) continue;
            const block = JSON.parse(line);
            assert.equal(block.kind, "block", "Unexpected worker record");
            assert.equal(block.block, blocks.length, "Unexpected block index");
            assert.equal(block.operations, job.count, "Unexpected block size");
            assert.ok(Number.isFinite(block.elapsedNs) && block.elapsedNs > 0);
            blocks.push(block);
        }
        if (result.error) throw result.error;
        assert.equal(result.status, 0, "Worker failed");
        assert.equal(result.stderr, "", "Unexpected worker stderr");
        assert.ok(
            Number.isInteger(result.pid) &&
                result.pid > 0 &&
                !seen.has(result.pid),
            "Invalid or reused worker PID",
        );
        assert.equal(blocks.length, job.blocks, "Incomplete measured blocks");
        seen.add(result.pid);
        return { kind: "run", ...row };
    } catch (error) {
        return {
            kind: "error",
            ...row,
            signal: result.signal,
            error: describeError(result.error ?? error),
            stdout: result.stdout ?? "",
            stderr: result.stderr ?? "",
        };
    }
}

function runWindow(output, artifact, inputs, plan, scope, stageOne) {
    const artifactBytes = readFileSync(artifact);
    const artifactSha256 = sha(artifactBytes);
    const scratch = realpathSync(mkdtempSync(join(tmpdir(), "ebexjs-paired-")));
    try {
        const artifact = join(scratch, "artifact.mjs");
        writeFileSync(artifact, artifactBytes, { flag: "wx" });
        const raw = openSync(join(output, "raw.jsonl"), "wx");
        const rows = [];
        const save = (row) => {
            writeFileSync(raw, `${JSON.stringify(row)}\n`);
            rows.push(row);
        };
        try {
            save({
                kind: "environment",
                stage: stageOne === undefined ? 1 : 2,
                ...(stageOne && {
                    stageOne: {
                        directory: stageOne.directory,
                        rawSha256: stageOne.rawSha256,
                    },
                }),
                environment: inputs.environment,
                artifactSha256,
                sources: inputs.sources,
                startedAt: new Date().toISOString(),
                jobs: plan.length,
            });
            const deadline =
                performance.now() +
                Math.max(maxWindowMs, plan.length * maxProcessMs);
            const seen = new Set();
            let snapshot = hostSnapshot();
            for (const task of plan) {
                const load = hostLoad(snapshot);
                snapshot = load.current;
                const remaining = Math.floor(deadline - performance.now());
                const row =
                    remaining <= 0
                        ? {
                              kind: "error",
                              ...task,
                              error: {
                                  message: "Paired window deadline exhausted",
                              },
                          }
                        : measureJob(
                              task,
                              artifact,
                              Math.min(remaining, maxWorkerMs),
                              seen,
                              load.host,
                          );
                save(row);
                if (row.kind === "error") {
                    // An incomplete process set is not a timing verdict.
                    return {
                        status: "Not comparable",
                        completed: seen.size,
                        planned: plan.length,
                        failure: row.error,
                    };
                }
            }
        } finally {
            closeSync(raw);
        }
        for (const [path, expected] of Object.entries(inputs.sources)) {
            assert.equal(
                sha(read(path)),
                expected,
                `Input changed during run: ${path}`,
            );
        }
        assert.equal(
            sha(readFileSync(artifact)),
            artifactSha256,
            "Artifact changed during run",
        );
        assert.equal(
            sha(readFileSync(artifact)),
            artifactSha256,
            "Scratch artifact changed during run",
        );
        return stageOne === undefined
            ? evaluatePairs(inputs.budget, rows, scope)
            : evaluateStageTwo(inputs.budget, stageOne.rows, rows, scope);
    } finally {
        rmSync(scratch, { recursive: true, force: true });
    }
}

const usage =
    "Usage: node benchmark/paired-run.mjs ARTIFACT.mjs NEW_OUTPUT_DIRECTORY [sync-full|async-full] [--stage2 STAGE1_DIRECTORY]";
const args = process.argv.slice(2);
const stageFlag = args.indexOf("--stage2");
const stageOneArg = stageFlag === -1 ? undefined : args[stageFlag + 1];
if (stageFlag !== -1) args.splice(stageFlag, 2);
const [artifactArg, outputArg, scope = "sync-full", ...extra] = args;
assert.ok(
    artifactArg &&
        outputArg &&
        extra.length === 0 &&
        (stageFlag === -1 || stageOneArg),
    usage,
);
const output = resolve(outputArg);
mkdirSync(output);

let report;
try {
    pairedSubjectMode(scope);
    const artifact = resolve(artifactArg);
    assert.ok(
        artifact.endsWith(".mjs") && statSync(artifact).isFile(),
        "Use a trusted self-contained ESM artifact",
    );
    const inputs = readBaseline(["benchmark/paired-run.mjs"]);
    const stageOne =
        stageOneArg === undefined
            ? undefined
            : claimStageTwo({
                  remeasure: (rows) =>
                      remeasureCells(evaluatePairs(inputs.budget, rows, scope)),
                  directory: resolve(stageOneArg),
                  output,
                  header: {
                      environment: inputs.environment,
                      artifactSha256: sha(readFileSync(artifact)),
                      sources: inputs.sources,
                  },
              });
    const plan =
        stageOne === undefined
            ? pairedPlan(inputs.budget, scope)
            : stageTwoPlan(inputs.budget, scope, stageOne.cells);
    report = runWindow(
        output,
        artifact,
        inputs,
        prepareJobs(inputs.budget, inputs.calibration, scope, plan),
        scope,
        stageOne,
    );
    assert.equal(
        typeof report.status,
        "string",
        "The evaluator must return a status",
    );
} catch (error) {
    // Trace, hash, input or order violations make the window not comparable.
    report = { status: "Not comparable", failure: describeError(error) };
    console.error(error.message);
}
writeFileSync(
    join(output, "report.json"),
    `${JSON.stringify(report, null, 2)}\n`,
    { flag: "wx" },
);
process.exitCode = report.status === "Pass" ? 0 : 1;
