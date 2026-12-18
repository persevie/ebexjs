// pnpm release:check: rehearses the release of the committed HEAD. It clones
// HEAD into a temporary folder, runs every check there, packs the archive and
// installs it into copies of both examples. The evidence goes to
// packages/release: the archive, release.json and the installed examples.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
    copyFileSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    realpathSync,
    rmSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const output = join(root, "packages/release");

function run(command, args, cwd, capture = false) {
    console.log(`\n$ ${command} ${args.join(" ")}`);
    return execFileSync(command, args, {
        cwd,
        encoding: "utf8",
        stdio: capture ? ["ignore", "pipe", "inherit"] : "inherit",
        env: { ...process.env, CI: "true" },
    });
}

const git = (...args) =>
    execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();

function digest(bytes) {
    return {
        sha256: createHash("sha256").update(bytes).digest("hex"),
        integrity: `sha512-${createHash("sha512").update(bytes).digest("base64")}`,
    };
}

// Unpacks an npm archive into node_modules, as npm installs a package
// without dependencies.
function install(archive, directory, name) {
    const target = join(directory, "node_modules", name);
    mkdirSync(target, { recursive: true });
    execFileSync("tar", [
        "-xzf",
        archive,
        "-C",
        target,
        "--strip-components=1",
    ]);
    return target;
}

assert.equal(
    git("status", "--porcelain", "--untracked-files=no"),
    "",
    "Commit or stash tracked changes: the rehearsal uses HEAD only",
);
const commit = git("rev-parse", "HEAD");
const work = realpathSync(mkdtempSync(join(tmpdir(), "ebexjs-release-")));
try {
    const checkout = join(work, "ebexjs");
    run("git", ["clone", "--quiet", "--no-hardlinks", root, checkout], work);
    run("git", ["checkout", "--quiet", "--detach", commit], checkout);
    run("pnpm", ["install", "--frozen-lockfile", "--prefer-offline"], checkout);
    for (const script of [
        "typecheck",
        "lint",
        "format:check",
        "test",
        "test:benchmark",
    ]) {
        run("pnpm", ["-s", "run", script], checkout);
    }

    rmSync(output, { recursive: true, force: true });
    mkdirSync(output, { recursive: true });
    const [pack] = JSON.parse(
        run(
            "npm",
            ["pack", "--json", "--pack-destination", output],
            join(checkout, "packages/ebexjs"),
            true,
        ),
    );
    const archive = join(output, pack.filename);
    const bytes = readFileSync(archive);
    const hashes = digest(bytes);
    assert.equal(hashes.integrity, pack.integrity, "npm and local integrity");
    const [statemanjs] = JSON.parse(
        run(
            "npm",
            ["pack", "--json", "--pack-destination", work],
            realpathSync(join(checkout, "node_modules/@persevie/statemanjs")),
            true,
        ),
    );

    // Cart: the published StatemanJS and the archive, run as the README says.
    const cart = join(output, "cart");
    mkdirSync(cart);
    for (const file of ["cart.mts", "package.json"]) {
        copyFileSync(join(checkout, "examples/cart", file), join(cart, file));
    }
    install(archive, cart, "@persevie/ebexjs");
    install(join(work, statemanjs.filename), cart, "@persevie/statemanjs");
    const cartOutput = run("node", ["cart.mts"], cart, true)
        .trimEnd()
        .split("\n")
        .map((line) => JSON.parse(line));
    assert.deepEqual(cartOutput, [
        { batch: true, quantity: 3, recorded: [1, 2, 3], rendered: [3] },
        { batch: false, quantity: 3, recorded: [1, 2, 3], rendered: [1, 2, 3] },
    ]);

    // Todo: the page imports the installed archive through its import map.
    const todo = join(output, "todo");
    mkdirSync(todo);
    const page = readFileSync(
        join(checkout, "examples/todo/index.html"),
        "utf8",
    );
    const built = '"../../packages/ebexjs/ebexjs.mjs"';
    assert.equal(page.split(built).length, 2, "One import map entry");
    writeFileSync(
        join(todo, "index.html"),
        page.replace(built, '"./node_modules/@persevie/ebexjs/ebexjs.mjs"'),
    );
    const installed = install(archive, todo, "@persevie/ebexjs");
    const { createEventBus } = await import(join(installed, "ebexjs.mjs"));
    assert.equal(typeof createEventBus, "function");

    const evidence = {
        commit,
        node: process.version,
        pnpm: run("pnpm", ["--version"], checkout, true).trim(),
        archive: {
            file: pack.filename,
            bytes: bytes.length,
            sha256: hashes.sha256,
            integrity: hashes.integrity,
            shasum: pack.shasum,
            files: pack.files.map(({ path, size }) => ({ path, size })),
        },
        examples: {
            cart: cartOutput,
            todo: "packages/release/todo/index.html: check in a browser",
        },
        checkedAt: new Date().toISOString(),
    };
    writeFileSync(
        join(output, "release.json"),
        `${JSON.stringify(evidence, null, 2)}\n`,
    );
    console.log(`\nRelease check passed\n${JSON.stringify(evidence, null, 2)}`);
} finally {
    rmSync(work, { recursive: true, force: true });
}
