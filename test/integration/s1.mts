import assert from "node:assert/strict";
import { createEventBus } from "@persevie/ebexjs";
import { createState } from "@persevie/statemanjs";

type Events = {
    "cart.added": { readonly sku: string; readonly quantity: number };
};

type AddResult = {
    committed: true;
    quantity: number;
    deliveryError?: unknown;
};

async function checkCartCommand(batch: boolean): Promise<void> {
    const cart = createState({ quantity: 0 }, { batch });
    const events = createEventBus<Events>();
    const rendered: number[] = [];
    const facts: number[] = [];
    const late: number[] = [];
    const analytics: number[] = [];
    const expectedFacts = [1, 2, 3];
    const expectedRendered = batch ? [3] : expectedFacts;
    const failure = new Error("analytics failed");

    const stopView = cart.subscribe((state) => {
        rendered.push(state.quantity);
    });
    const stopAnalytics = events.on("cart.added", ({ quantity }) => {
        analytics.push(quantity);
        assert.equal(cart.get().quantity, quantity);
        if (quantity === 2) throw failure;
    });
    const stopFacts = events.on("cart.added", ({ quantity }) => {
        facts.push(quantity);
    });

    function addOne(): AddResult {
        let quantity = 0;
        const committed = cart.update((draft) => {
            quantity = ++draft.quantity;
            if (quantity > 3) throw new RangeError("limit");
        });
        assert.equal(committed, true);
        try {
            events.emit("cart.added", { sku: "tea", quantity });
            return { committed: true, quantity };
        } catch (deliveryError) {
            return { committed: true, quantity, deliveryError };
        }
    }

    let stopLate: (() => void) | undefined;
    try {
        assert.deepEqual(addOne(), { committed: true, quantity: 1 });
        const second = addOne();
        assert.equal(second.committed, true);
        assert.equal(second.quantity, 2);
        assert.ok(second.deliveryError instanceof AggregateError);
        assert.equal(second.deliveryError.errors.length, 1);
        assert.equal(second.deliveryError.errors[0], failure);
        assert.equal(cart.get().quantity, 2);
        assert.deepEqual(addOne(), { committed: true, quantity: 3 });
        assert.throws(addOne, { name: "RangeError", message: "limit" });
        assert.deepEqual(rendered, batch ? [] : expectedFacts);

        stopLate = events.on("cart.added", ({ quantity }) => {
            late.push(quantity);
        });
        await Promise.resolve();
        assert.equal(cart.get().quantity, 3);
        assert.deepEqual(facts, expectedFacts);
        assert.deepEqual(analytics, expectedFacts);
        assert.deepEqual(rendered, expectedRendered);
        assert.deepEqual(late, []);
    } finally {
        stopLate?.();
        stopFacts();
        stopAnalytics();
        stopView();
    }

    cart.update((draft) => {
        draft.quantity = 0;
    });
    assert.deepEqual(addOne(), { committed: true, quantity: 1 });
    await Promise.resolve();
    const afterCleanup = cart.get().quantity;
    assert.equal(afterCleanup, 1);
    assert.equal(events.listenerCount(), 0);

    const reconnectedRendered = [cart.get().quantity];
    const reconnectedFacts: number[] = [];
    const stopReconnectedView = cart.subscribe((state) => {
        reconnectedRendered.push(state.quantity);
    });
    const stopReconnectedFacts = events.on("cart.added", ({ quantity }) => {
        reconnectedFacts.push(quantity);
    });
    try {
        await Promise.resolve();
        assert.deepEqual(reconnectedRendered, [1]);
        assert.deepEqual(reconnectedFacts, []);

        assert.deepEqual(addOne(), { committed: true, quantity: 2 });
        assert.deepEqual(addOne(), { committed: true, quantity: 3 });
        assert.deepEqual(reconnectedFacts, [2, 3], "Reconnected facts");
        assert.deepEqual(reconnectedRendered, batch ? [1] : [1, 2, 3]);

        await Promise.resolve();
        assert.deepEqual(
            reconnectedRendered,
            batch ? [1, 3] : [1, 2, 3],
            "Reconnected view after notification flush",
        );
        assert.equal(cart.get().quantity, 3);
    } finally {
        stopReconnectedFacts();
        stopReconnectedView();
    }

    assert.equal(events.listenerCount(), 0);
    assert.deepEqual(facts, expectedFacts);
    assert.deepEqual(analytics, expectedFacts);
    assert.deepEqual(rendered, expectedRendered);
    assert.deepEqual(late, []);
    console.log(
        JSON.stringify({
            batch,
            facts,
            rendered,
            late,
            afterCleanup,
            reconnectedFacts,
            reconnectedRendered,
            afterReconnect: cart.get().quantity,
        }),
    );
}

for (const batch of [true, false]) {
    await checkCartCommand(batch);
}
