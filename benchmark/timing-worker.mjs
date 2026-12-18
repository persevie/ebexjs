import assert from "node:assert/strict";
import { argv, hrtime } from "node:process";
import { setImmediate } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { prepareCandidate } from "./subjects.mjs";
import { expectedCalls, plans, prepareProfile } from "./timing-profiles.mjs";

export function createTrace(expected, operations, lastCall) {
    const observed = new Int32Array(expected.length * operations);
    const boundaries = new Uint32Array(operations);
    let position = 0;
    let operationStart = 0;

    const record =
        lastCall === undefined
            ? (id) => {
                  observed[position++] = id;
              }
            : (id) => {
                  observed[position++] = id;
                  if (position === operationStart + expected.length) {
                      lastCall();
                  }
              };
    return {
        record,
        end(index) {
            boundaries[index] = position;
            operationStart = position;
        },
        get position() {
            return position;
        },
        validate() {
            let previous = 0;
            for (let index = 0; index < operations; index++) {
                const end = boundaries[index];
                for (let offset = 0; offset < expected.length; offset++) {
                    const actual =
                        previous + offset < end
                            ? observed[previous + offset]
                            : undefined;
                    if (actual !== expected[offset]) {
                        throw Object.assign(
                            new Error(
                                `Operation ${index}, listener ${offset}: expected ${expected[offset]}, observed ${actual}`,
                            ),
                            { code: "TRACE_MISMATCH" },
                        );
                    }
                }
                if (end - previous !== expected.length) {
                    throw Object.assign(
                        new Error(
                            `Operation ${index}: expected ${expected.length} calls, observed ${end - previous}`,
                        ),
                        { code: "TRACE_MISMATCH" },
                    );
                }
                previous = end;
            }
            if (position !== previous) {
                throw Object.assign(
                    new Error(
                        `Unexpected ${position - previous} late call(s) after final operation`,
                    ),
                    { code: "TRACE_MISMATCH" },
                );
            }
        },
    };
}

const since = (origin) => Number(hrtime.bigint() - origin);

async function runBlock(prepare, plan, operations, sampled) {
    let index = 0;
    let operationStart;
    const returnedNs = sampled ? new Array(operations).fill(null) : null;
    const deliveredNs = sampled ? new Array(operations).fill(null) : null;
    const finishedNs = sampled ? new Array(operations) : null;
    const releasedNs =
        sampled && plan.profile === "blocked-mutation"
            ? new Array(operations)
            : null;
    const expected = expectedCalls(plan);
    const trace = createTrace(
        expected,
        operations,
        sampled
            ? () => {
                  deliveredNs[index] = since(operationStart);
              }
            : undefined,
    );
    const scenario = prepare(plan, operations, trace.record);
    const callsBeforeRelease =
        scenario.release === undefined ? null : new Uint32Array(operations);
    const started = hrtime.bigint();
    for (index = 0; index < operations; index++) {
        if (sampled) {
            operationStart = hrtime.bigint();
        }
        const traceStart = callsBeforeRelease === null ? 0 : trace.position;
        try {
            const result = scenario.start(index);
            if (sampled) {
                returnedNs[index] = since(operationStart);
            }
            if (callsBeforeRelease !== null) {
                callsBeforeRelease[index] = trace.position - traceStart;
                scenario.release(index);
                if (sampled) {
                    releasedNs[index] = since(operationStart);
                }
            }
            if (plan.mode === "async") {
                await result;
            }
        } catch (error) {
            if (scenario.onError === undefined) {
                throw error;
            }
            scenario.onError(index, error);
        }
        if (sampled) {
            finishedNs[index] =
                plan.mode === "sync" && returnedNs[index] !== null
                    ? returnedNs[index]
                    : since(operationStart);
        }
        trace.end(index);
    }
    const elapsedNs = since(started);
    await setImmediate();
    callsBeforeRelease?.forEach((calls) => {
        assert.equal(
            calls,
            1,
            "only the first listener starts before opening the gate",
        );
    });
    scenario.validate?.();
    trace.validate();
    return {
        operations,
        elapsedNs,
        returnedNs,
        deliveredNs,
        releasedNs,
        finishedNs,
    };
}

async function runWorker() {
    const [
        planIndexText,
        sampling,
        countText,
        warmupText,
        blocksText,
        artifact,
    ] = argv.slice(2);
    const plan = plans[Number(planIndexText)];
    const count = Number(countText);
    const warmup = Number(warmupText);
    const blocks = Number(blocksText);
    assert.ok(plan);
    assert.ok(sampling === "batch" || sampling === "latency");
    assert.ok(Number.isInteger(count) && count > 0 && count <= 1024);
    assert.ok(count * expectedCalls(plan).length <= 8192);
    assert.ok(Number.isInteger(warmup) && warmup >= 1 && warmup <= 64);
    assert.ok(Number.isInteger(blocks) && blocks >= 1 && blocks <= 64);
    const sampled = sampling === "latency";
    // Without an artifact the worker runs the reference scenario.
    let prepare = prepareProfile;
    if (artifact !== undefined) {
        const { createEventBus } = await import(pathToFileURL(artifact).href);
        assert.equal(typeof createEventBus, "function");
        prepare = (...args) => prepareCandidate(createEventBus, ...args);
    }
    for (let block = 0; block < warmup; block++) {
        await runBlock(prepare, plan, count, sampled);
    }
    for (let block = 0; block < blocks; block++) {
        console.log(
            JSON.stringify({
                kind: "block",
                block,
                ...(await runBlock(prepare, plan, count, sampled)),
            }),
        );
    }
}

if (fileURLToPath(import.meta.url) === argv[1]) {
    try {
        await runWorker();
    } catch (error) {
        console.log(
            JSON.stringify({
                kind: "error",
                code: error.code ?? null,
                message: error.message,
            }),
        );
        throw error;
    }
}
