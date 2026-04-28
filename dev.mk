.PHONY: install check test lint build typecheck clean test-e2e eval eval-full eval-save eval-full-save eval-compare eval-full-compare experiment-c0 experiment-c5

install:
	devbox run -- npm ci

check: install typecheck lint test

# Type-check only (faster; used by `check` for CI gates)
typecheck:
	devbox run -- npx tsx scripts/gen-version.ts
	devbox run -- npx tsc --noEmit

# Produce dist/ binary (re-runs gen-version + tsc emit)
build:
	devbox run -- npx tsx scripts/gen-version.ts
	devbox run -- npx tsc
	@echo "✓ Built dist/cli/index.js (version: $$(node dist/cli/index.js --version))"

lint:
	devbox run -- npx eslint src/

test:
	devbox run -- npx vitest run

test-e2e:
	devbox run -- npx vitest run --config vitest.e2e.config.ts

clean:
	rm -rf dist coverage

eval:  ## Quick eval (haiku, cheap fixtures)
	EVAL_MODE=quick devbox run -- npx vitest run --config vitest.eval.config.ts

eval-full:  ## Serious eval (opus, full configs)
	EVAL_MODE=full devbox run -- npx vitest run --config vitest.eval.config.ts

eval-save:  ## Quick eval + save baseline (NAME=...)
	EVAL_MODE=quick EVAL_SAVE_BASELINE=$(NAME) devbox run -- npx vitest run --config vitest.eval.config.ts

eval-full-save:  ## Full eval + save baseline (NAME=...)
	EVAL_MODE=full EVAL_SAVE_BASELINE=$(NAME) devbox run -- npx vitest run --config vitest.eval.config.ts

eval-compare:  ## Quick eval + compare against baseline (NAME=...)
	EVAL_MODE=quick EVAL_COMPARE_BASELINE=$(NAME) devbox run -- npx vitest run --config vitest.eval.config.ts

eval-full-compare:  ## Full eval + compare against baseline (NAME=...)
	EVAL_MODE=full EVAL_COMPARE_BASELINE=$(NAME) devbox run -- npx vitest run --config vitest.eval.config.ts

experiment-c0:  ## Run DayTrader C0 (single-shot baseline)
	devbox run -- npx cpc generate --config eval/experiments/daytrader/c0-config.yaml

experiment-c5:  ## Run DayTrader C5 (full pipeline)
	devbox run -- npx cpc run --config eval/experiments/daytrader/c5-config.yaml --merge-config eval/experiments/daytrader/c5-merge-config.yaml --verify
