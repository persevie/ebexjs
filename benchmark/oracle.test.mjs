import assert from "node:assert/strict";
import test from "node:test";
import {
    assertSequentialDispatch,
    assertTrace,
    dispatchSequential,
    dispatchSync,
    observeSequentialDispatch,
} from "./oracle.mjs";

const registrations = [
    { id: "A", priority: 0 },
    { id: "B", priority: 0 },
    { id: "C", priority: 0 },
    { id: "D", priority: 5 },
];
const expectedOrder = ["D", "A", "B", "C"];

function observeSyncDispatch(deliver = dispatchSync) {
    const trace = [];
    const listeners = registrations
        .toSorted((left, right) => right.priority - left.priority)
        .map(({ id }) => () => {
            trace.push(id);
        });
    const result = deliver(listeners);
    assert.equal(result, undefined);
    return trace;
}

test("direct sync delivers in priority and registration order before return", () => {
    assertTrace("sync listener order", observeSyncDispatch(), expectedOrder);
});

const syncControls = [
    { name: "missing listener", indexes: [0, 1, 3], trace: ["D", "A", "C"] },
    {
        name: "duplicate listener",
        indexes: [0, 1, 2, 2, 3],
        trace: ["D", "A", "B", "B", "C"],
    },
    {
        name: "reordered listeners",
        indexes: [0, 1, 3, 2],
        trace: ["D", "A", "C", "B"],
    },
];

for (const { name, indexes, trace } of syncControls) {
    test(`sync oracle rejects ${name}`, () => {
        const observed = observeSyncDispatch((listeners) => {
            dispatchSync(indexes.map((index) => listeners[index]));
        });
        assert.throws(
            () => assertTrace("sync listener order", observed, expectedOrder),
            {
                code: "ERR_ASSERTION",
                message: /^sync listener order\b/,
                actual: trace,
            },
        );
    });
}

test(
    "sequential async waits for the blocked listener and complete delivery",
    { timeout: 5000 },
    async () => {
        assertSequentialDispatch(
            await observeSequentialDispatch(dispatchSequential),
        );
    },
);

test(
    "async oracle rejects early settlement even with complete delivery",
    { timeout: 5000 },
    async () => {
        const observed = await observeSequentialDispatch(async (listeners) => {
            void dispatchSequential(listeners);
        });

        assertTrace(
            "early control eventually calls every listener",
            observed.trace,
            ["A:start", "publisher:fulfilled", "A:end", "B:start", "B:end"],
        );
        assert.throws(() => assertSequentialDispatch(observed), {
            code: "ERR_ASSERTION",
            message: /^publisher is pending while A is blocked\b/,
            actual: ["A:start", "publisher:fulfilled"],
        });
    },
);
