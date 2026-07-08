# Plan — Hello World CLI (robustness lens)

**Goal.** A `hello` CLI that greets a user and behaves well at the edges.

## Approach
- `hello [--lang <code>] [name]`. Default name `World`, default lang `en`.
- Validate `--lang` against a known set; on unknown code, print a clear error
  to stderr and exit non-zero.
- Handle empty/whitespace names: fall back to `World`, warn on stderr.

## Design decisions
- **Explicit exit codes**: 0 success, 2 bad usage, 1 unexpected error.
- **UTF-8 output** so non-ASCII names render correctly.
- `--help` text with usage, flags, and examples.

## Rationale
A CLI is a contract with scripts and pipelines. Predictable errors, exit codes,
and encoding matter more than feature count. Fail loud, fail clear.
