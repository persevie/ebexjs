import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { createEventBus } from "../subject.mjs";

test(
    "native Promise adoption reads constructor once outside the depth section",
    { timeout: 2000 },
    async () => {
        const bus = createEventBus();
        const gate = Promise.withResolvers();
        let constructorReads = 0;
        let thenReads = 0;
        let deepest = 0;
        let depthError;
        let remainingStarted = false;
        bus.on("deep", (depth) => {
            deepest = Math.max(deepest, depth);
            if (depth < 64) {
                try {
                    bus.emit("deep", depth + 1);
                } catch (error) {
                    depthError = error;
                }
            }
        });
        Object.defineProperties(gate.promise, {
            constructor: {
                get() {
                    constructorReads++;
                    bus.emit("deep", 1);
                    return Promise;
                },
            },
            then: {
                get() {
                    thenReads++;
                    throw new Error("Native await must use the Promise state");
                },
            },
        });
        bus.on("event", () => gate.promise);
        bus.on("event", () => {
            remainingStarted = true;
        });

        let settled = false;
        const publication = bus.emitAsync("event");
        const observeSettlement = () => {
            settled = true;
        };
        void publication.then(observeSettlement, observeSettlement);
        const atReturn = { constructorReads, deepest };
        await setImmediate();
        const beforeRelease = { remainingStarted, settled };

        gate.resolve();
        await publication;
        assert.deepEqual(atReturn, { constructorReads: 1, deepest: 64 });
        assert.equal(depthError, undefined);
        assert.deepEqual(beforeRelease, {
            remainingStarted: false,
            settled: false,
        });
        assert.equal(constructorReads, 1);
        assert.equal(thenReads, 0);
        assert.equal(remainingStarted, true);
    },
);

test(
    "native Promise rejection and a constructor error preserve E1 order",
    { timeout: 2000 },
    async () => {
        const bus = createEventBus();
        const gate = Promise.withResolvers();
        const rejection = new Error("native rejection");
        const constructorError = new Error("constructor getter");
        const invalid = Promise.resolve();
        let rejectionReads = 0;
        let invalidReads = 0;
        let remainingStarted = false;
        Object.defineProperty(gate.promise, "constructor", {
            get() {
                rejectionReads++;
                return Promise;
            },
        });
        Object.defineProperty(invalid, "constructor", {
            get() {
                invalidReads++;
                throw constructorError;
            },
        });
        bus.on("event", () => gate.promise);
        bus.on("event", () => invalid);
        bus.on("event", () => {
            remainingStarted = true;
        });

        const publication = assert.rejects(bus.emitAsync("event"), (error) => {
            assert.ok(error instanceof AggregateError);
            assert.equal(error.errors.length, 2);
            assert.equal(error.errors[0], rejection);
            assert.equal(error.errors[1], constructorError);
            return true;
        });
        gate.reject(rejection);
        await publication;
        assert.equal(rejectionReads, 1);
        assert.equal(invalidReads, 1);
        assert.equal(remainingStarted, true);
    },
);
