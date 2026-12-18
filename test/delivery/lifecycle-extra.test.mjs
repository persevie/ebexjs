import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { after, mock, test } from "node:test";
import { createEventBus } from "../subject.mjs";

const dependents = new WeakMap();
const nativeAny = AbortSignal.any;
mock.method(AbortSignal, "any", function (signals) {
    const dependent = Reflect.apply(nativeAny, this, [signals]);
    for (const signal of signals) {
        dependents.get(signal)?.push(dependent);
    }
    return dependent;
});
after(() => mock.restoreAll());

assert.equal(typeof createEventBus, "function");

function trackedSignal(aborted = false) {
    const controller = new AbortController();
    if (aborted) controller.abort();
    const created = [];
    dependents.set(controller.signal, created);
    return {
        signal: controller.signal,
        abort: () => controller.abort(),
        dependentAborted: () => created[0]?.aborted,
        attached: () =>
            created.reduce(
                (count, target) =>
                    count + getEventListeners(target, "abort").length,
                0,
            ),
    };
}

for (const [label, remove] of [
    ["stop", ({ stop }) => stop()],
    ["abort", ({ source }) => source.abort()],
    ["clear(name)", ({ bus }) => bus.clear("event")],
    ["clear()", ({ bus }) => bus.clear()],
]) {
    test(`L4 detaches the native abort listener on ${label}`, () => {
        const bus = createEventBus();
        const source = trackedSignal();
        const stop = bus.on("event", () => assert.fail("callback retained"), {
            signal: source.signal,
        });
        assert.equal(
            source.attached(),
            1,
            "platform listener on live registration",
        );
        remove({ bus, source, stop });
        assert.equal(
            source.attached(),
            0,
            "platform listener on removed registration",
        );
        assert.equal(bus.listenerCount("event"), 0);
        bus.emit("event");
    });
}

test("L4 registrations of one signal share one listener until the last leaves", () => {
    const bus = createEventBus();
    const source = trackedSignal();
    const options = { signal: source.signal };
    const stops = ["first", "second", "third"].map((name) =>
        bus.on(name, () => {}, options),
    );
    for (const stop of stops) {
        assert.equal(source.attached(), 1);
        stop();
    }
    assert.equal(source.attached(), 0);
    bus.on("first", () => assert.fail("aborted listener called"), options);
    assert.equal(source.attached(), 1);
    source.abort();
    assert.equal(bus.listenerCount(), 0);
    bus.emit("first");
});

test("L4 never attaches a listener for an already cancelled signal", () => {
    const bus = createEventBus();
    const source = trackedSignal(true);
    const stop = bus.once("event", () => assert.fail("callback registered"), {
        signal: source.signal,
    });
    assert.equal(source.attached(), 0);
    assert.equal(bus.listenerCount(), 0);
    stop();
    bus.emit("event");
});

test("L2 and L4 detach a throwing signal-backed once before a nested emit", () => {
    const bus = createEventBus();
    const source = trackedSignal();
    const trace = [];
    const failure = new Error("once listener failure");
    const stop = bus.once(
        "event",
        () => {
            trace.push("entered once");
            assert.equal(
                source.attached(),
                0,
                "abort listener survived into once callback",
            );
            assert.equal(bus.listenerCount("event"), 1);
            bus.emit("event", "nested");
            throw failure;
        },
        { signal: source.signal },
    );
    bus.on("event", (phase) => trace.push(phase));
    assert.equal(source.attached(), 1);
    assert.throws(
        () => bus.emit("event", "outer"),
        (error) => {
            assert.ok(error instanceof AggregateError);
            assert.equal(error.errors.length, 1);
            assert.equal(error.errors[0], failure);
            return true;
        },
    );
    stop();
    source.abort();
    bus.emit("event", "later");
    assert.deepEqual(trace, ["entered once", "nested", "outer", "later"]);
    assert.equal(source.attached(), 0);
    assert.equal(bus.listenerCount(), 1);
});

test("L3 and L4 isolate stale stops after clear and re-registration", () => {
    const bus = createEventBus();
    const old = trackedSignal();
    const current = trackedSignal();
    const other = trackedSignal();
    const trace = [];
    const callback = (value) => trace.push(value);
    const stale = bus.on("event", callback, { signal: old.signal });
    bus.on("other", callback, { signal: other.signal });
    assert.equal(old.attached(), 1);
    assert.equal(other.attached(), 1);
    bus.clear("event");
    assert.equal(old.attached(), 0);
    assert.equal(other.attached(), 1);
    bus.on("event", callback, { signal: current.signal });
    stale();
    old.abort();
    stale();
    assert.equal(current.attached(), 1);
    assert.equal(bus.listenerCount(), 2);
    bus.emit("event", "current");
    bus.emit("other", "other");
    assert.deepEqual(trace, ["current", "other"]);
    bus.clear();
    assert.equal(current.attached(), 0);
    assert.equal(other.attached(), 0);
});

test("L3 and L4 shared signals cancel remaining owners across names and buses", () => {
    const first = createEventBus();
    const second = createEventBus();
    const shared = trackedSignal();
    const independent = trackedSignal();
    const trace = [];
    const callback = (value) => trace.push(value);
    const stop = first.on("event", callback, { signal: shared.signal });
    first.on("event", callback, { signal: shared.signal });
    first.once("other", callback, { signal: shared.signal });
    second.on("event", callback, { signal: shared.signal });
    second.on("event", callback, { signal: independent.signal });
    assert.ok(shared.attached() > 0);
    stop();
    first.emit("event", "remaining owner");
    assert.deepEqual(trace, ["remaining owner"]);
    assert.equal(first.listenerCount(), 2);
    assert.equal(second.listenerCount(), 2);
    shared.abort();
    assert.equal(shared.attached(), 0);
    assert.equal(independent.attached(), 1);
    assert.equal(first.listenerCount(), 0);
    assert.equal(second.listenerCount(), 1);
    first.emit("other", "cancelled once");
    second.emit("event", "independent owner");
    assert.deepEqual(trace, ["remaining owner", "independent owner"]);
    independent.abort();
    assert.equal(second.listenerCount(), 0);
    assert.equal(independent.attached(), 0);
});

test("L4 skips cancelled registrations on reentry from the original abort event", () => {
    const bus = createEventBus();
    const source = trackedSignal();
    const trace = [];
    source.signal.addEventListener(
        "abort",
        () => {
            trace.push([
                "original abort",
                source.dependentAborted(),
                source.attached(),
            ]);
            bus.emit("event");
        },
        { once: true },
    );
    bus.on("event", () => trace.push("cancelled callback"), {
        signal: source.signal,
    });
    bus.on("event", () => trace.push("unrelated callback"));
    source.abort();
    assert.deepEqual(trace, [
        ["original abort", true, 1],
        "unrelated callback",
    ]);
    assert.equal(source.attached(), 0);
    assert.equal(bus.listenerCount("event"), 1);
});

test("L1 and L2 retain FIFO and count through a nested pass with 1024 once", () => {
    const bus = createEventBus();
    const size = 1024;
    const trace = [];
    for (let id = 0; id < size; id++) {
        bus.once("event", () => {
            trace.push(id);
            assert.equal(bus.listenerCount("event"), size - id - 1);
            if (id === 0) bus.emit("event");
        });
    }
    bus.emit("event");
    bus.emit("event");
    assert.deepEqual(
        trace,
        Array.from({ length: size }, (_, id) => id),
    );
    assert.equal(bus.listenerCount(), 0);
});

test("L1, L3 and L4 preserve nested snapshots after mass removal", () => {
    const bus = createEventBus();
    const source = trackedSignal();
    const trace = [];
    const priority = (id) => id % 3;
    const listen = (id, signal) =>
        bus.on("event", (phase) => trace.push([id, phase]), {
            priority: priority(id),
            signal,
        });
    const stops = Array.from({ length: 128 }, (_, id) =>
        listen(id, id === 80 ? source.signal : undefined),
    );
    const added = [128, 129, 130];
    bus.on(
        "event",
        (phase) => {
            trace.push(["driver", phase]);
            if (phase === "outer") {
                for (let id = 72; id < 120; id++) {
                    if (id !== 80) {
                        stops[id]();
                        stops[id]();
                    }
                }
                source.abort();
                assert.equal(bus.listenerCount("event"), 9);
                for (const id of added) listen(id);
                bus.emit("event", "nested");
            }
        },
        { priority: 3 },
    );

    for (const stop of stops.slice(0, 72)) stop();
    assert.equal(bus.listenerCount(), 57);
    bus.emit("event", "outer");
    for (const stop of stops.slice(0, 120)) stop();
    bus.emit("event", "later");

    const survivors = Array.from({ length: 8 }, (_, index) => 120 + index);
    const ordered = (ids, phase) =>
        ids
            .toSorted(
                (left, right) =>
                    priority(right) - priority(left) || left - right,
            )
            .map((id) => [id, phase]);
    assert.deepEqual(trace, [
        ["driver", "outer"],
        ["driver", "nested"],
        ...ordered([...survivors, ...added], "nested"),
        ...ordered(survivors, "outer"),
        ["driver", "later"],
        ...ordered([...survivors, ...added], "later"),
    ]);
    assert.equal(bus.listenerCount(), 12);
    assert.equal(source.attached(), 0);
});
