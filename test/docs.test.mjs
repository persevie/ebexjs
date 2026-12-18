// Every TypeScript sample in the README compiles under strict settings against
// the built package and runs without error.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, test } from "node:test";
import { createConsumer } from "./consumer.mjs";

const samples = {};
const text = readFileSync(new URL("../README.md", import.meta.url), "utf8");
for (const [index, [, code]] of [
    ...text.matchAll(/^```ts\n([\s\S]*?)^```$/gm),
].entries()) {
    // `export {}` makes each sample a module, so top-level await works.
    samples[`readme-${index + 1}.mts`] = `${code}\nexport {};\n`;
}
assert.ok(Object.keys(samples).length > 0, "README.md has no samples");
let consumer;

before(() => {
    consumer = createConsumer(samples, { statemanjs: true });
});

after(() => consumer?.remove());

for (const name of Object.keys(samples)) {
    test(`documentation sample ${name} runs`, () => {
        consumer.run(name.replace(".mts", ".mjs"));
    });
}
