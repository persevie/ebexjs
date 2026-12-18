import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { createModel } from "./async-mixed-model.mjs";
import { observeResources } from "./async-resources.mjs";
import { causes } from "./failures.mjs";
import { createEventBus } from "../subject.mjs";

const names = ["cart.added", "cart.removed"];
const seeds = [0x21f0aaad, 0x9e3779b9, 0xd192ed03];
const maxPending = 3;
const randomSteps = 256;
const operations = [
    "subscribe",
    "subscribe",
    "subscribe",
    "subscribe",
    "stop",
    "abort",
    "clear-name",
    "clear-all",
    "emit",
    "emit",
    "emit-async",
    "emit-async",
    "emit-async",
    "release",
    "release",
];
const behaviors = ["plain", "throw", "await", "reject"];

function randomFrom(seed) {
    let state = seed;
    return (limit) => {
        state ^= state << 13;
        state ^= state >>> 17;
        state ^= state << 5;
        return (state >>> 0) % limit;
    };
}

function driveCandidate(bus, resources) {
    const stops = [];
    const controllers = new Map();
    const gates = new Map();
    const payloads = new Map();
    const failures = new Map();
    const deliveries = [];
    const outcomes = [];
    let closing = false;

    function controller(signal) {
        if (!controllers.has(signal))
            controllers.set(signal, new AbortController());
        return controllers.get(signal);
    }

    function subscribe({ id, name, signal, priority, once, behavior }) {
        const failure = new Error(`listener ${id} failed`);
        failures.set(id, failure);
        const options = {
            priority,
            signal:
                signal === undefined ? undefined : controller(signal).signal,
        };
        const listener = (payload) =>
            resources.outside(() => {
                assert.equal(
                    payload,
                    payloads.get(payload.id),
                    "payload identity",
                );
                deliveries.push([payload.id, id]);
                if (behavior === "throw") throw failure;
                if (
                    !closing &&
                    payload.async &&
                    (behavior === "await" || behavior === "reject")
                ) {
                    const key = `${payload.id}/${id}`;
                    assert.ok(
                        !gates.has(key),
                        "listener started twice for one publication",
                    );
                    const gate = Promise.withResolvers();
                    gates.set(key, {
                        ...gate,
                        failure: behavior === "reject" ? failure : undefined,
                    });
                    return gate.promise;
                }
            });
        stops[id] = resources.run(() =>
            bus[once ? "once" : "on"](name, listener, options),
        );
    }

    function publish({ op, id, name }, expected, blocked, context) {
        const payload = Object.freeze({ id, async: op === "emit-async" });
        payloads.set(id, payload);
        if (op === "emit") {
            let value;
            let error;
            try {
                value = resources.run(() => bus.emit(name, payload));
            } catch (caught) {
                error = caught;
            }
            outcomes.push({ id, error, value });
            assert.deepEqual(
                deliveries,
                expected.calls,
                `${context}: synchronous delivery`,
            );
            return;
        }

        const publication = resources.run(() => bus.emitAsync(name, payload));
        assert.ok(
            publication instanceof Promise,
            `${context}: expected publisher Promise`,
        );
        void publication.then(
            (value) => outcomes.push({ id, value }),
            (error) => outcomes.push({ id, error }),
        );
        assert.deepEqual(
            deliveries.slice(0, 1),
            expected.calls.slice(0, 1),
            `${context}: first listener before return`,
        );
        if (blocked === expected.calls[0]?.[1] && blocked !== undefined)
            assert.deepEqual(
                deliveries,
                expected.calls,
                `${context}: delivery behind closed barrier`,
            );
    }

    function apply(command, expected, waitingFor, context) {
        switch (command.op) {
            case "subscribe":
                subscribe(command);
                break;
            case "stop":
                resources.run(() => stops[command.id]?.());
                break;
            case "abort":
                resources.run(() => controller(command.signal).abort());
                break;
            case "clear":
                resources.run(() =>
                    command.name === undefined
                        ? bus.clear()
                        : bus.clear(command.name),
                );
                break;
            case "emit":
            case "emit-async":
                publish(command, expected, waitingFor, context);
                break;
            case "release": {
                const key = `${command.id}/${command.listener}`;
                const gate = gates.get(key);
                assert.ok(
                    gate,
                    `${context}: no gate for expected listener ${key}`,
                );
                gates.delete(key);
                if (gate.failure === undefined) gate.resolve();
                else gate.reject(gate.failure);
                break;
            }
        }
    }

    function verify(expected, context) {
        assert.deepEqual(
            deliveries.splice(0),
            expected.calls,
            `${context}: delivery trace`,
        );
        const counts = resources.run(() => [
            ...names.map((name) => bus.listenerCount(name)),
            bus.listenerCount(),
        ]);
        assert.deepEqual(
            counts,
            expected.counts,
            `${context}: listener counts`,
        );
        assert.deepEqual(
            outcomes.map(({ id }) => id),
            expected.outcomes.map(({ id }) => id),
            `${context}: publisher completions`,
        );
        for (const [index, outcome] of outcomes.entries()) {
            const { errors } = expected.outcomes[index];
            if (errors.length === 0) {
                assert.equal(outcome.error, undefined, context);
                assert.equal(outcome.value, undefined, context);
            } else {
                causes(errors.map((id) => failures.get(id)))(outcome.error);
            }
            payloads.delete(outcome.id);
        }
        outcomes.length = 0;
        resources.assertTasks(context);
    }

    return {
        apply,
        verify,
        assertDrained: () =>
            assert.equal(gates.size, 0, "fixture gates after drain"),
        close() {
            closing = true;
            for (const gate of gates.values()) gate.resolve();
        },
    };
}

function randomCommand(random, pending, lastSubscription, signal) {
    let op = operations[random(operations.length)];
    if (op === "release" && pending.length === 0) op = "emit-async";
    if (op === "emit-async" && pending.length >= maxPending) op = "release";
    const name = names[random(names.length)];
    switch (op) {
        case "subscribe":
            return {
                op,
                name,
                priority: random(3) - 1,
                once: random(2) === 0,
                behavior: behaviors[random(behaviors.length)],
                signal:
                    random(3) === 0
                        ? undefined
                        : Math.max(0, signal - random(2)),
            };
        case "stop":
            return { op, id: Math.max(0, lastSubscription - random(8)) };
        case "abort":
            return { op, signal };
        case "clear-name":
            return { op: "clear", name };
        case "clear-all":
            return { op: "clear" };
        case "release":
            return { op, id: pending[random(pending.length)] };
        default:
            return { op, name };
    }
}

const prefix = [
    {
        op: "subscribe",
        name: names[0],
        priority: 2,
        behavior: "await",
        signal: 0,
    },
    {
        op: "subscribe",
        name: names[0],
        priority: 1,
        behavior: "reject",
        once: true,
    },
    {
        op: "subscribe",
        name: names[0],
        priority: 0,
        behavior: "plain",
        signal: 0,
    },
    { op: "subscribe", name: names[0], priority: 0, behavior: "plain" },
    { op: "emit-async", name: names[0] },
    { op: "emit-async", name: names[0] },
    { op: "abort", signal: 0 },
    { op: "subscribe", name: names[0], priority: 3, behavior: "plain" },
    { op: "release", id: 1 },
    { op: "release", id: 1 },
    { op: "release", id: 0 },
    { op: "emit", name: names[0] },
    { op: "subscribe", name: names[1], priority: 0, behavior: "throw" },
    { op: "emit", name: names[1] },
    { op: "emit-async", name: names[1] },
];

for (const seed of seeds) {
    const label = `seed 0x${seed.toString(16)}`;
    test(
        `mixed async operations with ${label}`,
        { timeout: 5000 },
        async () => {
            const random = randomFrom(seed);
            const model = createModel(names);
            const resources = observeResources();
            const driver = driveCandidate(
                resources.run(createEventBus),
                resources,
            );
            let nextSubscription = 0;
            let nextPublication = 0;
            let signal = 0;
            let step = 0;

            async function run(command) {
                command = { ...command };
                const { op } = command;
                if (op === "subscribe") command.id = nextSubscription++;
                if (op === "emit" || op === "emit-async")
                    command.id = nextPublication++;
                if (op === "abort") signal++;
                if (op === "release")
                    command.listener = model.waitingFor(command.id);
                const context = `${label}, step ${step++}, ${JSON.stringify(command)}`;
                const expected = model.apply(command);
                driver.apply(
                    command,
                    expected,
                    model.waitingFor(command.id),
                    context,
                );
                await setImmediate();
                driver.verify(expected, context);
                if (model.pendingIds().length === 0)
                    resources.assertDrained(context);
                else if (command.op === "emit-async" && command.id === 0)
                    resources.assertPending(context);
            }

            try {
                for (const command of prefix) await run(command);
                for (let index = 0; index < randomSteps; index++) {
                    await run(
                        randomCommand(
                            random,
                            model.pendingIds(),
                            nextSubscription - 1,
                            signal,
                        ),
                    );
                }
                await run({ op: "clear" });
                for (const id of model.pendingIds())
                    await run({ op: "release", id });
                await setImmediate();
                driver.verify(
                    { calls: [], outcomes: [], counts: [0, 0, 0] },
                    label,
                );
                driver.assertDrained();
                resources.assertDrained(label);
            } finally {
                driver.close();
                resources.close();
            }
        },
    );
}
