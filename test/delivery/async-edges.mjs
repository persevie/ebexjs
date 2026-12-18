import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import { causes } from "./failures.mjs";
import { verifyTrace, watchPublication } from "./traces.mjs";

async function separateNames(createEventBus) {
    const bus = createEventBus();
    const trace = [];
    const healthyGate = Promise.withResolvers();
    const failingGate = Promise.withResolvers();
    const failure = Symbol("failure for isolated publisher");
    bus.on("healthy", async () => {
        trace.push("healthy:start");
        await healthyGate.promise;
        trace.push("healthy:end");
    });
    bus.on("failing", async () => {
        trace.push("failing:start");
        await failingGate.promise;
        trace.push("failing:throw");
        throw failure;
    });
    bus.on("failing", () => trace.push("failing:next"));

    const healthy = watchPublication(bus.emitAsync("healthy"), () =>
        trace.push("healthy:fulfilled"),
    );
    let failing;
    try {
        const publication = bus.emitAsync("failing");
        assert.ok(publication instanceof Promise);
        failing = publication.then(
            () => trace.push("failing:fulfilled"),
            (error) => {
                trace.push("failing:rejected");
                return error;
            },
        );
        assert.deepEqual(trace, ["healthy:start", "failing:start"]);
        failingGate.resolve();
        causes([failure])(await failing);
        await setImmediate();
        verifyTrace("isolatedFailureWhileBlocked", trace);
    } finally {
        failingGate.resolve();
        healthyGate.resolve();
        await Promise.all([failing, healthy]);
    }
    verifyTrace("isolatedFailureDone", trace);
}

async function resumedDepth(createEventBus) {
    const bus = createEventBus();
    const gate = Promise.withResolvers();
    const trace = [];
    bus.on("driver", async () => {
        trace.push("A:start");
        await gate.promise;
        trace.push("A:end");
    });
    bus.on("driver", () => {
        trace.push("B:resume");
        bus.emit("depth", 1);
    });
    bus.on("depth", (depth) => {
        if (depth === 0) {
            trace.push("recovered");
        } else {
            trace.push(depth);
            if (depth < 63) bus.emit("depth", depth + 1);
            if (depth === 63) {
                assert.throws(() => bus.emit("depth", 64), RangeError);
                trace.push("reject:64");
            }
        }
    });
    const publication = watchPublication(bus.emitAsync("driver"), () =>
        trace.push("publisher:fulfilled"),
    );
    try {
        assert.deepEqual(trace, ["A:start"]);
    } finally {
        gate.resolve();
        await publication;
    }
    bus.emit("depth", 0);
    verifyTrace("resumedDepthBoundary", trace);
}

async function throwingThenGetter(createEventBus) {
    const bus = createEventBus();
    const trace = [];
    const failure = new Error("async getter failure");
    const thenable = {
        get then() {
            trace.push("then:get");
            throw failure;
        },
    };
    bus.on("x", () => {
        trace.push("A:start");
        return thenable;
    });
    bus.on("x", () => trace.push("B"));
    const publication = bus.emitAsync("x");
    assert.ok(publication instanceof Promise);
    await assert.rejects(publication, (error) => {
        trace.push("publisher:rejected");
        return causes([failure])(error);
    });
    verifyTrace("asyncThenGetter", trace);
}

async function awaitThenable(createEventBus) {
    const bus = createEventBus();
    const gate = Promise.withResolvers();
    const trace = [];
    let correctReceiver;
    const thenable = {
        get then() {
            trace.push("then:get");
            return function (resolve) {
                correctReceiver = this === thenable;
                trace.push("then:call");
                void gate.promise.then(() => {
                    trace.push("then:resolve");
                    resolve();
                });
            };
        },
    };
    bus.on("x", () => {
        trace.push("A:start");
        return thenable;
    });
    bus.on("x", () => trace.push("B"));

    const publication = watchPublication(bus.emitAsync("x"), () =>
        trace.push("publisher:fulfilled"),
    );
    try {
        assert.deepEqual(trace, ["A:start", "then:get"]);
        await setImmediate();
        assert.equal(correctReceiver, true);
        verifyTrace("asyncThenableBlocked", trace);
    } finally {
        gate.resolve();
        await publication;
    }
    verifyTrace("asyncThenableDone", trace);
}

export const asyncEdges = [
    [
        "async",
        "O4/E1 different names isolate a rejected publisher",
        separateNames,
    ],
    [
        "async",
        "O6 resumed listener occupies a synchronous section",
        resumedDepth,
    ],
    [
        "async",
        "E1 throwing then getter retains the original cause",
        throwingThenGetter,
    ],
    ["async", "O3 awaits a callable thenable with its receiver", awaitThenable],
];
