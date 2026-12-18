import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import { causes } from "./failures.mjs";
import { verifyTrace, watchPublication } from "./traces.mjs";

async function clearAndResubscribe(createEventBus) {
    const bus = createEventBus();
    const other = createEventBus();
    const gate = Promise.withResolvers();
    const trace = [];
    bus.on("x", async (phase) => {
        trace.push(`A:start:${phase}`);
        if (phase === "old") await gate.promise;
        trace.push(`A:end:${phase}`);
    });
    const oldStop = bus.on("x", (phase) => trace.push(`B:${phase}`));
    bus.on("y", () => trace.push("Y"));
    other.on("x", () => trace.push("other:X"));
    const old = watchPublication(bus.emitAsync("x", "old"), () =>
        trace.push("done:old"),
    );
    try {
        assert.deepEqual(trace, ["A:start:old"]);
        bus.clear("x");
        assert.equal(bus.listenerCount("x"), 0);
        assert.equal(bus.listenerCount(), 1);
        await bus.emitAsync("y");

        const duplicate = (phase) => trace.push(`F:${phase}`);
        const stopFirst = bus.on("x", duplicate);
        bus.on("x", (phase) => trace.push(`M:${phase}`));
        bus.on("x", duplicate);
        bus.on("x", (phase) => trace.push(`E:${phase}`), { priority: -1 });
        bus.on("x", (phase) => trace.push(`D:${phase}`), { priority: 5 });
        oldStop();
        assert.equal(bus.listenerCount("x"), 5);
        await bus.emitAsync("x", "new");

        stopFirst();
        stopFirst();
        assert.equal(bus.listenerCount("x"), 4);
    } finally {
        gate.resolve();
        await old;
    }

    oldStop();
    await bus.emitAsync("x", "later");
    bus.clear();
    assert.equal(bus.listenerCount(), 0);
    await bus.emitAsync("x", "cleared");
    await bus.emitAsync("y");
    await other.emitAsync("x");
    verifyTrace("clearAndResubscribe", trace);
}

async function throwingOnce(createEventBus) {
    const bus = createEventBus();
    const gate = Promise.withResolvers();
    const trace = [];
    const failure = new Error("async once failed");
    bus.once("x", async (phase) => {
        trace.push(`once:${phase}:count:${bus.listenerCount("x")}`);
        if (phase !== "outer") return;
        await bus.emitAsync("x", "nested");
        trace.push("nested:fulfilled");
        await gate.promise;
        trace.push("once:throw");
        throw failure;
    });
    bus.on("x", (phase) => trace.push(`tail:${phase}`));

    const publication = bus.emitAsync("x", "outer");
    assert.ok(publication instanceof Promise);
    const observed = publication.then(
        () => trace.push("outer:fulfilled"),
        (error) => {
            trace.push("outer:rejected");
            return error;
        },
    );
    let result;
    try {
        await setImmediate();
        verifyTrace("throwingOnceBlocked", trace);
    } finally {
        gate.resolve();
        result = await observed;
    }

    causes([failure])(result);
    assert.equal(bus.listenerCount("x"), 1);
    await bus.emitAsync("x", "later");
    verifyTrace("throwingOnce", trace);
}

export const asyncLifecycle = [
    [
        "async",
        "O1/L3 clear during delivery preserves later priority and generations",
        clearAndResubscribe,
    ],
    [
        "async",
        "L2/E1 once rejects after waiting without interrupting delivery",
        throwingOnce,
    ],
];
