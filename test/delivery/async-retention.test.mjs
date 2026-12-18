import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { createEventBus } from "../subject.mjs";

assert.equal(typeof globalThis.gc, "function", "Run with --expose-gc");
assert.equal(typeof createEventBus, "function");

const event = "document.changed";
const collectionAttempts = 8;

function tracked(bus, method, label, makeListener, options) {
    const capture = { label };
    const listener = makeListener(capture);
    return {
        stop: bus[method](event, listener, options),
        refs: [
            [`${label} callback`, new WeakRef(listener)],
            [`${label} capture`, new WeakRef(capture)],
        ],
    };
}

function startPublication(bus) {
    const shared = new AbortController().signal;
    const aborted = new AbortController();
    const gate = Promise.withResolvers();
    const payload = { transaction: 1 };
    const payloadRef = new WeakRef(payload);
    const trace = [];
    const running = tracked(
        bus,
        "once",
        "running",
        (capture) => async () => {
            trace.push("running:start");
            await gate.promise;
            trace.push(`${capture.label}:end`);
        },
        { priority: 1, signal: shared },
    );
    const tail = tracked(bus, "once", "tail", (capture) => (data) => {
        assert.equal(
            data,
            payloadRef.deref(),
            "tail receives the original input",
        );
        trace.push(capture.label);
    });
    const stopped = tracked(
        bus,
        "on",
        "stopped",
        (capture) => () => trace.push(capture.label),
        { signal: shared },
    );
    const cancelled = tracked(
        bus,
        "on",
        "aborted",
        (capture) => () => trace.push(capture.label),
        { signal: aborted.signal },
    );

    const publication = bus.emitAsync(event, payload);
    const completion = publication.then(
        () => trace.push("fulfilled"),
        () => trace.push("rejected"),
    );
    assert.deepEqual(trace, ["running:start"]);
    assert.equal(bus.listenerCount(event), 3);
    stopped.stop();
    aborted.abort();
    assert.equal(bus.listenerCount(event), 1);
    const late = tracked(
        bus,
        "on",
        "late",
        (capture) => () => trace.push(capture.label),
        { signal: shared },
    );
    return {
        gate,
        trace,
        publication,
        completion,
        shared,
        cancelledSignal: aborted.signal,
        late,
        stops: [running.stop, tail.stop, stopped.stop, cancelled.stop],
        retired: [...stopped.refs, ...cancelled.refs],
        settled: [["payload", payloadRef], ...running.refs, ...tail.refs],
        payloadRef,
    };
}

async function collect(references, phase) {
    let remaining = references;
    for (let attempt = 1; attempt <= collectionAttempts; attempt++) {
        await setImmediate();
        globalThis.gc();
        remaining = remaining.filter(([, ref]) => ref.deref() !== undefined);
        if (remaining.length === 0) return attempt;
    }
    assert.fail(
        `${phase}: still reachable after ${collectionAttempts} GC turns: ${remaining.map(([name]) => name).join(", ")}`,
    );
}

function assertLive(references) {
    for (const [label, ref] of references) {
        assert.ok(ref.deref(), `${label} must remain reachable`);
    }
}

test(
    "blocked async snapshots release removed callbacks and settled publications release payloads",
    { timeout: 2500 },
    async (context) => {
        const bus = createEventBus();
        const probe = startPublication(bus);
        try {
            const blockedAttempts = await collect(probe.retired, "blocked");
            assert.deepEqual(probe.trace, ["running:start"]);
            assertLive([
                ["pending payload", probe.payloadRef],
                ...probe.late.refs,
            ]);
            assert.equal(bus.listenerCount(event), 2);
            context.diagnostic(
                `Blocked: ${probe.retired.length} retired references collected in ${blockedAttempts} GC turn(s)`,
            );
        } finally {
            probe.gate.resolve();
            await probe.completion;
        }

        assert.equal(await probe.publication, undefined);
        assert.deepEqual(probe.trace, [
            "running:start",
            "running:end",
            "tail",
            "fulfilled",
        ]);
        const settledAttempts = await collect(probe.settled, "settled");
        assertLive(probe.late.refs);
        assert.equal(probe.shared.aborted, false);
        assert.equal(probe.cancelledSignal.aborted, true);
        for (const stop of probe.stops) stop();
        assert.equal(bus.listenerCount(event), 1);
        bus.emit(event);
        assert.deepEqual(probe.trace, [
            "running:start",
            "running:end",
            "tail",
            "fulfilled",
            "late",
        ]);
        probe.late.stop();
        assert.equal(bus.listenerCount(), 0);
        context.diagnostic(
            `Settled: ${probe.settled.length} publication references collected in ${settledAttempts} GC turn(s)`,
        );
    },
);

async function settledHeap() {
    for (let attempt = 0; attempt < collectionAttempts; attempt++) {
        globalThis.gc();
        await setImmediate();
    }
    return process.memoryUsage().heapUsed;
}

// 1 MB is far above the noise and far below the growth these tests guard
// against: about 4 MB for the pending pass and 9 MB for the signal on Node 22.
const churnCycles = 50_000;
const heapLimit = 1_000_000;

test("L3 churn during a pending pass does not accumulate retired slots", async () => {
    const bus = createEventBus();
    const gate = Promise.withResolvers();
    const trace = [];
    bus.on(event, () => gate.promise);
    bus.on(event, () => trace.push("tail"));
    const pass = bus.emitAsync(event);
    const before = await settledHeap();
    for (let cycle = 0; cycle < churnCycles; cycle++) {
        bus.on(event, () => trace.push("churn"))();
    }
    const growth = (await settledHeap()) - before;
    assert.ok(growth < heapLimit, `heap grew by ${growth} bytes`);
    assert.equal(bus.listenerCount(event), 2);
    gate.resolve();
    await pass;
    assert.deepEqual(trace, ["tail"]);
});

test("L4 churn on one live signal does not accumulate dependent signals", async () => {
    const bus = createEventBus();
    const controller = new AbortController();
    const options = { signal: controller.signal };
    const cycle = () => bus.on(event, () => {}, options)();
    cycle();
    const before = await settledHeap();
    for (let count = 0; count < churnCycles; count++) cycle();
    const growth = (await settledHeap()) - before;
    assert.ok(growth < heapLimit, `heap grew by ${growth} bytes`);
    bus.on(event, () => assert.fail("aborted listener called"), options);
    controller.abort();
    assert.equal(bus.listenerCount(event), 0);
    bus.emit(event);
});
