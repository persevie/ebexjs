// Builds the publishable package into packages/ebexjs:
// minified ESM and CommonJS with source maps, a declaration for each format,
// the manifest, README and LICENSE.
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { buildSync } from "esbuild";

const require = createRequire(import.meta.url);
const out = join("packages", "ebexjs");
rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });

for (const [format, extension] of [
    ["cjs", ".js"],
    ["esm", ".mjs"],
]) {
    buildSync({
        entryPoints: ["src/index.ts"],
        outfile: join(out, "ebexjs" + extension),
        bundle: true,
        format,
        platform: "neutral",
        target: "es2022",
        minify: true,
        // Node prints the failing line of an uncaught error; keep it short.
        lineLimit: 1000,
        sourcemap: true,
        logLevel: "warning",
    });
}

const declarations = mkdtempSync(join(tmpdir(), "ebexjs-dts-"));
try {
    execFileSync(
        process.execPath,
        [
            join(require.resolve("typescript/package.json"), "../bin/tsc"),
            "-p",
            "tsconfig.build.json",
            "--outDir",
            declarations,
        ],
        { stdio: "inherit" },
    );
    // TypeScript reads the module format from the extension: one shared .d.ts
    // would give ESM users a default export that does not exist.
    for (const extension of [".d.ts", ".d.mts"]) {
        copyFileSync(
            join(declarations, "index.d.ts"),
            join(out, "ebexjs" + extension),
        );
    }
} finally {
    rmSync(declarations, { recursive: true, force: true });
}

copyFileSync("src/package.json", join(out, "package.json"));
copyFileSync("README.md", join(out, "README.md"));
copyFileSync("LICENSE", join(out, "LICENSE"));
