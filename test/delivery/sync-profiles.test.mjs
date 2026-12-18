import assert from "node:assert/strict";
import test from "node:test";
import { hasCandidate, prepareCandidate } from "../../benchmark/subjects.mjs";
import {
    expectedCalls,
    plans as all,
} from "../../benchmark/timing-profiles.mjs";
import { createTrace } from "../../benchmark/timing-worker.mjs";
import { createEventBus } from "../subject.mjs";

// Every sync benchmark profile must do what it claims on the built package.
const plans = all.filter((plan) => plan.mode === "sync" && hasCandidate(plan));
const profiles = ({ profile, size }) => `${profile}/${size}`;
assert.equal(new Set(plans.map(profiles)).size, 48);

const operations = 2;
function execute(plan, trace) {
    const scenario = prepareCandidate(
        createEventBus,
        plan,
        operations,
        trace.record,
    );
    for (let index = 0; index < operations; index++) {
        let result;
        try {
            result = scenario.start(index);
        } catch (error) {
            if (scenario.onError === undefined) throw error;
            scenario.onError(index, error);
        }
        assert.equal(
            result,
            undefined,
            "sync profile should complete at return",
        );
        trace.end(index);
    }
    scenario.validate?.();
}

for (const plan of plans) {
    test(`sync profile ${profiles(plan)}`, () => {
        const trace = createTrace(expectedCalls(plan), operations);
        execute(plan, trace);
        trace.validate();
    });
}

test("profile smoke rejects an equal-count trace from a wrongly selected scenario", () => {
    const mixed = plans.find(
        ({ profile, size }) => profile === "mixed" && size === 8,
    );
    const stable = plans.find(
        ({ profile, size }) => profile === "stable" && size === 8,
    );
    const expected = expectedCalls(mixed);
    const trace = createTrace(expected, operations);
    execute(stable, trace);
    assert.equal(trace.position, expected.length * operations);
    assert.throws(() => trace.validate(), { code: "TRACE_MISMATCH" });
});
