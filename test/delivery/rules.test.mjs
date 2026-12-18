import assert from "node:assert/strict";
import test from "node:test";
import { asyncEdges } from "./async-edges.mjs";
import { asyncLifecycle } from "./async-lifecycle.mjs";
import { failures } from "./failures.mjs";
import { inputs } from "./inputs.mjs";
import { lifecycle } from "./lifecycle.mjs";
import { ordering } from "./ordering.mjs";
import { createEventBus } from "../subject.mjs";

const suites = [
    ...ordering,
    ...lifecycle,
    ...failures,
    ...inputs,
    ...asyncEdges,
    ...asyncLifecycle,
];
assert.equal(
    typeof createEventBus,
    "function",
    "The module must export createEventBus",
);

for (const [phase, name, exercise] of suites) {
    {
        test(`${phase} ${name}`, { timeout: 2000 }, (t) =>
            exercise(createEventBus, t),
        );
    }
}
