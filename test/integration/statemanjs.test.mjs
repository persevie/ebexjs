// S1: EBEXJS and StatemanJS 2.0.0 together, as an application installs them.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, test } from "node:test";
import { createConsumer } from "../consumer.mjs";

const read = (path) =>
    readFileSync(new URL(`../../${path}`, import.meta.url), "utf8");
let consumer;

before(() => {
    consumer = createConsumer(
        {
            "cart.mts": read("examples/cart/cart.mts"),
            "s1.mts": read("test/integration/s1.mts"),
            "async.mts": read("test/integration/async.mts"),
            "snapshot.mts": read("test/integration/snapshot.mts"),
        },
        { statemanjs: true },
    );
});

after(() => consumer?.remove());

test("the cart example records every addition and renders as the store batches", () => {
    const lines = consumer
        .run("cart.mjs")
        .trimEnd()
        .split("\n")
        .map((line) => JSON.parse(line));
    assert.deepEqual(lines, [
        { batch: true, quantity: 3, recorded: [1, 2, 3], rendered: [3] },
        { batch: false, quantity: 3, recorded: [1, 2, 3], rendered: [1, 2, 3] },
    ]);
});

test("a failed effect keeps the write and the late subscriber sees no history", () => {
    consumer.run("s1.mjs");
});

test("overlapping and deferred deliveries keep per-command facts", () => {
    consumer.run("--test", "async.mjs", "snapshot.mjs");
});
