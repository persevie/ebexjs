import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { createEventBus } from "../src/index.ts";

type Events = { changed: { count: number }; idle: void; reset: undefined };

test("the last once listener can create a new generation during delivery", (): void => {
    const bus = createEventBus<Events>();
    const trace: string[] = [];
    const stop = bus.once("idle", (): void => {
        trace.push("once");
        assert.equal(bus.listenerCount("idle"), 0);
        bus.on("idle", (): void => {
            trace.push("replacement");
        });
        bus.emit("idle");
    });

    bus.emit("idle");
    stop();
    bus.emit("idle");
    assert.deepEqual(trace, ["once", "replacement", "replacement"]);
    assert.equal(bus.listenerCount("idle"), 1);
});

test("keeps independent registrations across two buses", (): void => {
    const first = createEventBus<Events>();
    const second = createEventBus<Events>();
    const payload = { count: 7 };
    const received: Events["changed"][] = [];
    const listener = (data: Events["changed"]): void => {
        received.push(data);
    };
    const stopFirst = first.on("changed", listener);
    const stopSecond = first.on("changed", listener);
    const stopOther = second.on("changed", listener);

    first.emit("changed", payload);
    assert.equal(received.length, 2);
    stopFirst();
    stopFirst();
    first.emit("changed", payload);
    assert.equal(received.length, 3);
    stopSecond();
    first.emit("changed", payload);
    assert.equal(received.length, 3);
    second.emit("changed", payload);
    assert.equal(received.length, 4);
    assert.equal(
        received.every((value) => value === payload),
        true,
    );
    stopOther();
});

test("delivers undefined for void and explicit undefined events", (): void => {
    const bus = createEventBus<Events>();
    const received: [string, undefined][] = [];
    bus.on("idle", (value): void => {
        received.push(["idle", value]);
    });
    bus.on("reset", (value): void => {
        received.push(["reset", value]);
    });
    bus.emit("idle");
    bus.emit("reset", undefined);
    assert.deepEqual(received, [
        ["idle", undefined],
        ["reset", undefined],
    ]);
});

test("validates priority even when a signal is already aborted", (): void => {
    const bus = createEventBus<Events>();
    const listener = mock.fn();
    const controller = new AbortController();
    controller.abort();
    const signal = controller.signal;
    assert.throws(
        () => bus.on("idle", listener, { priority: Infinity, signal }),
        RangeError,
    );
    const stop = bus.once("idle", listener, { signal });
    stop();
    stop();
    assert.equal(bus.listenerCount(), 0);
    bus.emit("idle");
    assert.equal(listener.mock.callCount(), 0);
});

test("counts a shared source as aborted inside its own abort handler", (): void => {
    const bus = createEventBus<Events>();
    const controller = new AbortController();
    const listener = mock.fn();
    const unrelated = mock.fn();
    const counts: number[] = [];
    controller.signal.addEventListener("abort", (): void => {
        counts.push(bus.listenerCount("idle"), bus.listenerCount());
        bus.emit("idle");
    });
    bus.on("idle", listener, { signal: controller.signal });
    bus.once("idle", listener, { signal: controller.signal });
    bus.on("idle", unrelated);

    assert.equal(bus.listenerCount("idle"), 3);
    controller.abort();

    assert.deepEqual(counts, [1, 1]);
    assert.equal(listener.mock.callCount(), 0);
    assert.equal(unrelated.mock.callCount(), 1);
    assert.equal(bus.listenerCount(), 1);
});

test("observes a rejected native Promise with its normal then exactly once", async (): Promise<void> => {
    const bus = createEventBus<Events>();
    let chains = 0;
    class CountedPromise extends Promise<never> {
        static get [Symbol.species](): PromiseConstructor {
            chains++;
            return Promise;
        }
    }
    const rejected = new CountedPromise((_resolve, reject) => {
        reject(new Error("native rejected work"));
    });
    const hidden: () => void = () => rejected;
    bus.on("idle", hidden);

    assert.throws(() => bus.emit("idle"), AggregateError);
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    assert.equal(chains, 1);
});

test("checks depth while reading then and restores the counter after reentry", (): void => {
    const bus = createEventBus<Events>();
    let entered = 0;
    bus.on("idle", () => {
        const depth = ++entered;
        return {
            get then(): undefined {
                if (depth < 64) bus.emit("idle");
                if (depth === 64)
                    assert.throws(() => bus.emit("idle"), RangeError);
                return undefined;
            },
        };
    });

    bus.emit("idle");
    assert.equal(entered, 64);
    bus.emit("idle");
    assert.equal(entered, 65);
});

test("accepts a non-callable then without inspecting the result further", (): void => {
    const bus = createEventBus<Events>();
    const opaque = new Proxy(
        { then: 42 },
        {
            getPrototypeOf(): never {
                throw new Error("prototype introspection blocked");
            },
        },
    );
    const later = mock.fn();
    bus.on("idle", () => ({ then: 42 }));
    bus.on("idle", () => opaque);
    bus.on("idle", later);
    assert.equal(bus.emit("idle"), undefined);
    assert.equal(later.mock.callCount(), 1);
});

test("names the event in the error and rejects an invalid name", async (): Promise<void> => {
    const bus = createEventBus<Events, "changed">();
    bus.on("idle", (): void => {
        throw new Error("first");
    });
    bus.on("changed", async (): Promise<void> => {
        throw new Error("second");
    });
    assert.throws(() => bus.emit("idle"), {
        name: "AggregateError",
        message: 'Event listeners failed: "idle"',
    });
    await assert.rejects(bus.emitAsync("changed", { count: 1 }), {
        message: 'Event listeners failed: "changed"',
    });
    const invalid = " idle" as "idle";
    assert.throws(() => bus.emit(invalid), TypeError);
    await assert.rejects(bus.emitAsync(invalid), TypeError);
    assert.equal(bus.listenerCount(), 2);
});
