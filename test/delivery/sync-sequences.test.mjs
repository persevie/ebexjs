import assert from "node:assert/strict";
import test from "node:test";
import { createEventBus } from "../subject.mjs";

const names = ["cart.added", "cart.removed"];
const operations = [
    "on",
    "on",
    "once",
    "once",
    "stop",
    "stop",
    "clear-name",
    "clear-all",
    "abort",
    "emit",
    "emit",
    "emit",
    "emit",
    "emit",
    "emit",
    "emit",
];
const steps = 256;
const seeds = [0x21f0aaad, 0x9e3779b9, 0xd192ed03];

function randomFrom(seed) {
    let state = seed;
    return (limit) => {
        state ^= state << 13;
        state ^= state >>> 17;
        state ^= state << 5;
        return (state >>> 0) % limit;
    };
}

for (const seed of seeds) {
    const seedLabel = `seed 0x${seed.toString(16)}`;
    test(`mixed sync operations with ${seedLabel}`, () => {
        const random = randomFrom(seed);
        const bus = createEventBus();
        const stops = [];
        const controllers = [new AbortController()];
        const live = new Map();
        const observed = [];

        for (let step = 0; step < steps; step++) {
            const name = names[random(names.length)];
            const operation = operations[random(operations.length)];
            const context = `${seedLabel}, step ${step}, ${operation} ${name}`;
            const currentSignal = controllers.length - 1;
            const expected = [];

            switch (operation) {
                case "on":
                case "once": {
                    const id = stops.length;
                    const priority = random(3) - 1;
                    const signalId =
                        random(3) === 0
                            ? undefined
                            : Math.max(0, currentSignal - random(2));
                    const signal =
                        signalId === undefined
                            ? undefined
                            : controllers[signalId].signal;
                    stops.push(
                        bus[operation](
                            name,
                            () => {
                                observed.push(id);
                            },
                            { priority, signal },
                        ),
                    );
                    if (signalId === undefined || signalId === currentSignal) {
                        live.set(id, {
                            id,
                            name,
                            priority,
                            signalId,
                            once: operation === "once",
                        });
                    }
                    break;
                }
                case "stop": {
                    const id = Math.max(0, stops.length - 1 - random(6));
                    stops[id]?.();
                    live.delete(id);
                    break;
                }
                case "clear-name":
                    bus.clear(name);
                    for (const entry of live.values()) {
                        if (entry.name === name) live.delete(entry.id);
                    }
                    break;
                case "clear-all":
                    bus.clear();
                    live.clear();
                    break;
                case "abort":
                    controllers[currentSignal].abort();
                    controllers.push(new AbortController());
                    for (const entry of live.values()) {
                        if (entry.signalId === currentSignal)
                            live.delete(entry.id);
                    }
                    break;
                case "emit": {
                    const recipients = [...live.values()]
                        .filter((entry) => entry.name === name)
                        .sort((a, b) => b.priority - a.priority || a.id - b.id);
                    for (const entry of recipients) {
                        expected.push(entry.id);
                        if (entry.once) live.delete(entry.id);
                    }
                    assert.equal(bus.emit(name), undefined, context);
                    break;
                }
            }

            const survivors = [...live.values()];
            const expectedCounts = names.map(
                (event) =>
                    survivors.filter((entry) => entry.name === event).length,
            );
            assert.deepEqual(
                [
                    ...names.map((event) => bus.listenerCount(event)),
                    bus.listenerCount(),
                ],
                [...expectedCounts, live.size],
                `${context}: listener counts`,
            );
            assert.deepEqual(observed, expected, `${context}: delivery trace`);
            observed.length = 0;
        }
    });
}
