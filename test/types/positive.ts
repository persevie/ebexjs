import {
    createEventBus,
    type EventBus,
    type Listener,
    type SubscriptionOptions,
} from "@persevie/ebexjs";

const symbolKey = Symbol();
type Events = {
    ready: void;
    value: number;
    label: string;
    active: boolean;
    blank: null;
    absent: undefined;
    optional?: number;
    maybe: string | void;
    broad: any;
    opaque: unknown;
    impossible: never;
    save: { readonly id: number };
    42: string;
    [symbolKey]: boolean;
};

const bus = createEventBus<Events, "save">();
const stop = bus.on("value", (n) => n.toFixed(), { priority: 2 });
const stopped: void = stop();
bus.on("ready", (data) => {
    const omitted: undefined = data;
    return omitted;
});
bus.on("optional", (value) => value?.toFixed());
bus.once("save", async ({ id }) => id);
bus.once("label", () => {}, { signal: undefined, priority: undefined });

const hiddenPromise: () => void = async () => {};
bus.on("active", hiddenPromise);

bus.emit("ready");
bus.emit("value", 4);
bus.emit("active", false);
bus.emit("blank", null);
bus.emit("absent", undefined);
bus.emit("optional", undefined);
bus.emit("optional", 8);
bus.emit("maybe", undefined);
bus.emit("maybe", "explicit");
bus.emit("broad", {});
bus.emit("opaque", undefined);

const result: Promise<void> = bus.emitAsync("save", { id: 1 });
const empty: Promise<void> = bus.emitAsync("ready");
bus.clear("optional");
bus.clear(undefined);
const active: number = bus.listenerCount("label");
const total: number = bus.listenerCount();

declare const coupled: ["label", string] | ["value", number];
bus.emit(...coupled);
bus.emitAsync(...coupled);

declare const subscriptionKey: "label" | "value";
bus.on(subscriptionKey, (input: string | number) => input.toString());
declare const samePayload: "primary" | "secondary";
const textBus = createEventBus<{ primary: string; secondary: string }>();
textBus.on(samePayload, (value) => value.toUpperCase());

type AsyncOnly = { foo: number; bar: boolean };
const asyncOnly = createEventBus<AsyncOnly, keyof AsyncOnly>();
asyncOnly.on("foo", async (value) => value);
asyncOnly.emitAsync("foo", 1);

const unlisted = createEventBus<Record<string, string>>();
unlisted.emit("from-index-signature", "payload");

function publishReady(target: EventBus<Events, "save">): void {
    target.emit("ready");
}
publishReady(bus);
const options: SubscriptionOptions = { priority: 1 };
const listener: Listener<Events["value"]> = (value) => {
    value.toFixed();
};
bus.on("value", listener, options);
