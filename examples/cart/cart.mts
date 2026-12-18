// A cart command that writes state with StatemanJS and then publishes the fact
// with EBEXJS. Run: node cart.mts
import { createEventBus } from "@persevie/ebexjs";
import { createState } from "@persevie/statemanjs";

type Events = {
    "cart.added": { readonly sku: string; readonly quantity: number };
};

async function run(batch: boolean): Promise<void> {
    const cart = createState({ quantity: 0 }, { batch });
    const events = createEventBus<Events>();
    const rendered: number[] = [];
    const recorded: number[] = [];

    // The view needs the current value; analytics needs every addition.
    const stopView = cart.subscribe((state) => {
        rendered.push(state.quantity);
    });
    const stopAnalytics = events.on("cart.added", ({ quantity }) => {
        recorded.push(quantity);
    });

    function addOne() {
        let quantity = 0;
        cart.update((draft) => {
            quantity = ++draft.quantity;
            // Throwing rolls the write back, so nothing is published.
            if (quantity > 3) throw new RangeError("limit");
        });
        // Publish only after the write is committed. A listener error does
        // not undo the write; the caller decides which effect to retry.
        try {
            events.emit("cart.added", { sku: "tea", quantity });
            return { committed: true, quantity } as const;
        } catch (deliveryError) {
            return { committed: true, quantity, deliveryError } as const;
        }
    }

    addOne();
    addOne();
    addOne();
    try {
        addOne();
    } catch (error) {
        if (!(error instanceof RangeError)) throw error;
    }
    // A batched store notifies its subscribers in a microtask.
    await Promise.resolve();
    stopAnalytics();
    stopView();

    console.log(
        JSON.stringify({
            batch,
            quantity: cart.get().quantity,
            recorded,
            rendered,
        }),
    );
}

await run(true);
await run(false);
