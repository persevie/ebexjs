import assert from "node:assert/strict";
import { arch, cpus, release, version } from "node:os";
import process from "node:process";

/** Paired windows run with default Node flags and no compile cache settings. */
export function assertDefaultNode() {
    assert.deepEqual(process.execArgv, [], "Use default Node flags");
    for (const name of [
        "NODE_OPTIONS",
        "NODE_COMPILE_CACHE",
        "NODE_DISABLE_COMPILE_CACHE",
    ]) {
        assert.equal(process.env[name] ?? "", "", `Unset ${name}`);
    }
}

/** The runtime identity that must equal budgets.json `environment`. */
export function runtimeEnvironment() {
    return {
        node: process.versions.node,
        v8: process.versions.v8,
        arch: arch(),
        cpu: cpus()[0]?.model,
        kernel: release(),
        os: version(),
        logicalCpus: cpus().length,
        zlib: process.versions.zlib,
    };
}
