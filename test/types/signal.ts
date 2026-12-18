import { createEventBus } from "@persevie/ebexjs";

const { signal } = new AbortController();
const bus = createEventBus<{ ready: void }>();
bus.on("ready", () => {}, { signal });
bus.once("ready", () => {}, { signal, priority: 0 });
