<p align="center">
<img height="60" alt="EBEXJS logo" src="./assets/ebexjs.png">
</p>

# EBEXJS

A small typed event bus with predictable delivery. For every publication you
know who receives it, in what order, and when delivery has finished.

```ts
import { createEventBus } from "@persevie/ebexjs";

type Events = {
    "cart.added": { readonly sku: string; readonly quantity: number };
    "cart.cleared": void;
};

const bus = createEventBus<Events>();

const stop = bus.on("cart.added", ({ sku, quantity }) => {
    console.log(`${sku} × ${quantity}`);
});

bus.emit("cart.added", { sku: "tea", quantity: 1 }); // logs "tea × 1"
bus.emit("cart.cleared");
stop();
```

- **Typed.** Event names and payloads come from one map; a wrong name or
  payload does not compile.
- **Predictable.** Higher priority runs first, equal priority runs in
  registration order. `emit` returns after every listener has run;
  `emitAsync` settles after every listener has settled.
- **Errors are not lost.** One failing listener does not stop the others, and
  the publisher receives every error in one `AggregateError`.
- **Small.** 1.5 KB gzip, no dependencies, ESM and CommonJS.

## Why

With a typical emitter, one broken listener silently cancels the ones after it:

```ts
import { EventEmitter } from "node:events";

const emitter = new EventEmitter();
emitter.on("order.paid", () => {
    throw new Error("analytics is down");
});
emitter.on("order.paid", () => console.log("receipt sent")); // never runs

try {
    emitter.emit("order.paid");
} catch (error) {
    console.log(error); // the analytics error; nothing about the receipt
}
```

It does not wait for asynchronous listeners either: `emit` returns while they
are still running, and their errors become unhandled rejections.

EBEXJS calls every listener, reports every error to the publisher, and with
`emitAsync` tells it when the work is done.

**Use it** when one fact has several independent consumers and the publisher
should not know them: analytics, notifications, logs, plugins.

**You do not need it** when:

- one known function must run: call it;
- consumers need only the current value: use a state store;
- events must survive a restart or reach another process: use a message queue.

## Install

```bash
npm install @persevie/ebexjs
```

Node.js 22.12 or newer, or a browser with `AbortSignal.any` (Chrome 116,
Firefox 124, Safari 17.4). TypeScript users need `lib.dom` or `@types/node`
for `AbortSignal`.

## Events

The type argument maps each event name to its payload. Use `void` for an event
without data. Without the type argument the bus accepts no event names. Each
call to `createEventBus` creates an independent bus.

```ts
import { createEventBus, type EventBus } from "@persevie/ebexjs";

type Events = {
    "user.signedIn": { readonly id: string };
    "user.signedOut": void;
};

// Pass the bus around by its type.
function trackSessions(bus: EventBus<Events>): () => void {
    const stopIn = bus.on("user.signedIn", ({ id }) => console.log("in", id));
    const stopOut = bus.on("user.signedOut", () => console.log("out"));
    return () => {
        stopIn();
        stopOut();
    };
}

const bus = createEventBus<Events>();
const untrack = trackSessions(bus);
bus.emit("user.signedIn", { id: "u1" });
bus.emit("user.signedOut");
untrack();
```

The payload is passed by reference, without a copy. Treat it as read-only.

To act on every publication, wrap `emit`. Take the arguments as one list, so
each name keeps its payload type:

```ts
import { createEventBus } from "@persevie/ebexjs";

type Events = { saved: { readonly id: number }; closed: void };

const bus = createEventBus<Events>();

function publish(...args: Parameters<typeof bus.emit>): void {
    console.info("publish", args[0]);
    bus.emit(...args);
}

bus.on("saved", ({ id }) => console.log(id));
publish("saved", { id: 3 });
publish("closed");
```

## Subscriptions

`on` subscribes until you remove it; `once` removes itself before its first
call. Both return a function that unsubscribes; calling it again does nothing.

```ts
import { createEventBus } from "@persevie/ebexjs";

const bus = createEventBus<{ tick: number }>();
const order: string[] = [];

bus.on("tick", () => order.push("default"));
bus.on("tick", () => order.push("first"), { priority: 10 });
bus.once("tick", () => order.push("once"));

bus.emit("tick", 1);
bus.emit("tick", 2);
console.log(order); // ["first", "default", "once", "first", "default"]
```

Options:

| Option | Default | Meaning |
| --- | --- | --- |
| `priority` | `0` | A safe integer. Higher runs earlier; equal priority keeps registration order. |
| `signal` | none | An `AbortSignal`. When it aborts, the subscription is removed. |

```ts
import { createEventBus } from "@persevie/ebexjs";

const bus = createEventBus<{ resize: { width: number } }>();
const controller = new AbortController();

bus.on("resize", ({ width }) => console.log(width), {
    signal: controller.signal,
});
bus.emit("resize", { width: 800 }); // logs 800
controller.abort();
bus.emit("resize", { width: 600 }); // no listeners
console.log(bus.listenerCount("resize")); // 0
```

A listener added during a delivery is called from the next publication. A
listener removed during a delivery is not called if it has not started yet;
one that is already running finishes.

## Synchronous and asynchronous events

`emit` calls the listeners synchronously and returns when the last one has
returned. A synchronous listener must not return a Promise: TypeScript rejects
it, and at run time the bus reports it as an error.

Name the events that have asynchronous listeners in the second type argument
and publish them with `emitAsync`. It calls the listeners one after another,
each after the previous one has settled, and its Promise settles after the
last one.

```ts
import { createEventBus } from "@persevie/ebexjs";

type Events = {
    "invoice.sent": { readonly id: number };
    "page.viewed": { readonly path: string };
};

const bus = createEventBus<Events, "invoice.sent">();
const archived: number[] = [];

bus.on("invoice.sent", async ({ id }) => {
    await new Promise((resolve) => setTimeout(resolve, 10));
    archived.push(id);
});
bus.on("page.viewed", ({ path }) => console.log(path));

await bus.emitAsync("invoice.sent", { id: 42 });
console.log(archived); // [42]: the listener has finished
bus.emit("page.viewed", { path: "/" });
```

Each publication is independent: two `emitAsync` calls for one event do not
wait for each other. If you need publications to run one at a time, queue
them in your code.

## Errors

Every listener runs even if an earlier one throws. After the last listener,
`emit` throws and `emitAsync` rejects with an `AggregateError` whose `errors`
hold the original errors in call order and whose message names the event.
Persistent subscriptions stay in place.

```ts
import { createEventBus } from "@persevie/ebexjs";

const bus = createEventBus<{ saved: { readonly id: number } }>();
const saved: number[] = [];

bus.on("saved", () => {
    throw new Error("analytics is down");
});
bus.on("saved", ({ id }) => saved.push(id));

try {
    bus.emit("saved", { id: 7 });
} catch (error) {
    if (!(error instanceof AggregateError)) throw error;
    console.log(error.message); // Event listeners failed: "saved"
    console.log(error.errors.length); // 1
}
console.log(saved); // [7]: the second listener still ran
```

Invalid input is reported before anything changes: an event name that is
empty or has outer whitespace, a listener that is not a function, or a wrong
option. `emitAsync` reports it by rejecting, the other methods throw.

A listener may publish another event. Synchronous delivery on one bus can nest
64 levels deep. The next `emit` throws a `RangeError` to the listener that
called it; if that listener does not catch it, outer publishers receive it
inside their `AggregateError`, like any listener error.

## With StatemanJS

A store answers "what is the value now", a bus answers "what happened".
[StatemanJS](https://github.com/persevie/statemanjs) is a state store; the two
work well side by side, and neither depends on the other.

Someone adds the same item to a cart three times. The screen needs the total,
3. Analytics needs three additions, which the total cannot show.

```ts
import { createEventBus } from "@persevie/ebexjs";
import { createState } from "@persevie/statemanjs";

type Events = { "cart.added": { readonly quantity: number } };

const cart = createState({ quantity: 0 }, { batch: true });
const events = createEventBus<Events>();

cart.subscribe(({ quantity }) => console.log("render", quantity));
events.on("cart.added", ({ quantity }) => console.log("track", quantity));

function addOne() {
    let quantity = 0;
    cart.update((draft) => {
        quantity = ++draft.quantity;
        if (quantity > 3) throw new RangeError("limit");
    });
    events.emit("cart.added", { quantity });
}

addOne();
addOne();
addOne();
// track 1, track 2, track 3, then one "render 3"
```

Change the state first, then publish. If the update throws, the store rolls
back and `emit` is never reached, so nobody hears about an addition that did
not happen. If a listener fails, the item stays in the cart and the caller
gets the error: retry that effect, not the whole command.

A subscriber that arrives later gets no past events from the bus. It reads the
current value from the store.

The [cart example](examples/cart/cart.mts) adds rollback and error handling.

## API

`createEventBus<Events, AsyncEvents = never>()` returns a bus:

| Method | Result |
| --- | --- |
| `on(name, listener, options?)` | Subscribes; returns a function that unsubscribes |
| `once(name, listener, options?)` | The same, for one call |
| `emit(name, data)` | Calls the listeners now; not for events in `AsyncEvents` |
| `emitAsync(name, data)` | A Promise that settles after the last listener; for any event |
| `clear(name?)` | Removes the subscriptions of one event or all of them |
| `listenerCount(name?)` | Counts the subscriptions of one event or of the whole bus |

Exported types: `EventBus<Events, AsyncEvents>`, `Listener<T>` and
`SubscriptionOptions`.

## More

- [Changelog](CHANGELOG.md)
- [Examples](examples)
- [Contributing](CONTRIBUTING.md)

## License

[MIT](LICENSE)
