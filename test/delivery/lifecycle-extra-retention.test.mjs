import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import test from "node:test";
import { createEventBus } from "../subject.mjs";

assert.equal(
    typeof globalThis.gc,
    "function",
    "Use node --expose-gc for the retention check",
);
assert.equal(typeof createEventBus, "function");

const event = "retention";
const cases = [
    ["stop", (bus, stop) => stop()],
    ["once", (bus) => bus.emit(event)],
    ["abort", (bus, stop, controller) => controller.abort()],
    ["clear(name)", (bus) => bus.clear(event)],
    ["clear()", (bus) => bus.clear()],
];

function disposedRegistration(label, dispose) {
    const bus = createEventBus();
    const controller = new AbortController();
    const capture = { label };
    const listener = () => capture;
    const options = { signal: controller.signal };
    const stop =
        label === "once"
            ? bus.once(event, listener, options)
            : bus.on(event, listener, options);
    assert.equal(bus.listenerCount(event), 1);
    dispose(bus, stop, controller);
    assert.equal(bus.listenerCount(event), 0);
    return {
        label,
        bus,
        stop,
        signal: controller.signal,
        busRef: new WeakRef(bus),
        listenerRef: new WeakRef(listener),
        captureRef: new WeakRef(capture),
    };
}

async function collect(references) {
    let pending = references;
    for (let attempt = 1; attempt <= 8; attempt++) {
        await setImmediate();
        globalThis.gc();
        pending = pending.filter(([, ref]) => ref.deref() !== undefined);
        if (pending.length === 0) return attempt;
    }
    assert.fail(
        `Still reachable in the bounded probe: ${pending.map(([label]) => label).join(", ")}`,
    );
}

test(
    "disposed registrations release callbacks and buses while stop functions remain live",
    { timeout: 2500 },
    async (context) => {
        const registrations = cases.map(([label, dispose]) =>
            disposedRegistration(label, dispose),
        );
        const listenerChecks = registrations.flatMap(
            ({ label, listenerRef, captureRef }) => [
                [`${label} callback`, listenerRef],
                [`${label} capture`, captureRef],
            ],
        );
        const callbackAttempts = await collect(listenerChecks);

        for (const registration of registrations) {
            assert.equal(
                registration.busRef.deref(),
                registration.bus,
                "strong reference control",
            );
            registration.bus = undefined;
        }
        const busAttempts = await collect(
            registrations.map(({ label, busRef }) => [`${label} bus`, busRef]),
        );
        for (const { stop, signal } of registrations) {
            assert.ok(signal instanceof AbortSignal);
            stop();
        }
        context.diagnostic(
            `Collected the callback and capture probes within ${callbackAttempts} GC turn(s), buses within ${busAttempts} GC turn(s)`,
        );
    },
);

function keepPeers(stop, peers) {
    return () => {
        stop();
        return peers;
    };
}

function disposedWithActivePeers(retainPeers) {
    const bus = createEventBus();
    const sameNameCapture = { label: "same name" };
    const otherNameCapture = { label: "other name" };
    const sameNameListener = () => sameNameCapture;
    const otherNameListener = () => otherNameCapture;
    const stop = bus.on(event, () => {});
    bus.on(event, sameNameListener);
    bus.on("other", otherNameListener);

    stop();
    assert.equal(bus.listenerCount(event), 1);
    assert.equal(bus.listenerCount("other"), 1);
    return {
        stop: retainPeers
            ? keepPeers(stop, [sameNameListener, otherNameListener])
            : stop,
        facade: new WeakRef(bus),
        peers: [
            ["same-name callback", new WeakRef(sameNameListener)],
            ["same-name capture", new WeakRef(sameNameCapture)],
            ["other-name callback", new WeakRef(otherNameListener)],
            ["other-name capture", new WeakRef(otherNameCapture)],
        ],
    };
}

test(
    "a disposed stop does not retain active peer registrations",
    { timeout: 2500 },
    async () => {
        const probe = disposedWithActivePeers(false);
        await collect([["bus facade", probe.facade], ...probe.peers]);
        probe.stop();
    },
);

test(
    "peer reachability catches a leak even when the facade is released",
    { timeout: 2500 },
    async () => {
        const probe = disposedWithActivePeers(true);
        await collect([["bus facade", probe.facade]]);
        await assert.rejects(collect(probe.peers), {
            code: "ERR_ASSERTION",
            message:
                /^Still reachable in the bounded probe: same-name callback, same-name capture, other-name callback, other-name capture$/,
        });
        const [sameName, otherName] = probe.stop();
        assert.equal(probe.peers[0][1].deref(), sameName);
        assert.equal(probe.peers[1][1].deref(), sameName());
        assert.equal(probe.peers[2][1].deref(), otherName);
        assert.equal(probe.peers[3][1].deref(), otherName());
    },
);
