import assert from "node:assert/strict";
import test from "node:test";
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

function createGate() {
    let open!: () => void;
    const pending = new Promise<void>((resolve) => {
        open = resolve;
    });
    return { pending, open };
}

for (const batch of [true, false]) {
    test(`overlapping cart deliveries (batch=${batch})`, async (context) => {
        const cart = createState({ quantity: 0 }, { batch });
        const events = createEventBus<Events, "cart.added">();
        const firstGate = createGate();
        const secondGate = createGate();
        const failure = new Error("analytics failed for the first addition");
        const starts: [number, number][] = [];
        const reads: [number, number][] = [];
        const facts: number[] = [];
        const rendered: number[] = [];
        const completed: number[] = [];

        const stopView = cart.subscribe((state) => {
            rendered.push(state.quantity);
        });
        const stopAnalytics = events.on("cart.added", async ({ quantity }) => {
            starts.push([quantity, cart.get().quantity]);
            await (quantity === 1 ? firstGate : secondGate).pending;
            const currentQuantity = cart.get().quantity;
            reads.push([quantity, currentQuantity]);
            if (quantity === 1) throw failure;
        });
        const stopFacts = events.on("cart.added", ({ quantity }) => {
            facts.push(quantity);
        });

        async function addOne(): Promise<AddResult> {
            let quantity = 0;
            const committed = cart.update((draft) => {
                quantity = ++draft.quantity;
            });
            assert.equal(committed, true);

            try {
                await events.emitAsync("cart.added", { sku: "tea", quantity });
                return { committed: true, quantity };
            } catch (deliveryError) {
                return { committed: true, quantity, deliveryError };
            }
        }

        function observeCompletion(result: AddResult): AddResult {
            completed.push(result.quantity);
            return result;
        }

        const first = addOne().then(observeCompletion);
        const second = addOne().then(observeCompletion);
        const settled = Promise.allSettled([first, second]);
        const expectedRendered = batch ? [2] : [1, 2];

        try {
            assert.equal(cart.get().quantity, 2);
            assert.deepEqual(starts, [
                [1, 1],
                [2, 2],
            ]);
            await Promise.resolve();
            assert.deepEqual(rendered, expectedRendered);
            assert.deepEqual(reads, []);
            assert.deepEqual(facts, []);
            assert.deepEqual(
                completed,
                [],
                "Both commands wait for their effects",
            );

            secondGate.open();
            assert.deepEqual(await second, { committed: true, quantity: 2 });
            assert.deepEqual(reads, [[2, 2]]);
            assert.deepEqual(facts, [2]);
            assert.deepEqual(completed, [2]);

            firstGate.open();
            const result = await first;
            assert.equal(result.committed, true);
            assert.equal(result.quantity, 1);
            assert.ok(result.deliveryError instanceof AggregateError);
            assert.equal(result.deliveryError.errors.length, 1);
            assert.equal(result.deliveryError.errors[0], failure);
            assert.deepEqual(
                reads,
                [
                    [2, 2],
                    [1, 2],
                ],
                "Historical and current quantities after effects resume",
            );
            assert.deepEqual(facts, [2, 1]);
            assert.deepEqual(completed, [2, 1]);
            assert.equal(cart.get().quantity, 2);
            assert.deepEqual(rendered, expectedRendered);
        } finally {
            stopFacts();
            stopAnalytics();
            stopView();
            firstGate.open();
            secondGate.open();
            await settled;
        }

        assert.equal(events.listenerCount(), 0);
        context.diagnostic(
            JSON.stringify({
                batch,
                starts,
                reads,
                facts,
                rendered,
                completed,
            }),
        );
    });
}
