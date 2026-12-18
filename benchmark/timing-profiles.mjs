import assert from "node:assert/strict";
import { hrtime } from "node:process";

const sizes = [0, 1, 8, 64, 1024];
const payload = Object.freeze({ id: 42 });
const noOp = () => {};

/** Every measured profile; the index is the plan identity in calibration and runs. */
export const plans = [
    { profile: "clock-read", size: 0, mode: "sync" },
    { profile: "empty-call", size: 0, mode: "sync" },
    ...sizes.flatMap((size) => [
        ...[
            "stable",
            "mixed",
            "churn",
            "once",
            "register",
            "register-mixed",
            "stop",
            "clear",
        ].map((profile) => ({
            profile,
            size,
            mode: "sync",
        })),
        ...["stable", "mixed"].map((profile) => ({
            profile,
            size,
            mode: "async",
        })),
        ...(size > 0
            ? [
                  {
                      profile: "nested",
                      size,
                      mode: "sync",
                  },
                  {
                      profile: "errors",
                      size,
                      mode: "sync",
                  },
                  {
                      profile: "errors",
                      size,
                      mode: "async",
                  },
              ]
            : []),
        ...(size > 1
            ? [
                  {
                      profile: "blocked-mutation",
                      size,
                      mode: "async",
                  },
              ]
            : []),
    ]),
];

export function expectedCalls({ profile, size }) {
    switch (profile) {
        case "stable":
        case "once":
        case "errors":
            return Array.from({ length: size }, (_, index) => index + 1);
        case "mixed": {
            const ids = [];
            for (let group = 3; group >= 0; group--) {
                for (let id = group + 1; id <= size; id += 4) {
                    ids.push(id);
                }
            }
            return ids;
        }
        case "churn":
            return Array.from({ length: size }, (_, index) => index + 2);
        case "nested":
            return [
                1,
                size + 1,
                size + 2,
                ...Array.from({ length: size - 1 }, (_, index) => index + 2),
            ];
        case "blocked-mutation":
            return [
                1,
                ...Array.from({ length: size - 2 }, (_, index) => index + 3),
            ];
        default:
            return [];
    }
}

function dispatchSync(listeners, input) {
    for (const listener of listeners) {
        listener(input);
    }
}

async function dispatchSequential(listeners, input) {
    for (const listener of listeners) {
        await listener(input);
    }
}

function registrations(size, makeListener, mixed = false) {
    return Array.from({ length: size }, (_, index) => ({
        id: index + 1,
        priority: mixed ? index % 4 : 0,
        listener: makeListener(index + 1),
    }));
}

function prepareRegistry(profile, entries, count, makeListener) {
    const makeRegistry = () =>
        new Map(entries.map(({ id, listener }) => [id, listener]));
    const registries = Array.from({ length: count }, () =>
        profile === "register" ? new Map() : makeRegistry(),
    );
    switch (profile) {
        case "register":
            return {
                start(index) {
                    const registry = registries[index];
                    for (const { id, listener } of entries) {
                        registry.set(id, listener);
                    }
                },
                validate() {
                    for (const registry of registries) {
                        assert.equal(registry.size, entries.length);
                        for (const { id, listener } of entries) {
                            assert.equal(registry.get(id), listener);
                        }
                    }
                },
            };
        case "churn": {
            const replacementId = entries.length + 1;
            const replacement = makeListener(replacementId);
            return {
                start(index) {
                    const registry = registries[index];
                    if (entries.length > 0) {
                        registry.delete(1);
                        registry.set(replacementId, replacement);
                    }
                    dispatchSync(registry.values(), payload);
                },
                validate() {
                    for (const registry of registries) {
                        assert.equal(registry.size, entries.length);
                    }
                },
            };
        }
        default:
            return {
                start(index) {
                    const registry = registries[index];
                    if (profile === "clear") {
                        registry.clear();
                        return;
                    }
                    for (const [id, listener] of registry) {
                        registry.delete(id);
                        if (profile === "once") {
                            listener(payload);
                        }
                    }
                },
                validate() {
                    for (const registry of registries) {
                        assert.equal(registry.size, 0);
                        if (profile !== "stop") {
                            dispatchSync(registry.values(), payload);
                        }
                    }
                },
            };
    }
}

function prepareMixedRegistration(entries, count) {
    const lists = Array.from({ length: count }, () => []);
    const expected = expectedCalls({ profile: "mixed", size: entries.length });
    return {
        start(index) {
            const list = lists[index];
            for (const entry of entries) {
                const next = list.findIndex(
                    ({ priority }) => priority < entry.priority,
                );
                if (next === -1) {
                    list.push(entry);
                } else {
                    list.splice(next, 0, entry);
                }
            }
        },
        validate() {
            for (const list of lists) {
                assert.deepEqual(
                    list.map(({ id }) => id),
                    expected,
                );
            }
        },
    };
}

function prepareBlocked(entries, count, makeListener) {
    const gates = Array.from({ length: count }, () => Promise.withResolvers());
    const registries = gates.map(
        () => new Map(entries.map(({ id, listener }) => [id, listener])),
    );
    const replacement = makeListener(entries.length + 1);
    return {
        async start(index) {
            const registry = registries[index];
            const snapshot = Array.from(registry.keys());
            const first = registry.get(snapshot[0]);
            first(payload);
            await gates[index].promise;
            for (let position = 1; position < snapshot.length; position++) {
                const listener = registry.get(snapshot[position]);
                if (listener !== undefined) {
                    await listener(payload);
                }
            }
        },
        release(index) {
            const registry = registries[index];
            registry.delete(2);
            registry.set(entries.length + 1, replacement);
            gates[index].resolve();
        },
        validate() {
            for (const registry of registries) {
                assert.equal(registry.size, entries.length);
                assert.equal(registry.has(2), false);
                assert.equal(registry.get(entries.length + 1), replacement);
            }
        },
    };
}

function prepareErrors(entries, count, mode) {
    const first = new Error("first fixture failure");
    const last = new Error("last fixture failure");
    const expected = entries.length === 1 ? [first] : [first, last];
    const errorsByOperation = new Array(count);
    const listeners = entries.map(({ listener }, index) => (input) => {
        listener(input);
        if (index === 0) {
            throw first;
        }
        if (index === entries.length - 1) {
            if (mode === "async") {
                return Promise.reject(last);
            }
            throw last;
        }
    });
    const startSync = () => {
        const causes = [];
        for (const listener of listeners) {
            try {
                listener(payload);
            } catch (error) {
                causes.push(error);
            }
        }
        throw new AggregateError(causes);
    };
    const startAsync = async () => {
        const causes = [];
        for (const listener of listeners) {
            try {
                await listener(payload);
            } catch (error) {
                causes.push(error);
            }
        }
        throw new AggregateError(causes);
    };
    return {
        start: mode === "async" ? startAsync : startSync,
        onError(index, error) {
            errorsByOperation[index] = error;
        },
        validate() {
            for (const outcome of errorsByOperation) {
                assert.ok(outcome instanceof AggregateError);
                assert.equal(outcome.errors.length, expected.length);
                expected.forEach((cause, index) =>
                    assert.equal(outcome.errors[index], cause),
                );
            }
        },
    };
}

/** The reference scenario: plain JavaScript with the contract of each profile. */
export function prepareProfile(plan, count, record) {
    const makeListener = (id) => (input) =>
        record(input === payload ? id : -id);
    const mixed = plan.profile === "mixed" || plan.profile === "register-mixed";
    const entries = registrations(plan.size, makeListener, mixed);
    switch (plan.profile) {
        case "clock-read":
            return {
                start: () => {
                    hrtime.bigint();
                },
            };
        case "empty-call":
            return { start: noOp };
        case "stable":
        case "mixed": {
            const listeners = entries
                .toSorted((left, right) => right.priority - left.priority)
                .map(({ listener }) => listener);
            if (plan.mode === "async") {
                return { start: () => dispatchSequential(listeners, payload) };
            }
            return { start: () => dispatchSync(listeners, payload) };
        }
        case "nested": {
            const nestedListeners = [makeListener(plan.size + 1)];
            const afterNested = makeListener(plan.size + 2);
            const [first, ...rest] = entries.map(({ listener }) => listener);
            const listeners = [
                (input) => {
                    first(input);
                    dispatchSync(nestedListeners, input);
                    afterNested(input);
                },
                ...rest,
            ];
            return { start: () => dispatchSync(listeners, payload) };
        }
        case "blocked-mutation":
            return prepareBlocked(entries, count, makeListener);
        case "errors":
            return prepareErrors(entries, count, plan.mode);
        case "register-mixed":
            return prepareMixedRegistration(entries, count);
        default:
            return prepareRegistry(plan.profile, entries, count, makeListener);
    }
}
