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
    evaluateResources,
    evaluateResourcesStageTwo,
    maxChildOutput,
    remeasureResourceCells,
    resourceCommand,
    resourcePlan,
} from "./paired-resources.mjs";
import { claimStageTwo } from "./paired-stage.mjs";

const workers = {
    once: join(root, "benchmark/resources-once.mjs"),
    memory: join(root, "benchmark/resources-memory.mjs"),
};
// 15 minutes or 3 s per process, whichever is longer; 30 s per process.
const maxWindowMs = 15 * 60 * 1000;
const maxProcessMs = 3000;
const maxWorkerMs = 30_000;
function power() {
    if (process.platform !== "darwin") return null;
    const result = spawnSync("pmset", ["-g", "batt"], {
        encoding: "utf8",
        timeout: 1000,
        maxBuffer: maxChildOutput,
    });
    return result.status === 0 ? result.stdout.split("\n")[0] : null;
}

function runJob(job, ordinal, subject, timeout, host) {
    const startedAt = new Date().toISOString();
    const started = process.hrtime.bigint();
    const result = spawnSync(
        process.execPath,
        resourceCommand(job, workers[job.kind], subject),
        {
            cwd: root,
            encoding: "utf8",
            stdio: ["ignore", "pipe", "pipe"],
            timeout,
            killSignal: "SIGKILL",
            maxBuffer: maxChildOutput,
        },
    );
    return {
        kind: result.status === 0 && !result.error ? "run" : "error",
        ordinal,
        job,
        host,
        startedAt,
        elapsedNs: Number(process.hrtime.bigint() - started),
        pid: result.pid ?? null,
        exitCode: result.status,
        signal: result.signal,
        stdout: result.stdout ?? "",
        stderr: result.stderr ?? "",
        ...(result.error && {
            error: { name: result.error.name, code: result.error.code },
        }),
    };
}

function runWindow(output, artifactBytes, inputs, plan, stageOne) {
    const scratch = realpathSync(
        mkdtempSync(join(tmpdir(), "ebexjs-resources-")),
    );
    try {
        // Without an artifact both arms run the reference (an A/A window).
        let candidate = "reference";
        if (artifactBytes !== null) {
            candidate = join(scratch, "artifact.mjs");
            writeFileSync(candidate, artifactBytes, { flag: "wx" });
        }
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
                candidateArm:
                    artifactBytes === null ? "reference" : "candidate",
                environment: inputs.environment,
                power: power(),
                artifactSha256:
                    artifactBytes === null ? null : sha(artifactBytes),
                sources: inputs.sources,
                startedAt: new Date().toISOString(),
                jobs: plan.length,
            });
            const deadline =
                performance.now() +
                Math.max(maxWindowMs, plan.length * maxProcessMs);
            let snapshot = hostSnapshot();
            for (const [index, job] of plan.entries()) {
                const load = hostLoad(snapshot);
                snapshot = load.current;
                const remaining = Math.floor(deadline - performance.now());
                const row =
                    remaining <= 0
                        ? {
                              kind: "error",
                              ordinal: index + 1,
                              job,
                              error: {
                                  name: "Paired window deadline exhausted",
                              },
                          }
                        : runJob(
                              job,
                              index + 1,
                              job.executor === "candidate"
                                  ? candidate
                                  : "reference",
                              Math.min(remaining, maxWorkerMs),
                              load.host,
                          );
                save(row);
                // An incomplete process set is not a verdict.
                if (row.kind === "error") {
                    return {
                        status: "Not comparable",
                        completed: index,
                        planned: plan.length,
                        failure: row,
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
        return stageOne === undefined
            ? evaluateResources(inputs.budget, rows)
            : evaluateResourcesStageTwo(inputs.budget, stageOne.rows, rows);
    } finally {
        rmSync(scratch, { recursive: true, force: true });
    }
}

const usage =
    "Usage: node benchmark/paired-resources-run.mjs (ARTIFACT.mjs | --aa) NEW_OUTPUT_DIRECTORY [--stage2 STAGE1_DIRECTORY]";
const args = process.argv.slice(2);
const stageFlag = args.indexOf("--stage2");
const stageOneArg = stageFlag === -1 ? undefined : args[stageFlag + 1];
if (stageFlag !== -1) args.splice(stageFlag, 2);
const [artifactArg, outputArg, ...extra] = args;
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
    // --aa: an A/A window, the reference runs in both arms.
    let artifactBytes = null;
    if (artifactArg !== "--aa") {
        const artifact = resolve(artifactArg);
        assert.ok(
            artifact.endsWith(".mjs") && statSync(artifact).isFile(),
            "Use a trusted self-contained ESM artifact",
        );
        artifactBytes = readFileSync(artifact);
    }
    const inputs = readBaseline(["benchmark/paired-resources-run.mjs"]);
    const stageOne =
        stageOneArg === undefined
            ? undefined
            : claimStageTwo({
                  remeasure: (rows) =>
                      remeasureResourceCells(
                          evaluateResources(inputs.budget, rows),
                      ),
                  directory: resolve(stageOneArg),
                  output,
                  header: {
                      environment: inputs.environment,
                      artifactSha256:
                          artifactBytes === null ? null : sha(artifactBytes),
                      sources: inputs.sources,
                  },
              });
    const plan = resourcePlan(stageOne?.cells);
    report = runWindow(output, artifactBytes, inputs, plan, stageOne);
} catch (error) {
    // Trace, hash, input or order violations make the window not comparable.
    report = {
        status: "Not comparable",
        failure: { name: error.name, message: error.message },
    };
    console.error(error.message);
}
writeFileSync(
    join(output, "report.json"),
    `${JSON.stringify(report, null, 2)}\n`,
    { flag: "wx" },
);
process.exitCode = report.status === "Pass" ? 0 : 1;
