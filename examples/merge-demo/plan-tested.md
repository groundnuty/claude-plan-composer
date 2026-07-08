# Plan — Hello World CLI (testing lens)

**Goal.** A `hello` CLI whose behavior is pinned by tests.

## Approach
- Factor the greeting into a pure function `greet(name, lang)` returning a
  string; the CLI is a thin wrapper that parses argv and prints.
- Test the pure function directly: default name, explicit name, each language,
  empty name, unknown language.
- One end-to-end test that runs the built binary and asserts stdout + exit code.

## Design decisions
- **Pure core, thin shell** so logic is testable without spawning a process.
- **Golden-output test** for `--help` so usage text can't silently drift.
- CI runs the suite on every change; a red test blocks release.

## Rationale
"Hello World" is where a project's testing habits are set. If the greeter has a
tested pure core and one e2e smoke test, every later feature inherits the
pattern. Testability is a design property, not an afterthought.
