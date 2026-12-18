import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import { pathToFileURL } from "node:url";

// SUBJECT is "reference" or the path of the package ESM under test.
const [subject] = process.argv.slice(2);
assert.ok(subject);
const createEventBus =
    subject === "reference"
        ? undefined
        : (await import(pathToFileURL(subject).href)).createEventBus;
assert.equal(
    typeof global.gc,
    "function",
    "Memory series requires --expose-gc",
);

const publications = 64;
const payloadLength = 16_384;
const removedCaptureLength = 262_144;
const event = "resource-memory";
const write = (value) => console.log(JSON.stringify(value));

function directFixture() {
    const records = [];
    return {
        on(listener) {
            const record = { active: true, listener };
            records.push(record);
            return () => {
                record.active = false;
                records.splice(records.indexOf(record), 1);
            };
        },
        async publish(payload) {
            for (const record of records.slice()) {
                if (record.active) await record.listener(payload);
            }
        },
        clear: () => (records.length = 0),
        count: () => records.length,
    };
}

function candidateFixture() {
    const bus = createEventBus();
    return {
        on: (callback) => bus.on(event, callback, { priority: 0 }),
        publish: (payload) => bus.emitAsync(event, payload),
        clear: () => bus.clear(),
        count: () => bus.listenerCount(event),
    };
}

function snapshot(phase, state) {
    global.gc();
    const { heapUsed, rss } = process.memoryUsage();
    write({ type: "snapshot", phase, heapUsed, rss, ...state });
}

async function exercise(measure) {
    const fixture =
        createEventBus === undefined ? directFixture() : candidateFixture();
    const started = new Uint8Array(publications);
    const ended = new Uint8Array(publications);
    const gate = Promise.withResolvers();
    let settled = 0;
    let removedCalls = 0;
    let replacementCalls = 0;
    const state = () => ({
        starts: started.reduce((sum, count) => sum + count, 0),
        ends: ended.reduce((sum, count) => sum + count, 0),
        settled,
        registrations: fixture.count(),
        removedCalls,
        replacementCalls,
    });

    fixture.on(async ({ id, values }) => {
        started[id]++;
        await gate.promise;
        assert.equal(values.length, payloadLength);
        assert.equal(values[0], id);
        assert.equal(values[payloadLength - 1], id);
        ended[id]++;
    });
    const removed = (capture) => () => {
        removedCalls += capture[capture.length - 1];
    };
    let stop = fixture.on(removed(new Array(removedCaptureLength).fill(1)));

    assert.equal(fixture.count(), 2);
    if (measure) snapshot("registered", state());

    const pending = Array.from({ length: publications }, (_, id) =>
        fixture
            .publish({ id, values: new Array(payloadLength).fill(id) })
            .then(() => settled++),
    );

    let blocked;
    try {
        await setImmediate();
        stop();
        stop = undefined;
        fixture.on(() => replacementCalls++);
        blocked = state();
        if (measure) snapshot("blocked", blocked);
        assert.equal(blocked.ends, 0, "listener ended at a closed gate");
        assert.equal(blocked.registrations, 2);
        assert.equal(blocked.removedCalls + blocked.replacementCalls, 0);
    } finally {
        gate.resolve();
        await Promise.all(pending);
        fixture.clear();
    }

    for (let id = 0; id < publications; id++) {
        assert.equal(started[id], 1, `starts for publication ${id}`);
        assert.equal(ended[id], 1, `ends for publication ${id}`);
    }
    const released = state();
    assert.equal(released.settled, publications);
    assert.equal(released.registrations, 0);
    assert.equal(released.removedCalls + released.replacementCalls, 0);
    return { blocked, released };
}

await exercise(false);
await setImmediate();
snapshot("empty");
const { blocked, released } = await exercise(true);
await setImmediate();
snapshot("released", released);

assert.ok(
    blocked.starts === publications && blocked.settled === 0,
    "independent pass starts and own Promise settlement",
);
write({
    type: "result",
    status: "Pass",
    publications,
    payloadLength,
    removedCaptureLength,
    gcPerSnapshot: 1,
});
