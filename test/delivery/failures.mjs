import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";

export function causes(expected) {
    return (error) => {
        assert.ok(error instanceof AggregateError);
        assert.equal(error.errors.length, expected.length);
        for (const [index, cause] of expected.entries()) {
            assert.equal(
                error.errors[index],
                cause,
                `identity of cause ${index}`,
            );
        }
        return true;
    };
}

function syncFailures(createEventBus) {
    const bus = createEventBus();
    const trace = [];
    const first = Symbol("raw failure");
    const last = new Error("another failure");
    const removeFirst = bus.on("x", () => {
        trace.push("A");
        throw first;
    });
    bus.on("x", () => trace.push("B"));
    bus.on("x", () => {
        trace.push("C");
        throw last;
    });
    assert.throws(() => bus.emit("x"), causes([first, last]));
    assert.deepEqual(trace, ["A", "B", "C"]);
    assert.equal(bus.listenerCount("x"), 3);

    removeFirst();
    assert.throws(() => bus.emit("x"), causes([last]));
    assert.deepEqual(trace, ["A", "B", "C", "B", "C"]);
}

async function asyncFailures(createEventBus) {
    const bus = createEventBus();
    const trace = [];
    const first = { error: "sync first cause" };
    const last = Symbol("async failure");
    bus.on("x", () => {
        trace.push("A");
        throw first;
    });
    bus.on("x", () => trace.push("B"));
    bus.on("x", async () => {
        await Promise.resolve();
        trace.push("C");
        throw last;
    });
    await assert.rejects(bus.emitAsync("x"), causes([first, last]));
    assert.deepEqual(trace, ["A", "B", "C"]);
    assert.equal(bus.listenerCount("x"), 3);
}

async function syncThenables(createEventBus) {
    const bus = createEventBus();
    const getterError = new Error("then read failed");
    const rejection = Symbol("rejected work");
    const trace = [];
    const callable = () => {};
    let getterReads = 0;
    let thenReceiver;
    let thenCalls = 0;
    let result;

    Object.defineProperty(callable, "then", {
        get() {
            return function (_resolve, reject) {
                // eslint-disable-next-line @typescript-eslint/no-this-alias -- records the receiver of then
                thenReceiver = this;
                thenCalls++;
                reject(rejection);
            };
        },
    });

    bus.on("x", () => ({
        get then() {
            getterReads++;
            throw getterError;
        },
    }));
    bus.on("x", () => ({ then: 42 }));
    bus.on("x", () => callable);
    bus.on("x", () => {
        result = Promise.reject(rejection);
        return result;
    });
    bus.on("x", () => trace.push("after violations"));

    assert.throws(
        () => bus.emit("x"),
        (error) => {
            assert.ok(error instanceof AggregateError);
            const [getter, custom, promise] = error.errors;
            assert.equal(error.errors.length, 3);
            assert.equal(getter, getterError);
            assert.ok(custom instanceof TypeError);
            assert.equal(custom.cause, callable);
            assert.ok(promise instanceof TypeError);
            assert.equal(promise.cause, result);
            return true;
        },
    );
    assert.deepEqual(trace, ["after violations"]);
    await setImmediate();
    assert.equal(getterReads, 1);
    assert.equal(thenCalls, 1);
    assert.equal(thenReceiver, callable);
}

export const failures = [
    [
        "sync-errors",
        "E1 ordered synchronous failures and continued delivery",
        syncFailures,
    ],
    ["async", "E1 ordered failures spanning a rejected Promise", asyncFailures],
    [
        "sync-errors",
        "E2 records thenables and consumes rejection",
        syncThenables,
    ],
];
