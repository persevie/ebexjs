import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { observeResources } from "./async-resources.mjs";
import { createEventBus } from "../subject.mjs";

assert.equal(typeof globalThis.gc, "function", "Run with --expose-gc");

const event = "document.changed";
const sentinelEvent = "document.open";
const waves = 64;
const checkpointSize = 16;
const collectionAttempts = 8;

function subscribe(bus, work, method, name, label, options, deliver) {
    const capture = { label };
    const callback = (payload) =>
        work.outside(() => deliver(capture.label, payload));
    const stop = work.run(() => bus[method](name, callback, options));
    return {
        stop,
        refs: [
            [`${label} callback`, new WeakRef(callback)],
            [`${label} capture`, new WeakRef(capture)],
        ],
    };
}

function observeSettlement(publication) {
    const result = { publication, outcome: ["pending"] };
    void publication.then(
        (value) => (result.outcome = ["fulfilled", value]),
        (error) => (result.outcome = ["rejected", error]),
    );
    return result;
}

function startPublication(bus, work, wave, pass, payloadRefs) {
    const payload = { wave, pass };
    payloadRefs.set(pass, new WeakRef(payload));
    return observeSettlement(work.run(() => bus.emitAsync(event, payload)));
}

async function runWave(bus, work, signal, wave, previousStops) {
    const gates = new Map([
        ["first", Promise.withResolvers()],
        ["second", Promise.withResolvers()],
    ]);
    const payloadRefs = new Map();
    const trace = [];
    const deliver = (label, payload) => {
        trace.push(`${label}/${payload.pass}`);
        assert.equal(payload, payloadRefs.get(payload.pass)?.deref(), label);
    };
    const waiting = subscribe(
        bus,
        work,
        "on",
        event,
        `${wave}/wait`,
        { priority: 1, signal },
        (label, payload) => {
            deliver(label, payload);
            return gates.get(payload.pass).promise;
        },
    );
    const removed = subscribe(
        bus,
        work,
        "on",
        event,
        `${wave}/removed`,
        { signal },
        deliver,
    );
    const once = subscribe(
        bus,
        work,
        "once",
        event,
        `${wave}/once`,
        { signal },
        deliver,
    );
    const label = `wave ${wave}`;

    try {
        work.run(() => {
            for (const stop of previousStops) stop();
        });
        assert.equal(bus.listenerCount(event), 3, `${label}: new generation`);
        const first = startPublication(bus, work, wave, "first", payloadRefs);
        assert.deepEqual(
            trace,
            [`${wave}/wait/first`],
            `${label}: first start`,
        );
        const second = startPublication(bus, work, wave, "second", payloadRefs);
        const bothStarted = [`${wave}/wait/first`, `${wave}/wait/second`];
        assert.deepEqual(trace, bothStarted, `${label}: second start`);
        work.assertPending(label);
        work.run(removed.stop);
        assert.equal(bus.listenerCount(event), 2, `${label}: waiting`);

        gates.get("second").resolve();
        await setImmediate();
        const expected = [...bothStarted, `${wave}/once/second`];
        assert.deepEqual(
            trace,
            expected,
            `${label}: second passes the barrier`,
        );
        assert.deepEqual(second.outcome, ["fulfilled", undefined], label);
        assert.deepEqual(first.outcome, ["pending"], label);
        assert.equal(bus.listenerCount(event), 1, `${label}: once consumed`);

        gates.get("first").resolve();
        await setImmediate();
        assert.deepEqual(trace, expected, `${label}: first passes the barrier`);
        assert.deepEqual(first.outcome, ["fulfilled", undefined], label);
        work.run(() => bus.clear(event));
        assert.equal(bus.listenerCount(event), 0, `${label}: cleared name`);
        assert.equal(bus.listenerCount(), 1, `${label}: only sentinel remains`);
        work.assertTasks(label);
        work.assertDrained(label);

        return {
            stops: [waiting.stop, removed.stop, once.stop],
            publications: [first.publication, second.publication],
            refs: [
                ...waiting.refs,
                ...removed.refs,
                ...once.refs,
                [`${wave}/first payload`, payloadRefs.get("first")],
                [`${wave}/second payload`, payloadRefs.get("second")],
            ],
        };
    } finally {
        for (const gate of gates.values()) gate.resolve();
    }
}

async function assertCollected(references, wave) {
    let remaining = references;
    for (let attempt = 0; attempt < collectionAttempts; attempt++) {
        await setImmediate();
        globalThis.gc();
        remaining = remaining.filter(([, ref]) => ref.deref() !== undefined);
        if (remaining.length === 0) return;
    }
    assert.fail(
        `checkpoint ${wave}: ${remaining.length} objects still reachable after ${collectionAttempts} GC turns (${remaining
            .slice(0, 8)
            .map(([label]) => label)
            .join(", ")})`,
    );
}

test(
    "repeated async waves release retired objects and drain work on a live bus",
    { timeout: 10000 },
    async (context) => {
        const bus = createEventBus();
        const controller = new AbortController();
        const { signal } = controller;
        const work = observeResources();
        const stops = [];
        const publications = [];
        const refs = [];

        try {
            const sentinel = subscribe(
                bus,
                work,
                "on",
                sentinelEvent,
                "sentinel",
                { signal },
                () => {},
            );
            for (let wave = 1; wave <= waves; wave++) {
                const retired = await runWave(
                    bus,
                    work,
                    signal,
                    wave,
                    wave % checkpointSize === 1 ? stops : [],
                );
                stops.push(...retired.stops);
                publications.push(...retired.publications);
                refs.push(...retired.refs);
                if (wave % checkpointSize !== 0) continue;

                await assertCollected(refs, wave);
                for (const [label, ref] of sentinel.refs) {
                    assert.ok(ref.deref(), `${label} must remain reachable`);
                }
                assert.equal(signal.aborted, false, `checkpoint ${wave}`);
                work.assertTasks(`checkpoint ${wave}`);
                work.assertDrained(`checkpoint ${wave}`);
                context.diagnostic(
                    `Checkpoint ${wave}: ${refs.length} objects collected; ${stops.length} retired stops and ${publications.length} publisher Promises kept; zero pending Promise resources and extra task types`,
                );
            }
            work.run(() => {
                for (const stop of stops) stop();
                controller.abort();
            });
            assert.equal(
                bus.listenerCount(sentinelEvent),
                0,
                "sentinel aborted",
            );
            assert.equal(bus.listenerCount(), 0, "bus drained");
            await Promise.all(publications);
            work.assertTasks("after final abort");
            work.assertDrained("after final abort");
        } finally {
            bus.clear();
            work.close();
        }
    },
);
