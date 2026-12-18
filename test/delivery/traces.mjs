import assert from "node:assert/strict";
import { env } from "node:process";
import { assertTrace } from "../../benchmark/oracle.mjs";

const expected = {
    priority: ["D", "A", "B", "C", "E"],
    resubscribe: ["D", "A", "C", "B", "E"],
    nestedSync: ["A1", "Y", "A2", "B"],
    blockedAsync: ["A:start"],
    completedAsync: [
        "A:start",
        "A:end",
        "B:start",
        "B:end",
        "publisher:fulfilled",
    ],
    independentStart: ["start:1", "start:2"],
    independentSecond: ["start:1", "start:2", "end:2", "settled:2"],
    independentDone: [
        "start:1",
        "start:2",
        "end:2",
        "settled:2",
        "end:1",
        "settled:1",
    ],
    nestedAsync: ["A:start", "Y", "A:end", "B"],
    isolatedFailureWhileBlocked: [
        "healthy:start",
        "failing:start",
        "failing:throw",
        "failing:next",
        "failing:rejected",
    ],
    isolatedFailureDone: [
        "healthy:start",
        "failing:start",
        "failing:throw",
        "failing:next",
        "failing:rejected",
        "healthy:end",
        "healthy:fulfilled",
    ],
    resumedDepthBoundary: [
        "A:start",
        "A:end",
        "B:resume",
        ...Array.from({ length: 63 }, (_, index) => index + 1),
        "reject:64",
        "publisher:fulfilled",
        "recovered",
    ],
    asyncThenGetter: ["A:start", "then:get", "B", "publisher:rejected"],
    asyncThenableBlocked: ["A:start", "then:get", "then:call"],
    asyncThenableDone: [
        "A:start",
        "then:get",
        "then:call",
        "then:resolve",
        "B",
        "publisher:fulfilled",
    ],
    depthBoundary: [
        ...Array.from({ length: 64 }, (_, index) => index + 1),
        "other",
        "reject:65",
        "recovered",
    ],
    snapshotSync: ["A:outer", "A:inner", "C:inner", "A:next", "C:next"],
    snapshotAsync: [
        "A:start:first",
        "A:end:first",
        "A:start:next",
        "A:end:next",
        "C:next",
    ],
    onceRace: [
        "A:1:start",
        "A:2:start",
        "A:2:end",
        "B:2",
        "done:2",
        "A:1:end",
        "done:1",
    ],
    activeAbort: ["A:start", "A:end", "C", "done"],
    clearAndResubscribe: [
        "A:start:old",
        "Y",
        "D:new",
        "F:new",
        "M:new",
        "F:new",
        "E:new",
        "A:end:old",
        "done:old",
        "D:later",
        "M:later",
        "F:later",
        "E:later",
        "other:X",
    ],
    throwingOnceBlocked: [
        "once:outer:count:1",
        "tail:nested",
        "nested:fulfilled",
    ],
    throwingOnce: [
        "once:outer:count:1",
        "tail:nested",
        "nested:fulfilled",
        "once:throw",
        "tail:outer",
        "outer:rejected",
        "tail:later",
    ],
    asyncNames: ["a b", "__proto__", "42"],
};

export function verifyTrace(name, actual) {
    assert.ok(Object.hasOwn(expected, name), `unknown trace: ${name}`);
    assertTrace(name, actual, expected[name]);
    if (env.EBEXJS_DELIVERY_TRACE === "1") {
        console.log(`delivery-trace ${JSON.stringify({ name, actual })}`);
    }
}

export function watchPublication(publication, onSuccess) {
    assert.ok(publication instanceof Promise, "emitAsync returns a Promise");
    return publication.then((value) => {
        onSuccess();
        return value;
    });
}
