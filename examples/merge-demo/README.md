# Merge demo — watch the agent-teams merge cheaply

Three tiny "Hello World CLI" plans (`plan-minimal.md`, `plan-robust.md`,
`plan-tested.md`) and a **haiku, agent-teams** merge-config. Run the interactive
merge to see the current agent-team behavior — the lead spawns advocates via the
**Agent tool** (implicit team; `TeamCreate` was removed in Claude Code 2.1.178),
they debate via `SendMessage`, and with `--teammate-mode tmux` each appears in its
own split pane. No generation step, no expensive model — a few cents.

## Run it (from the repo root)

```bash
tmux new -s merge-demo          # split panes need tmux (or iTerm2)
cpc merge examples/merge-demo \
  --config examples/merge-demo/merge-config.yaml \
  --interactive --dangerously-skip-permissions \
  --teammate-mode tmux
```

Not in tmux? Drop `--teammate-mode tmux` (defaults to `auto` → in-process) and
watch it in one terminal; the team still runs and messages, just without panes.

## What to look for

- The lead reads the three plans, then **spawns 3 advocate teammates via the
  Agent tool** — no "creating a team" step, no `TeamCreate`.
- Teammates **message each other** (`SendMessage`) to argue simplicity vs.
  robustness vs. testability.
- Each teammate runs on **haiku** (pinned by the team-lead prompt); effort is
  inherited from the lead.
- The lead synthesizes and writes `examples/merge-demo/merged-plan.md`.

## Assess

Open `merged-plan.md` and check: did it keep the minimalist's "obvious at a
glance" while adopting the robustness lens's exit codes and the testing lens's
pure-core-plus-e2e? Did it resolve the simplicity-vs-features tension explicitly
(constitution rule) rather than averaging? That's the merge working.

## Reset between runs

The merge writes `merged-plan.md` (+ `merge-prompt.md`, logs) into this dir.
Delete them to re-run clean:

```bash
rm -f examples/merge-demo/merged-plan*.md examples/merge-demo/merge-prompt.md \
      examples/merge-demo/*.log examples/merge-demo/*.ndjson
```
