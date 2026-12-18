import assert from "node:assert/strict";
import { hrtime } from "node:process";
import { pathToFileURL } from "node:url";

// SUBJECT is "reference" or the path of the package ESM under test.
const [subject, mode, sizeText, operationsText] = process.argv.slice(2);
const size = Number(sizeText);
const operations = Number(operationsText);
const observedBlocks = 3;
assert.ok(subject);
assert.ok(["batch", "latency"].includes(mode));
assert.ok(Number.isInteger(size) && size >= 0 && size <= 1024);
assert.ok(Number.isInteger(operations) && operations >= 1 && operations <= 512);
assert.ok(size * operations <= 8192);

const payload = Object.freeze({ id: 1 });
const event = "resource-once";
const createEventBus =
    subject === "reference"
        ? undefined
        : (await import(pathToFileURL(subject).href)).createEventBus;

function directFixture() {
    let active = 0;
    const listeners = [];
    return {
        on(callback) {
            listeners.push(callback);
            active++;
        },
        publish() {
            for (let id = 0; id < listeners.length; id++) {
                const callback = listeners[id];
                listeners[id] = undefined;
                active--;
                callback(payload);
            }
            listeners.length = 0;
        },
        count: () => active,
    };
}

function candidateFixture() {
    const bus = createEventBus();
    return {
        on: (callback) => bus.once(event, callback, { priority: 0 }),
        publish: () => bus.emit(event, payload),
        count: () => bus.listenerCount(event),
    };
}

function prepare(verifyBeforeCallback) {
    const fixture =
        createEventBus === undefined ? directFixture() : candidateFixture();
    const trace = new Uint16Array(size);
    let calls = 0;
    let wrongPayload = 0;
    let removeBeforeCall = true;

    for (let id = 0; id < size; id++) {
        fixture.on((data) => {
            if (data !== payload) wrongPayload++;
            if (verifyBeforeCallback && fixture.count() !== size - calls - 1) {
                removeBeforeCall = false;
            }
            trace[calls++] = id;
        });
    }
    assert.equal(
        fixture.count(),
        size,
        "registration count before publication",
    );

    return {
        publish: fixture.publish,
        verifyFirst() {
            assert.equal(calls, size, "call count (also detects overflow)");
            assert.equal(wrongPayload, 0, "payload reference identity");
            assert.ok(
                removeBeforeCall,
                "once must be removed before its callback",
            );
            assert.equal(fixture.count(), 0, "count after first publication");
            const seen = new Uint8Array(size);
            let mismatch;
            for (let index = 0; index < trace.length; index++) {
                const id = trace[index];
                assert.ok(
                    id < size && seen[id] === 0,
                    `invalid or repeated ID ${id}`,
                );
                seen[id] = 1;
                if (!mismatch && id !== index) {
                    mismatch = { index, expected: index, actual: id };
                }
            }
            return mismatch;
        },
        verifyEmpty() {
            assert.equal(
                calls,
                size,
                "second publication must have no callbacks",
            );
            assert.equal(fixture.count(), 0);
        },
    };
}

function timeBatch(fixtures) {
    const start = hrtime.bigint();
    for (const fixture of fixtures) fixture.publish();
    return Number(hrtime.bigint() - start);
}

function timeLatencies(fixtures) {
    const times = new Float64Array(fixtures.length);
    for (let index = 0; index < fixtures.length; index++) {
        const start = hrtime.bigint();
        fixtures[index].publish();
        times[index] = Number(hrtime.bigint() - start);
    }
    return Array.from(times);
}

async function runBlock() {
    const fixtures = Array.from({ length: operations }, () => prepare(false));
    const times =
        mode === "batch" ? timeBatch(fixtures) : timeLatencies(fixtures);
    let firstMismatch;
    for (const [operation, fixture] of fixtures.entries()) {
        const mismatch = fixture.verifyFirst();
        if (mismatch && !firstMismatch)
            firstMismatch = { operation, ...mismatch };
        await fixture.publish();
        fixture.verifyEmpty();
    }
    assert.equal(firstMismatch, undefined, "FIFO");
    return { times, firstMismatch };
}

const lifecycleCheck = prepare(true);
await lifecycleCheck.publish();
const lifecycleMismatch = lifecycleCheck.verifyFirst();
assert.equal(lifecycleMismatch, undefined, "FIFO");
await lifecycleCheck.publish();
lifecycleCheck.verifyEmpty();
await runBlock();
const blocks = [];
for (let index = 1; index <= observedBlocks; index++) {
    const block = await runBlock();
    blocks.push(block.times);
    console.log(JSON.stringify({ type: "block", index, ...block }));
}

const sorted = mode === "latency" ? blocks.flat().sort((a, b) => a - b) : [];
const quantile = (fraction) => sorted[Math.ceil(fraction * sorted.length) - 1];
console.log(
    JSON.stringify({
        type: "result",
        status: "Pass",
        unit: "ns",
        size,
        operationsPerBlock: operations,
        blocks: observedBlocks,
        calls: size * operations * observedBlocks,
        secondPassCalls: 0,
        p50: mode === "latency" ? quantile(0.5) : undefined,
        p95: mode === "latency" ? quantile(0.95) : undefined,
    }),
);
