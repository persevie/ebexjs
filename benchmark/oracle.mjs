import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";

export function dispatchSync(listeners) {
    for (const listener of listeners) {
        listener();
    }
}

export async function dispatchSequential(listeners) {
    for (const listener of listeners) {
        await listener();
    }
}

export function assertTrace(boundary, actual, expected) {
    assert.deepEqual(actual, expected, boundary);
}

export async function observeSequentialDispatch(publish) {
    const gate = Promise.withResolvers();
    const delivery = Promise.withResolvers();
    const trace = [];
    const publication = publish([
        async () => {
            trace.push("A:start");
            await gate.promise;
            trace.push("A:end");
        },
        () => {
            trace.push("B:start", "B:end");
            delivery.resolve();
        },
    ]);
    const afterReturn = trace.slice();
    const settlement = publication.then(
        () => {
            trace.push("publisher:fulfilled");
        },
        () => {
            trace.push("publisher:rejected");
        },
    );

    // Let an already settled publisher run its observer while the listener remains blocked.
    await setImmediate();
    const whileBlocked = trace.slice();
    gate.resolve();
    await Promise.all([delivery.promise, settlement]);
    return { afterReturn, whileBlocked, trace };
}

export function assertSequentialDispatch({ afterReturn, whileBlocked, trace }) {
    assertTrace("first listener starts before return", afterReturn, [
        "A:start",
    ]);
    assertTrace("publisher is pending while A is blocked", whileBlocked, [
        "A:start",
    ]);
    assertTrace("publisher settles after complete delivery", trace, [
        "A:start",
        "A:end",
        "B:start",
        "B:end",
        "publisher:fulfilled",
    ]);
}
