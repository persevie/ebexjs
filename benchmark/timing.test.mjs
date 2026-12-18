import assert from "node:assert/strict";
import test from "node:test";
import { dispatchSequential } from "./oracle.mjs";
import { createTrace } from "./timing-worker.mjs";

test("the timing buffer checks each operation even if the total and combined order match", () => {
    const trace = createTrace([1, 2], 2);
    trace.record(1);
    trace.end(0);
    trace.record(2);
    trace.record(1);
    trace.record(2);
    trace.end(1);
    assert.throws(() => trace.validate(), {
        code: "TRACE_MISMATCH",
        message: "Operation 0, listener 1: expected 2, observed undefined",
    });
});

test("the timing buffer detects overflow and late work beyond the final boundary", () => {
    const overflow = createTrace([1], 1);
    overflow.record(1);
    overflow.record(1);
    overflow.end(0);
    assert.throws(() => overflow.validate(), {
        code: "TRACE_MISMATCH",
        message: "Operation 0: expected 1 calls, observed 2",
    });

    const late = createTrace([1], 1);
    late.record(1);
    late.end(0);
    late.record(1);
    assert.throws(() => late.validate(), {
        code: "TRACE_MISMATCH",
        message: "Unexpected 1 late call(s) after final operation",
    });
});

test(
    "the async reference permits two independent gated publications",
    { timeout: 5000 },
    async () => {
        const trace = [];
        const first = Promise.withResolvers();
        const second = Promise.withResolvers();
        const publish = (name, gate) =>
            dispatchSequential([
                () => {
                    trace.push(`${name}:start`);
                    return gate.promise;
                },
                () => {
                    trace.push(`${name}:end`);
                },
            ]).then(() => {
                trace.push(`${name}:publisher`);
            });
        const publications = [
            publish("first", first),
            publish("second", second),
        ];

        try {
            assert.deepEqual(trace, ["first:start", "second:start"]);
            second.resolve();
            await publications[1];
            assert.deepEqual(trace, [
                "first:start",
                "second:start",
                "second:end",
                "second:publisher",
            ]);
        } finally {
            first.resolve();
            second.resolve();
            await Promise.all(publications);
        }
        assert.deepEqual(trace.slice(-2), ["first:end", "first:publisher"]);
    },
);
