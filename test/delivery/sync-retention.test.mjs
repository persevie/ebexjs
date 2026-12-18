import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import test from "node:test";
import { createEventBus } from "../subject.mjs";

assert.equal(
    typeof globalThis.gc,
    "function",
    "Use node --expose-gc for the retention check",
);
assert.equal(typeof createEventBus, "function");

const event = "document.changed";
const otherEvent = "document.closed";
const generationsPerBlock = 32;
const collectionAttempts = 8;

function registerProbe(bus, method, name, signal, label) {
    const capture = { label };
    const callback = () => capture;
    return {
        stop: bus[method](name, callback, { signal }),
        refs: [
            [`${label} callback`, new WeakRef(callback)],
            [`${label} capture`, new WeakRef(capture)],
        ],
    };
}

function churn(bus, sharedSignal, retired, firstGeneration) {
    for (let offset = 0; offset < generationsPerBlock; offset++) {
        const label = `generation ${firstGeneration + offset}`;
        const controller = new AbortController();
        const stopped = registerProbe(
            bus,
            "on",
            event,
            sharedSignal,
            `${label} stop`,
        );
        const once = registerProbe(
            bus,
            "once",
            event,
            sharedSignal,
            `${label} once`,
        );
        const aborted = registerProbe(
            bus,
            "on",
            event,
            controller.signal,
            `${label} abort`,
        );
        const cleared = registerProbe(
            bus,
            "on",
            event,
            sharedSignal,
            `${label} clear`,
        );

        retired.at(-1)?.stop();
        assert.equal(bus.listenerCount(event), 4, label);
        stopped.stop();
        assert.equal(bus.listenerCount(event), 3, label);
        bus.emit(event);
        assert.equal(bus.listenerCount(event), 2, label);
        controller.abort();
        assert.equal(bus.listenerCount(event), 1, label);
        bus.clear(event);
        assert.equal(bus.listenerCount(event), 0, label);
        assert.equal(bus.listenerCount(otherEvent), 1, label);
        retired.push(stopped, once, aborted, cleared);
    }
}

async function collect(references, block) {
    let pending = references;
    for (let attempt = 1; attempt <= collectionAttempts; attempt++) {
        await setImmediate();
        globalThis.gc();
        pending = pending.filter(([, ref]) => ref.deref() !== undefined);
        if (pending.length === 0) return attempt;
    }
    const examples = pending.slice(0, 4).map(([label]) => label);
    assert.fail(
        `Block ${block}: ${pending.length} retired references still reachable after ${collectionAttempts} GC turns (${examples.join(", ")})`,
    );
}

test(
    "a live bus and shared signal release retired callbacks across generations",
    { timeout: 2500 },
    async (context) => {
        const bus = createEventBus();
        const sharedSignal = new AbortController().signal;
        const { refs: siblingRefs } = registerProbe(
            bus,
            "on",
            otherEvent,
            sharedSignal,
            "active sibling",
        );
        const retired = [];
        let reopened;

        try {
            for (const block of [1, 2]) {
                const firstRetired = retired.length;
                if (reopened) {
                    reopened.stop();
                    retired.push(reopened);
                }
                churn(
                    bus,
                    sharedSignal,
                    retired,
                    (block - 1) * generationsPerBlock + 1,
                );
                reopened = registerProbe(
                    bus,
                    "on",
                    event,
                    sharedSignal,
                    `active generation after block ${block}`,
                );

                const refs = retired
                    .slice(firstRetired)
                    .flatMap((entry) => entry.refs);
                const attempts = await collect(refs, block);
                for (const { stop } of retired) stop();
                assert.equal(sharedSignal.aborted, false);
                assert.equal(bus.listenerCount(event), 1);
                assert.equal(bus.listenerCount(otherEvent), 1);
                for (const [label, ref] of [...siblingRefs, ...reopened.refs]) {
                    assert.ok(ref.deref(), `${label} must remain reachable`);
                }
                context.diagnostic(
                    `Block ${block}: ${refs.length} references collected in ${attempts} GC turn(s), ${retired.length} retired stops still callable`,
                );
            }
        } finally {
            bus.clear();
        }
    },
);
