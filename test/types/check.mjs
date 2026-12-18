import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
    cpSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    rmSync,
    writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
// Type-checks consumer fixtures against the built package declaration.
const [compilerPath, ...extra] = process.argv.slice(2);
assert.ok(
    extra.length === 0 && !compilerPath?.startsWith("--"),
    "Usage: node test/types/check.mjs [compiler]",
);
const compiler = compilerPath ? resolve(compilerPath) : process.execPath;
const compilerArgs = compilerPath
    ? []
    : [require.resolve("typescript/bin/tsc")];
const nodeTypesRoot = dirname(
    dirname(require.resolve("@types/node/package.json")),
);
const profiles = [
    {
        name: "Node16 with Node types",
        module: "Node16",
        moduleResolution: "Node16",
        lib: ["ES2022"],
        types: ["node"],
    },
    {
        name: "NodeNext with Node types",
        module: "NodeNext",
        moduleResolution: "NodeNext",
        lib: ["ES2022"],
        types: ["node"],
    },
    {
        name: "Bundler with DOM",
        module: "ESNext",
        moduleResolution: "Bundler",
        lib: ["ES2022", "DOM"],
        types: [],
    },
];
const consumers = ["positive.ts", "negative.ts", "consumer.mjs", "signal.ts"];
const fixtures = new Map(
    consumers.map((file) => [
        file,
        readFileSync(new URL(file, import.meta.url), "utf8"),
    ]),
);
const expectedDiagnostics = consumers
    .flatMap((file) =>
        fixtures
            .get(file)
            .split("\n")
            .flatMap((line, index) => {
                const marker = line.match(/\/\/ expect (TS\d+)$/);
                return marker ? [`${file}:${index + 1} ${marker[1]}`] : [];
            }),
    )
    .sort();
assert.ok(expectedDiagnostics.length > 0, "No negative type cases found");

const workspace = mkdtempSync(join(tmpdir(), "ebexjs-contract-"));
try {
    const version = runCompiler(["--version"]);
    assert.equal(version.status, 0, version.stderr || version.stdout);
    process.stdout.write(version.stdout);
    const packaged = join(workspace, "node_modules", "@persevie", "ebexjs");
    mkdirSync(packaged, { recursive: true });
    for (const file of ["package.json", "ebexjs.d.ts", "ebexjs.d.mts"]) {
        cpSync(
            new URL(`../../packages/ebexjs/${file}`, import.meta.url),
            join(packaged, file),
        );
    }
    for (const [file, contents] of fixtures) {
        writeFileSync(join(workspace, file), contents);
    }

    for (const { name, ...profile } of profiles) {
        writeFileSync(
            join(workspace, "tsconfig.json"),
            JSON.stringify({
                compilerOptions: {
                    ...profile,
                    strict: true,
                    exactOptionalPropertyTypes: true,
                    allowJs: true,
                    checkJs: true,
                    noEmit: true,
                    target: "ES2022",
                    typeRoots: [nodeTypesRoot],
                },
                files: consumers,
            }),
        );
        const result = runCompiler([
            "--project",
            "tsconfig.json",
            "--pretty",
            "false",
        ]);
        assert.ok(
            result.status > 0,
            `${name}: compiler succeeded despite invalid examples`,
        );
        const output = `${result.stdout}${result.stderr}`.trim();
        const diagnostics = output
            .split(/\r?\n/)
            .flatMap((line) => {
                const located = line.match(
                    /^(.+)\((\d+),\d+\): error (TS\d+):/,
                );
                if (located)
                    return [`${located[1]}:${located[2]} ${located[3]}`];
                return line.startsWith("error TS") ? [line] : [];
            })
            .sort();
        assert.deepEqual(
            diagnostics,
            expectedDiagnostics,
            `${name}:\n${output}`,
        );
        console.log(
            `${name}: valid TS/JS checked, ${diagnostics.length} expected diagnostics`,
        );
    }
} finally {
    rmSync(workspace, { recursive: true, force: true });
}

function runCompiler(args) {
    const result = spawnSync(compiler, [...compilerArgs, ...args], {
        cwd: workspace,
        encoding: "utf8",
        timeout: 20_000,
    });
    if (result.error) throw result.error;
    return result;
}
