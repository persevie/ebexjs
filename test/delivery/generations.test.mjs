import assert from "node:assert/strict";
import test from "node:test";
import { createEventBus } from "../subject.mjs";

const first = "__proto__";
const second = "constructor";

test("the last once allows nested registration of the same name", () => {
    const bus = createEventBus();
    const payload = { source: "nested" };
    const seen = [];
    const old = bus.once(first, () => {
        assert.equal(bus.listenerCount(), 0);
        bus.on(first, (value) => seen.push(value));
        old();
        bus.emit(first, payload);
    });

    bus.emit(first);
    assert.equal(bus.listenerCount(first), 1);
    old();
    bus.emit(first, "later");
    assert.equal(seen[0], payload);
    assert.deepEqual(seen, [payload, "later"]);
});

test("adding a second name preserves an active sync delivery", () => {
    const bus = createEventBus();
    const trace = [];
    bus.once(
        first,
        () => {
            bus.on(second, (phase) => trace.push(`second:${phase}`));
            trace.push([
                "after adding second",
                bus.listenerCount(first),
                bus.listenerCount(),
            ]);
            bus.emit(first, "nested");
            bus.clear(first);
            bus.on(first, (phase) => trace.push(`replacement:${phase}`));
            bus.emit(first, "nested");
        },
        { priority: 1 },
    );
    const oldTail = bus.on(first, (phase) => trace.push(`original:${phase}`));

    bus.emit(first, "outer");
    oldTail();
    bus.emit(first, "later");
    bus.emit(second, "later");
    assert.deepEqual(trace, [
        ["after adding second", 1, 2],
        "original:nested",
        "replacement:nested",
        "replacement:later",
        "second:later",
    ]);
});

test(
    "adding a second name preserves a suspended async delivery",
    { timeout: 5000 },
    async () => {
        const bus = createEventBus();
        const gate = Promise.withResolvers();
        const cancelled = new AbortController();
        const trace = [];
        bus.once(
            first,
            async () => {
                trace.push("original:start");
                await gate.promise;
                trace.push("original:end");
            },
            { priority: 1 },
        );
        bus.on(first, () => trace.push("cancelled"), {
            signal: cancelled.signal,
        });
        const oldTail = bus.on(first, () => trace.push("cleared"));

        const pending = bus.emitAsync(first);
        try {
            assert.deepEqual(trace, ["original:start"]);
            bus.on(second, () => trace.push("second"));
            assert.equal(
                bus.listenerCount(first),
                2,
                "first name survives adding the second",
            );
            assert.equal(bus.listenerCount(), 3);

            cancelled.abort();
            assert.equal(bus.listenerCount(first), 1);
            await bus.emitAsync(second);
            bus.clear(first);
            bus.on(first, (phase) => trace.push(`replacement:${phase}`));
            await bus.emitAsync(first, "while suspended");
            assert.deepEqual(trace, [
                "original:start",
                "second",
                "replacement:while suspended",
            ]);
        } finally {
            gate.resolve();
            await pending;
        }

        oldTail();
        await bus.emitAsync(first, "later");
        assert.deepEqual(trace, [
            "original:start",
            "second",
            "replacement:while suspended",
            "original:end",
            "replacement:later",
        ]);
        assert.equal(bus.listenerCount(), 2);

        bus.clear();
        assert.equal(bus.listenerCount(), 0);
        bus.once(first, () => trace.push("after clear"));
        bus.emit(first);
        assert.equal(trace.at(-1), "after clear");
        assert.equal(bus.listenerCount(), 0);
    },
);
