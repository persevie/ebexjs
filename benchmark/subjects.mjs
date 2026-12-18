// Candidate scenarios: the same profiles as timing-profiles.mjs, driven through
// the public API of the package under test.
import assert from "node:assert/strict";
import { expectedCalls } from "./timing-profiles.mjs";

const payload = Object.freeze({ id: 42 });
const name = "x";
const controls = new Set(["clock-read", "empty-call"]);

/** Controls measure the host only and have no candidate. */
export const hasCandidate = ({ profile }) => !controls.has(profile);

function prepareMinimum(createEventBus, { profile, size }, record) {
    const bus = createEventBus();
    for (let index = 0; index < size; index++) {
        const id = index + 1;
        const priority = profile === "mixed" ? index % 4 : 0;
        bus.on(name, (input) => record(input === payload ? id : -id), {
            priority,
        });
    }
    return { start: () => bus.emit(name, payload) };
}

function prepareSync(createEventBus, { profile, size }, operations, record) {
    const makeListener = (id) => (input) =>
        record(input === payload ? id : -id);
    const listeners = Array.from({ length: size }, (_, index) =>
        makeListener(index + 1),
    );

    if (profile === "nested") {
        const [first, ...rest] = listeners;
        const bus = createEventBus();
        const afterNested = makeListener(size + 2);
        bus.on("y", makeListener(size + 1));
        bus.on(name, (input) => {
            first(input);
            bus.emit("y", payload);
            afterNested(input);
        });
        for (const listener of rest) bus.on(name, listener);
        return { start: () => bus.emit(name, payload) };
    }

    if (profile === "errors") {
        const first = new Error("first fixture failure");
        const last = new Error("last fixture failure");
        const expected = size === 1 ? [first] : [first, last];
        const outcomes = new Array(operations);
        const bus = createEventBus();
        for (const [index, listener] of listeners.entries()) {
            bus.on(name, (input) => {
                listener(input);
                if (index === 0) throw first;
                if (index === size - 1) throw last;
            });
        }
        return {
            start: () => bus.emit(name, payload),
            onError(index, error) {
                outcomes[index] = error;
            },
            validate() {
                for (const outcome of outcomes) {
                    assert.ok(outcome instanceof AggregateError);
                    assert.equal(outcome.errors.length, expected.length);
                    expected.forEach((cause, index) =>
                        assert.equal(outcome.errors[index], cause),
                    );
                }
            },
        };
    }

    const buses = Array.from({ length: operations }, () => createEventBus());
    if (profile === "register" || profile === "register-mixed") {
        const mixed = profile === "register-mixed";
        const trace = [];
        const entries = Array.from({ length: size }, (_, index) => ({
            callback: (input) =>
                trace.push(input === payload ? index + 1 : -index - 1),
            options: { priority: mixed ? index % 4 : 0 },
        }));
        const expected = expectedCalls({
            profile: mixed ? "mixed" : "stable",
            size,
        });
        return {
            start(index) {
                for (const { callback, options } of entries)
                    buses[index].on(name, callback, options);
            },
            validate() {
                for (const bus of buses) {
                    assert.equal(bus.listenerCount(name), size);
                    trace.length = 0;
                    bus.emit(name, payload);
                    assert.deepEqual(trace, expected);
                }
            },
        };
    }

    assert.ok(
        ["churn", "stop", "clear", "once"].includes(profile),
        `Unknown sync scenario ${profile}`,
    );
    const stops = buses.map((bus) => {
        const handles = [];
        for (const [index, listener] of listeners.entries()) {
            const stop =
                profile === "once"
                    ? bus.once(name, listener)
                    : bus.on(name, listener);
            if (profile === "stop" || (profile === "churn" && index === 0))
                handles.push(stop);
        }
        return handles;
    });
    const replacement = makeListener(size + 1);
    const starts = {
        churn(index) {
            const bus = buses[index];
            if (size > 0) {
                stops[index][0]();
                bus.on(name, replacement);
            }
            bus.emit(name, payload);
        },
        stop(index) {
            for (const stop of stops[index]) stop();
        },
        clear: (index) => buses[index].clear(name),
        once: (index) => buses[index].emit(name, payload),
    };
    return {
        start: starts[profile],
        validate() {
            for (const bus of buses) {
                assert.equal(
                    bus.listenerCount(name),
                    profile === "churn" ? size : 0,
                );
                if (profile !== "churn") bus.emit(name, payload);
            }
        },
    };
}

function prepareBlocked(createEventBus, listeners, operations, record) {
    const gates = Array.from({ length: operations }, () =>
        Promise.withResolvers(),
    );
    const replacementId = listeners.length + 1;
    const replacement = (input) =>
        record(input === payload ? replacementId : -replacementId);
    const registrations = gates.map(({ promise }) => {
        const bus = createEventBus();
        bus.on(name, (input) => {
            listeners[0](input);
            return promise;
        });
        const stopSecond = bus.on(name, listeners[1]);
        for (let index = 2; index < listeners.length; index++)
            bus.on(name, listeners[index]);
        return { bus, stopSecond };
    });
    return {
        start: (index) => registrations[index].bus.emitAsync(name, payload),
        release(index) {
            const { bus, stopSecond } = registrations[index];
            stopSecond();
            bus.on(name, replacement);
            gates[index].resolve();
        },
        validate() {
            for (const { bus } of registrations)
                assert.equal(bus.listenerCount(name), listeners.length);
        },
    };
}

function prepareAsyncErrors(createEventBus, listeners, operations) {
    const bus = createEventBus();
    const first = new Error("first fixture failure");
    const last = new Error("last fixture failure");
    const expected = listeners.length === 1 ? [first] : [first, last];
    const outcomes = new Array(operations);
    for (const [index, listener] of listeners.entries()) {
        bus.on(name, (input) => {
            listener(input);
            if (index === 0) throw first;
            if (index === listeners.length - 1) return Promise.reject(last);
        });
    }
    return {
        start: () => bus.emitAsync(name, payload),
        onError(index, error) {
            outcomes[index] = error;
        },
        validate() {
            for (const outcome of outcomes) {
                assert.ok(outcome instanceof AggregateError);
                assert.equal(outcome.errors.length, expected.length);
                expected.forEach((cause, index) =>
                    assert.equal(outcome.errors[index], cause),
                );
            }
        },
    };
}

function prepareAsync(createEventBus, { profile, size }, operations, record) {
    const listeners = Array.from({ length: size }, (_, index) => {
        const id = index + 1;
        return (input) => record(input === payload ? id : -id);
    });
    if (profile === "blocked-mutation")
        return prepareBlocked(createEventBus, listeners, operations, record);
    if (profile === "errors")
        return prepareAsyncErrors(createEventBus, listeners, operations);
    assert.ok(profile === "stable" || profile === "mixed");
    const bus = createEventBus();
    for (const [index, listener] of listeners.entries())
        bus.on(name, listener, {
            priority: profile === "mixed" ? index % 4 : 0,
        });
    return { start: () => bus.emitAsync(name, payload) };
}

export function prepareCandidate(createEventBus, plan, operations, record) {
    assert.ok(hasCandidate(plan), `No candidate for ${plan.profile}`);
    if (plan.mode === "async")
        return prepareAsync(createEventBus, plan, operations, record);
    if (plan.profile === "stable" || plan.profile === "mixed")
        return prepareMinimum(createEventBus, plan, record);
    return prepareSync(createEventBus, plan, operations, record);
}
