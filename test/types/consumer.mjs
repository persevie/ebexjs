import { createEventBus } from "@persevie/ebexjs";

/** @typedef {{ready: void, value: number, save: string}} Events */
/** @type {typeof createEventBus<Events, 'save'>} */
const createTypedBus = createEventBus;
const bus = createTypedBus();
bus.on("value", (n) => n.toFixed());
bus.on("ready", (data) => {
    /** @type {undefined} */
    const absent = data;
    return absent;
});
bus.emit("ready");
bus.emit("value", 1);
await bus.emitAsync("save", "ok");
bus.once("save", async (name) => name.toUpperCase());

bus.emit("value", "invalid"); // expect TS2345
bus.emit("ready", undefined); // expect TS2345
bus.emit("save", "async-only"); // expect TS2345
bus.on("value", async (value) => value); // expect TS2322

// There is no default export; the ESM declaration must say so.
import missing from "@persevie/ebexjs"; // expect TS1192
void missing;
