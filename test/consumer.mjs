// A throwaway application folder that installs the built package (and, when
// asked, StatemanJS), compiles TypeScript sources under strict settings and
// runs the output, as an application would.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
    mkdirSync,
    mkdtempSync,
    realpathSync,
    rmSync,
    symlinkSync,
    writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const require = createRequire(import.meta.url);

/** `files` maps `.mts` names to their source text. */
export function createConsumer(files, { statemanjs = false } = {}) {
    const work = realpathSync(mkdtempSync(join(tmpdir(), "ebexjs-consumer-")));
    const scope = join(work, "node_modules", "@persevie");
    mkdirSync(scope, { recursive: true });
    symlinkSync(join(root, "packages/ebexjs"), join(scope, "ebexjs"), "dir");
    if (statemanjs) {
        symlinkSync(
            realpathSync(join(root, "node_modules/@persevie/statemanjs")),
            join(scope, "statemanjs"),
            "dir",
        );
    }
    for (const [name, source] of Object.entries(files)) {
        writeFileSync(join(work, name), source);
    }

    function node(args) {
        const result = spawnSync(process.execPath, args, {
            cwd: work,
            encoding: "utf8",
            timeout: 60_000,
            killSignal: "SIGKILL",
        });
        assert.equal(result.status, 0, result.stdout + result.stderr);
        return result.stdout;
    }

    node([
        require.resolve("typescript/bin/tsc"),
        "--strict",
        "--exactOptionalPropertyTypes",
        "--noEmitOnError",
        "--module",
        "NodeNext",
        "--target",
        "ES2022",
        "--lib",
        "ES2022",
        "--types",
        "node",
        "--typeRoots",
        dirname(dirname(require.resolve("@types/node/package.json"))),
        ...Object.keys(files),
    ]);

    return {
        /** Runs a compiled file, or node:test files with `--test`. */
        run: (...args) => node(["--unhandled-rejections=strict", ...args]),
        remove: () => rmSync(work, { recursive: true, force: true }),
    };
}
