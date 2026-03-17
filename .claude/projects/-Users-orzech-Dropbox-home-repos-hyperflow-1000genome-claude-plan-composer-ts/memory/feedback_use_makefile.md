---
name: Always use Makefile for commands
description: Never run devbox/npx commands directly — always use make -f dev.mk targets, expand Makefile if needed
type: feedback
---

Always use `make -f dev.mk <target>` for all dev commands. Never run `devbox run -- npx ...` directly.

**Why:** The Makefile is the primary dev interface for humans using this project. If the agent bypasses it, the Makefile targets go untested and may break. Commands the agent runs directly don't validate that the Makefile works correctly.

**How to apply:**
- For any command that `dev.mk` already has a target for, use `make -f dev.mk <target>`.
- If a needed command has no Makefile target, ADD one to `dev.mk` first, then use it.
- This applies to: building, linting, testing, eval runs, and any other dev workflow commands.
