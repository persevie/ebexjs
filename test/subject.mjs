// The package under test: the built ESM that npm users import.
// `pnpm test` builds it first.
import { fileURLToPath } from "node:url";

export { createEventBus } from "../packages/ebexjs/ebexjs.mjs";

export const subjectPath = fileURLToPath(
    new URL("../packages/ebexjs/ebexjs.mjs", import.meta.url),
);
