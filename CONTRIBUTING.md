# Contributing

Thank you for considering a contribution to EBEXJS.

## Issues first

Check the [issues](https://github.com/persevie/ebexjs/issues) before you
start, and [open one](https://github.com/persevie/ebexjs/issues/new/choose) if
your bug or feature is not there. Agree on the change in the issue before
writing code. Questions and ideas go to
[Discussions](https://github.com/persevie/ebexjs/discussions).

## Setup

You need Node.js 22.12 or newer (CI uses 22.22.0 and 24.19.0) and the pnpm
version pinned in `package.json`.

```bash
pnpm install
pnpm test
```

| Command | What it does |
| --- | --- |
| `pnpm build` | Builds `packages/ebexjs`: minified ESM and CommonJS, source maps, declarations |
| `pnpm test` | Builds, then runs unit, delivery, type, package and StatemanJS integration tests |
| `pnpm typecheck` | Type-checks the source and the TypeScript tests |
| `pnpm lint`, `pnpm format:check` | ESLint and Prettier |
| `pnpm test:benchmark` | Tests of the benchmark tools |
| `pnpm bench` | Compares the build with a minimal reference and checks the performance budgets. Ordinary background use is fine; stop builds and other heavy jobs first |
| `pnpm bench:calibrate` | Recalibrates the budgets on this machine; only after a change to the benchmark or the runtime, in its own commit. If it reports too much noise, run it again |
| `pnpm release:check` | Rehearses a release of the committed `HEAD` in a clean clone: all checks, `npm pack`, both examples installed from the archive; evidence in `packages/release` |

## Making a change

The tests in `test/` define the behaviour, and the [README](README.md)
describes it. A change to behaviour starts with a test that shows it and
updates the README. Its samples run in `pnpm test`.

1. Fork the repository and create a branch named after the issue, for example
   `123-short-name`.
2. Make the change with tests. Keep it small and focused.
3. Run `pnpm test`, `pnpm typecheck`, `pnpm lint` and `pnpm format:check`.
   For changes to the dispatch code, run `pnpm bench` as well and include its
   verdict in the pull request.
4. Open a pull request that links the issue, for example `fix #123`.

## Commit messages

Use [Conventional Commits](https://conventionalcommits.org):

```text
<type>(optional scope): <description>
```

Types: `feat`, `fix`, `perf`, `refactor`, `test`, `docs`, `style`, `ci`,
`chore`, `revert`. Write the description in English, in the imperative mood,
in lowercase and without a final period.
