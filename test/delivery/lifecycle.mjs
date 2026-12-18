import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import { verifyTrace, watchPublication } from "./traces.mjs";

function snapshotSync(createEventBus) {
    const bus = createEventBus();
    const trace = [];
    bus.on("x", (phase) => {
        trace.push(`A:${phase}`);
        if (phase === "outer") {
            stopB();
            bus.on("x", (inner) => trace.push(`C:${inner}`));
            bus.emit("x", "inner");
        }
    });
    const stopB = bus.on("x", () => trace.push("wrong B"));
    bus.emit("x", "outer");
    bus.emit("x", "next");
    verifyTrace("snapshotSync", trace);
}

async function snapshotAsync(createEventBus) {
    const bus = createEventBus();
    const gate = Promise.withResolvers();
    const trace = [];
    bus.on("x", async (phase) => {
        trace.push(`A:start:${phase}`);
        await gate.promise;
        trace.push(`A:end:${phase}`);
    });
    const stopB = bus.on("x", () => trace.push("wrong B"));
    const started = bus.emitAsync("x", "first");
    try {
        assert.deepEqual(trace, ["A:start:first"]);
        stopB();
        bus.on("x", (phase) => trace.push(`C:${phase}`));
    } finally {
        gate.resolve();
        await started;
    }
    await bus.emitAsync("x", "next");
    verifyTrace("snapshotAsync", trace);
}

function onceSync(createEventBus) {
    const bus = createEventBus();
    const trace = [];
    const cause = { reason: "once failed" };
    const stop = bus.once("x", () => {
        trace.push(`once:count:${bus.listenerCount("x")}`);
        bus.emit("x", "inside");
        throw cause;
    });
    bus.on("x", (phase) => trace.push(phase));
    assert.throws(
        () => bus.emit("x", "outside"),
        (error) => {
            assert.ok(error instanceof AggregateError);
            assert.equal(error.errors.length, 1);
            assert.equal(error.errors[0], cause);
            return true;
        },
    );
    stop();
    bus.emit("x", "later");
    assert.deepEqual(trace, ["once:count:1", "inside", "outside", "later"]);
    assert.equal(bus.listenerCount("x"), 1);
}

async function twoPasses(createEventBus) {
    const bus = createEventBus();
    const trace = [];
    const gate1 = Promise.withResolvers();
    const gate2 = Promise.withResolvers();
    bus.on("x", async ({ id, gate }) => {
        trace.push(`A:${id}:start`);
        await gate;
        trace.push(`A:${id}:end`);
    });
    bus.once("x", ({ id }) => {
        assert.equal(bus.listenerCount("x"), 2);
        trace.push(`B:${id}`);
    });
    const one = watchPublication(
        bus.emitAsync("x", { id: 1, gate: gate1.promise }),
        () => trace.push("done:1"),
    );
    const two = watchPublication(
        bus.emitAsync("x", { id: 2, gate: gate2.promise }),
        () => trace.push("done:2"),
    );
    try {
        await setImmediate();
        assert.deepEqual(trace, ["A:1:start", "A:2:start"]);
        bus.on("x", () => trace.push("C"));
        gate2.resolve();
        await two;
        await setImmediate();
        assert.deepEqual(trace, [
            "A:1:start",
            "A:2:start",
            "A:2:end",
            "B:2",
            "done:2",
        ]);
    } finally {
        gate1.resolve();
        gate2.resolve();
        await Promise.all([one, two]);
    }
    verifyTrace("onceRace", trace);
    assert.equal(bus.listenerCount("x"), 2);
    trace.length = 0;
    await bus.emitAsync("x", { id: 3, gate: Promise.resolve() });
    assert.deepEqual(trace, ["A:3:start", "A:3:end", "C"]);
}

function independentRegistrations(createEventBus) {
    const bus = createEventBus();
    const other = createEventBus();
    let calls = 0;
    const callback = () => calls++;
    const stop = bus.on("x", callback);
    const old = bus.on("x", callback);
    bus.on("y", callback);
    other.on("x", callback);
    assert.equal(bus.listenerCount("x"), 2);
    assert.equal(bus.listenerCount(undefined), 3);
    bus.emit("x");
    assert.equal(calls, 2);
    stop();
    stop();
    assert.equal(bus.listenerCount("x"), 1);
    bus.emit("x");
    assert.equal(calls, 3);
    bus.clear("x");
    assert.equal(bus.listenerCount("x"), 0);
    assert.equal(bus.listenerCount(), 1);
    bus.on("x", callback);
    old();
    assert.equal(bus.listenerCount("x"), 1);
    bus.clear(undefined);
    assert.equal(bus.listenerCount(), 0);
    assert.equal(other.listenerCount(), 1);
    other.emit("x");
    assert.equal(calls, 4);
}

function signalLifetime(createEventBus) {
    const bus = createEventBus();
    const aborted = AbortSignal.abort();
    const active = new AbortController();
    const trace = [];
    const stop = bus.on("x", () => trace.push("wrong aborted listener"), {
        signal: aborted,
    });
    stop();
    stop();
    assert.equal(bus.listenerCount("x"), 0);

    active.signal.addEventListener("abort", (event) => {
        if (active.signal.aborted) event.stopImmediatePropagation();
    });
    bus.on("x", () => trace.push("live"), { signal: active.signal });
    active.signal.dispatchEvent(new Event("abort"));
    assert.equal(bus.listenerCount("x"), 1);
    bus.emit("x");
    active.abort();
    assert.equal(bus.listenerCount("x"), 0);
    bus.emit("x");
    assert.deepEqual(trace, ["live"]);
}

async function cancelDuringWait(createEventBus) {
    const bus = createEventBus();
    const gate = Promise.withResolvers();
    const controller = new AbortController();
    const trace = [];
    controller.signal.addEventListener("abort", (event) => {
        if (controller.signal.aborted) event.stopImmediatePropagation();
    });
    bus.on(
        "x",
        async () => {
            trace.push("A:start");
            await gate.promise;
            trace.push("A:end");
        },
        { signal: controller.signal },
    );
    bus.on("x", () => trace.push("wrong B"), { signal: controller.signal });
    bus.on("x", () => trace.push("C"));
    const started = watchPublication(bus.emitAsync("x"), () =>
        trace.push("done"),
    );
    try {
        assert.deepEqual(trace, ["A:start"]);
        controller.signal.dispatchEvent(new Event("abort"));
        assert.equal(bus.listenerCount("x"), 3);
        controller.abort();
        assert.equal(bus.listenerCount("x"), 1);
        await setImmediate();
        assert.deepEqual(trace, ["A:start"]);
    } finally {
        gate.resolve();
        await started;
    }
    verifyTrace("activeAbort", trace);
}

export const lifecycle = [
    [
        "sync-lifecycle",
        "L1 nested publication sees changed subscriptions",
        snapshotSync,
    ],
    ["async", "L1 subscriptions change while a listener waits", snapshotAsync],
    [
        "sync-lifecycle",
        "L2 once removed before a throwing nested listener",
        onceSync,
    ],
    ["async", "L2 competing passes and late registration", twoPasses],
    [
        "sync-lifecycle",
        "L3 independent registrations, clear and stale stops",
        independentRegistrations,
    ],
    ["sync-lifecycle", "L4 actual abort and manual dispatch", signalLifetime],
    [
        "async",
        "L4 abort skips the removed listener and awaits running work",
        cancelDuringWait,
    ],
];
