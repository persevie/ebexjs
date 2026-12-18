import assert from "node:assert/strict";
import { verifyTrace } from "./traces.mjs";

function registrationInputs(createEventBus) {
    const bus = createEventBus();
    const trace = [];
    const invalidRegistration = () => trace.push("unexpected registration");
    const failure = new Error("priority getter");
    const invalidNames = [
        "",
        " trailing",
        "trailing\u00a0",
        42,
        Symbol("name"),
    ];

    bus.on("kept", () => trace.push("kept"));
    for (const name of invalidNames) {
        assert.throws(() => bus.on(name, invalidRegistration), TypeError);
        assert.throws(() => bus.emit(name), TypeError);
    }
    for (const callback of [undefined, null, "callback"]) {
        assert.throws(() => bus.on("kept", callback), TypeError);
    }
    for (const options of [null, [], 1, "options"]) {
        assert.throws(
            () => bus.on("kept", invalidRegistration, options),
            TypeError,
        );
    }
    for (const priority of [NaN, Infinity, 0.1, Number.MAX_SAFE_INTEGER + 1]) {
        assert.throws(
            () => bus.on("kept", invalidRegistration, { priority }),
            RangeError,
        );
    }
    assert.throws(
        () => bus.on("kept", invalidRegistration, { priority: "0" }),
        TypeError,
    );
    assert.throws(
        () =>
            bus.on("kept", invalidRegistration, {
                get priority() {
                    throw failure;
                },
            }),
        (error) => error === failure,
    );
    for (const name of ["a b", "__proto__", "42"]) {
        bus.on(name, () => trace.push(name), {
            priority: undefined,
            signal: undefined,
            get irrelevant() {
                throw new Error("only known options are read");
            },
        });
        bus.emit(name);
    }
    bus.emit("kept");
    assert.deepEqual(trace, ["a b", "__proto__", "42", "kept"]);
}

function lifecycleInputs(createEventBus) {
    const bus = createEventBus();
    const calls = [];
    const noOp = () => {};
    bus.on("kept", () => calls.push("kept"));
    for (const name of [
        "",
        " trailing",
        "trailing\u00a0",
        42,
        Symbol("name"),
    ]) {
        assert.throws(() => bus.once(name, noOp), TypeError);
        assert.throws(() => bus.clear(name), TypeError);
        assert.throws(() => bus.listenerCount(name), TypeError);
    }
    assert.throws(() => bus.once("kept", null), TypeError);
    assert.throws(() => bus.once("kept", noOp, []), TypeError);
    assert.throws(() => bus.once("kept", noOp, { priority: NaN }), RangeError);
    assert.throws(
        () =>
            bus.on("kept", noOp, {
                signal: { aborted: false, addEventListener() {} },
            }),
        TypeError,
    );
    assert.throws(
        () =>
            bus.on("kept", noOp, {
                signal: AbortSignal.abort(),
                priority: Infinity,
            }),
        RangeError,
    );
    assert.equal(bus.listenerCount(), 1);
    bus.emit("kept");
    assert.deepEqual(calls, ["kept"]);
}

async function asyncNames(createEventBus) {
    const bus = createEventBus();
    bus.on("valid", () => {});
    const names = ["a b", "__proto__", "42"];
    const trace = [];
    for (const name of names) bus.on(name, () => trace.push(name));
    for (const name of ["", " invalid", "trailing\u00a0", 42, Symbol("x")]) {
        const result = bus.emitAsync(name);
        assert.ok(result instanceof Promise);
        await assert.rejects(result, TypeError);
    }
    assert.equal(bus.listenerCount(), 4);
    assert.deepEqual(trace, []);
    for (const name of names) await bus.emitAsync(name);
    verifyTrace("asyncNames", trace);
}

function payloadFixture(createEventBus, t) {
    const bus = createEventBus();
    const diagnostic = "private payload marker";
    const payload = { data: diagnostic };
    const cause = new Error("listener failed");
    const seen = [];
    const logs = ["error", "warn", "log", "info", "debug", "trace"].map(
        (name) => t.mock.method(console, name, () => {}),
    );
    bus.on("x", (input) => {
        seen.push(input);
        throw cause;
    });
    bus.on("x", (input) => seen.push(input));

    return {
        bus,
        payload,
        check(error) {
            assert.ok(error instanceof AggregateError);
            assert.equal(error.errors.length, 1);
            assert.equal(error.errors[0], cause);
            assert.ok(!String(error).includes(diagnostic));
            assert.deepEqual(payload, { data: diagnostic });
            assert.equal(Object.isExtensible(payload), true);
            assert.equal(seen.length, 2);
            assert.equal(seen[0], payload);
            assert.equal(seen[1], payload);
            for (const log of logs) assert.equal(log.mock.callCount(), 0);
            return true;
        },
    };
}

function syncPayload(createEventBus, t) {
    const { bus, payload, check } = payloadFixture(createEventBus, t);
    assert.throws(() => bus.emit("x", payload), check);
}

function basicPayload(createEventBus) {
    const bus = createEventBus();
    const payload = { count: 1 };
    const seen = [];
    bus.on("x", (input) => seen.push(input));
    bus.on("x", (input) => seen.push(input));
    bus.emit("x", payload);
    assert.equal(seen.length, 2);
    assert.equal(seen[0], payload);
    assert.equal(seen[1], payload);
    assert.deepEqual(payload, { count: 1 });
    assert.equal(Object.isExtensible(payload), true);
}

async function asyncPayload(createEventBus, t) {
    const { bus, payload, check } = payloadFixture(createEventBus, t);
    await assert.rejects(bus.emitAsync("x", payload), check);
}

export const inputs = [
    [
        "sync-basic",
        "B1 validate before changes and preserve valid names",
        registrationInputs,
    ],
    [
        "sync-lifecycle",
        "B1 validation before once or clear changes state",
        lifecycleInputs,
    ],
    [
        "async",
        "B1 invalid async names reject and valid string names are routed",
        asyncNames,
    ],
    ["sync-basic", "B2 sync reference identity", basicPayload],
    ["sync-errors", "B2 sync reference identity and diagnostics", syncPayload],
    ["async", "B2 async reference identity and diagnostics", asyncPayload],
];
