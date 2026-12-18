import assert from "node:assert/strict";
import test from "node:test";
import { createEventBus } from "@persevie/ebexjs";
import { createState } from "@persevie/statemanjs";

type Events = {
    "cart.added": { readonly sku: string; readonly quantity: number };
};

for (const batch of [true, false]) {
    test(`deferred cart history (batch=${batch})`, async (context) => {
        const cart = createState({ quantity: 0 }, { batch });
        const events = createEventBus<Events>();
        const history: number[] = [];
        const currentReads: number[] = [];
        const jobs: Promise<void>[] = [];
        let openGate!: () => void;
        const gate = new Promise<void>((resolve) => {
            openGate = resolve;
        });

        async function recordAfterGate(quantity: number): Promise<void> {
            await gate;
            const currentQuantity = cart.get().quantity;
            history.push(quantity);
            currentReads.push(currentQuantity);
        }

        const stop = events.on("cart.added", ({ quantity }) => {
            jobs.push(recordAfterGate(quantity));
        });

        function addOne(): void {
            let quantity = 0;
            const committed = cart.update((draft) => {
                quantity = ++draft.quantity;
            });
            assert.equal(committed, true);
            assert.equal(
                events.emit("cart.added", { sku: "tea", quantity }),
                undefined,
            );
        }

        try {
            addOne();
            addOne();
            addOne();
            assert.equal(jobs.length, 3);
            assert.equal(cart.get().quantity, 3);

            await Promise.resolve();
            assert.deepEqual(history, []);
            assert.deepEqual(currentReads, []);
        } finally {
            stop();
            openGate();
            await Promise.all(jobs);
        }

        assert.equal(events.listenerCount(), 0);
        assert.deepEqual(
            currentReads,
            [3, 3, 3],
            "Current quantities after gate",
        );
        assert.deepEqual(
            history,
            [1, 2, 3],
            "Historical quantities after gate",
        );
        context.diagnostic(JSON.stringify({ batch, history, currentReads }));
    });
}
