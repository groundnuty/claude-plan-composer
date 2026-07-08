# Plan — Hello World CLI (minimalist lens)

**Goal.** A `hello` command-line tool that prints a greeting.

## Approach
- Single file, ~20 lines. No dependencies, no framework.
- `hello [name]` → prints `Hello, <name>!` (default `World`).
- Read the name from `argv[1]`; no flag parsing library.

## Design decisions
- **No config, no plugins.** The whole value is that it's trivial to read.
- **No tests** beyond a manual `hello Ada` check — the surface is one line.
- Ship as a single script; installation is "copy the file onto PATH".

## Rationale
Every added abstraction costs a reader time. For a greeter, the correct amount
of structure is almost none. Optimize for "obvious at a glance".
