import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import { observeSequentialDispatch } from "../../benchmark/oracle.mjs";
import { verifyTrace, watchPublication } from "./traces.mjs";

function priority(createEventBus) {
    const bus = createEventBus();
    const trace = [];
    const add = (name, priority) =>
        bus.on("main", () => trace.push(name), { priority });
    add("A");
    const stopB = add("B", 0);
    add("C", 0);
    add("D", 5);
    add("E", -1);
    bus.on("other", () => trace.push("wrong name"), { priority: 100 });

    assert.equal(bus.emit("main"), undefined);
    verifyTrace("priority", trace);
    trace.length = 0;
    stopB();
    add("B", 0);
    assert.equal(bus.emit("main"), undefined);
    verifyTrace("resubscribe", trace);
}

function nestedSync(createEventBus) {
    const bus = createEventBus();
    const trace = [];
    bus.on("y", () => trace.push("Y"));
    bus.on("x", () => {
        trace.push("A1");
        assert.equal(bus.emit("y"), undefined);
        trace.push("A2");
    });
    bus.on("x", () => trace.push("B"));
    assert.equal(bus.emit("x"), undefined);
    verifyTrace("nestedSync", trace);
}

async function sequential(createEventBus) {
    const bus = createEventBus();
    const observations = await observeSequentialDispatch((listeners) => {
        for (const listener of listeners) bus.on("x", listener);
        return bus.emitAsync("x");
    });
    verifyTrace("blockedAsync", observations.afterReturn);
    verifyTrace("blockedAsync", observations.whileBlocked);
    verifyTrace("completedAsync", observations.trace);
}

async function independent(createEventBus) {
    const bus = createEventBus();
    const trace = [];
    const first = Promise.withResolvers();
    const second = Promise.withResolvers();
    bus.on("x", async ({ id, gate }) => {
        trace.push(`start:${id}`);
        await gate;
        trace.push(`end:${id}`);
    });
    const one = watchPublication(
        bus.emitAsync("x", { id: 1, gate: first.promise }),
        () => trace.push("settled:1"),
    );
    const two = watchPublication(
        bus.emitAsync("x", { id: 2, gate: second.promise }),
        () => trace.push("settled:2"),
    );
    try {
        verifyTrace("independentStart", trace);
        second.resolve();
        await two;
        await setImmediate();
        verifyTrace("independentSecond", trace);
    } finally {
        first.resolve();
        second.resolve();
        await Promise.all([one, two]);
    }
    verifyTrace("independentDone", trace);
}

async function nestedAsync(createEventBus) {
    const bus = createEventBus();
    const trace = [];
    bus.on("y", () => trace.push("Y"));
    bus.on("x", async () => {
        trace.push("A:start");
        assert.equal(await bus.emitAsync("y"), undefined);
        trace.push("A:end");
    });
    bus.on("x", () => trace.push("B"));
    assert.equal(await bus.emitAsync("x"), undefined);
    verifyTrace("nestedAsync", trace);
}

function emptySync(createEventBus) {
    const bus = createEventBus();
    const calls = [];
    assert.equal(bus.emit("x", "past"), undefined);
    bus.on("x", (data) => calls.push(data));
    assert.deepEqual(calls, []);
    bus.emit("x", "new");
    assert.deepEqual(calls, ["new"]);
}

async function emptyAsync(createEventBus) {
    const bus = createEventBus();
    const calls = [];
    let settled = false;
    const empty = watchPublication(
        bus.emitAsync("x", "past"),
        () => (settled = true),
    );
    await Promise.resolve();
    assert.equal(
        settled,
        true,
        "publication without listeners is already fulfilled",
    );
    assert.equal(await empty, undefined);
    bus.on("x", (data) => calls.push(data));
    await setImmediate();
    assert.deepEqual(calls, []);
    await bus.emitAsync("x", "new");
    assert.deepEqual(calls, ["new"]);
}

function syncDepth(createEventBus) {
    const bus = createEventBus();
    const other = createEventBus();
    const trace = [];
    other.on("depth", () => trace.push("other"));
    bus.on("depth", (depth) => {
        if (depth === 0) {
            trace.push("recovered");
            return;
        }
        trace.push(depth);
        if (depth < 64) {
            bus.emit("depth", depth + 1);
        } else if (depth === 64) {
            assert.equal(other.emit("depth"), undefined);
            assert.equal(bus.emit("unused"), undefined);
            assert.throws(() => bus.emit("depth", 65), RangeError);
            trace.push("reject:65");
        }
    });
    bus.emit("depth", 1);
    bus.emit("depth", 0);
    verifyTrace("depthBoundary", trace);

    let entered = 0;
    bus.on("uncaught", () => {
        entered++;
        bus.emit("uncaught");
    });
    assert.throws(
        () => bus.emit("uncaught"),
        (outer) => {
            for (let depth = 1; depth <= 64; depth++) {
                assert.ok(
                    outer instanceof AggregateError,
                    `listener error at depth ${depth}`,
                );
                assert.equal(outer.errors.length, 1);
                [outer] = outer.errors;
            }
            return outer instanceof RangeError;
        },
    );
    assert.equal(entered, 64);
    assert.equal(bus.emit("depth", 0), undefined);
    assert.equal(trace.at(-1), "recovered");
}

async function mixedDepth(createEventBus) {
    const bus = createEventBus();
    const seen = [];
    let refused;
    let nestedAtLimit;
    bus.on("depth", (depth) => {
        seen.push(depth);
        if (depth < 63) bus.emit("depth", depth + 1);
        else nestedAtLimit = bus.emitAsync("at-limit");
    });
    bus.on("at-limit", () => {
        seen.push("listener:64");
        refused = assert.rejects(bus.emitAsync("overflow"), RangeError);
    });
    bus.on("overflow", () => seen.push("wrong call"));
    bus.emit("depth", 1);
    assert.ok(
        refused instanceof Promise,
        "an async listener's synchronous call takes a depth section",
    );
    await Promise.all([refused, nestedAtLimit]);
    assert.deepEqual(seen, [
        ...Array.from({ length: 63 }, (_, index) => index + 1),
        "listener:64",
    ]);

    bus.clear();
    const completed = [];
    bus.on("depth", async (depth) => {
        await Promise.resolve();
        if (depth < 66) await bus.emitAsync("depth", depth + 1);
        completed.push(depth);
    });
    await bus.emitAsync("depth", 1);
    assert.deepEqual(
        completed,
        Array.from({ length: 66 }, (_, index) => 66 - index),
    );
}

export const ordering = [
    ["sync-basic", "O1 priority and FIFO", priority],
    ["sync-errors", "O2 nested sync completion", nestedSync],
    ["async", "O3 sequential completion and synchronous start", sequential],
    ["async", "O4 independent publishers", independent],
    ["async", "O4 nested async completion", nestedAsync],
    ["sync-basic", "O5 empty sync publication and no replay", emptySync],
    ["async", "O5 empty async publication and no replay", emptyAsync],
    ["sync-errors", "O6 sync depth boundary and recovery", syncDepth],
    ["async", "O6 mixed depth boundary and release across awaits", mixedDepth],
];
