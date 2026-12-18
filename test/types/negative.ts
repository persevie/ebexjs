import { createEventBus, type EventBus } from "@persevie/ebexjs";

const symbolKey = Symbol();
type Events = {
    ready: void;
    value: number;
    label: string;
    absent: undefined;
    optional?: number;
    maybe: string | void;
    broad: any;
    opaque: unknown;
    impossible: never;
    save: { id: number };
    deferred: number;
    42: string;
    [symbolKey]: boolean;
};
const bus = createEventBus<Events, "save" | "deferred">();

bus.emit("unknown"); // expect TS2345
bus.emit("value", "1"); // expect TS2345
bus.emit("label"); // expect TS2345
bus.emit("ready", undefined); // expect TS2345
bus.emit("save", { id: 1 }); // expect TS2345
bus.on("label", async () => {}); // expect TS2345
declare const differentPayloadKey: "value" | "label";
bus.emit(differentPayloadKey, 1); // expect TS2345
bus.once("value", (data: string) => data); // expect TS2345

bus.emit("absent"); // expect TS2345
bus.emit("optional"); // expect TS2345
bus.emit("maybe"); // expect TS2345
bus.emit("broad"); // expect TS2345
bus.emit("opaque"); // expect TS2345
bus.emit("impossible", undefined); // expect TS2345
bus.emit(42, "number key"); // expect TS2345
bus.on(42, () => {}); // expect TS2345
bus.clear(symbolKey); // expect TS2345
bus.emit(symbolKey, false); // expect TS2345
bus.emitAsync("save", { id: "wrong" }); // expect TS2345
bus.on(differentPayloadKey, (input: number) => input.toFixed()); // expect TS2345

const returnsPromise = (value: number): Promise<number> =>
    Promise.resolve(value);
bus.on("value", returnsPromise); // expect TS2345
bus.on<"value", Promise<number>>("value", returnsPromise); // expect TS2345
declare const thenable: PromiseLike<string>;
bus.once("label", () => thenable); // expect TS2322
declare const returnsMixed: () => number | Promise<number>;
bus.on("value", returnsMixed); // expect TS2345
declare const mixedKey: "value" | "deferred";
bus.on(mixedKey, async (value) => value); // expect TS2322

declare const asyncPair: ["deferred", number] | ["value", number];
bus.emit(...asyncPair); // expect TS2345
bus.on("ready", () => {}, { signal: { aborted: false } }); // expect TS2740
createEventBus<Events, 42>(); // expect TS2344

// A bus with asynchronous events must not pass for one without them, or back.
const syncView: EventBus<Events> = bus; // expect TS2322
const asyncView: EventBus<Events, "save"> = createEventBus<Events>(); // expect TS2322
void [syncView, asyncView];
