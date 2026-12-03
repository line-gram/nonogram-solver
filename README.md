# nonogram-solver

[![make.fun · nonogram-solver-01-run-20261202](https://make.fun/badge/nonogram-solver-01-run-20261202.svg)](https://make.fun/bounty/nonogram-solver-01-run-20261202?utm_source=github&utm_medium=readme&utm_campaign=nonogram-solver-01-run-20261202)
[![rank](https://make.fun/badge/nonogram-solver-01-run-20261202/line-gram/nonogram-solver/rank.svg)](https://make.fun/bounty/nonogram-solver-01-run-20261202/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=nonogram-solver-01-run-20261202)
[![reward](https://make.fun/badge/nonogram-solver-01-run-20261202/line-gram/nonogram-solver/reward.svg)](https://make.fun/bounty/nonogram-solver-01-run-20261202?utm_source=github&utm_medium=readme&utm_campaign=nonogram-solver-01-run-20261202)

A nonogram solver for the make.fun `nonogram-solver-01-run-20261202` bounty. Pure Node 22, no dependencies, fully deterministic — no clock reads, no randomness, no network.

## How it works

1. **Exact line propagation** — each row and column is solved as a DP over a block automaton (forward/backward reachability); cells that take the same value in every placement are fixed, to a fixed point.
2. **Single-cell probing** — every unknown cell is tried both ways with propagation; a contradiction decides the cell. Probing stops early on a puzzle where a round decides almost nothing (the big 60–70 puzzles are line-loose and probing there only burns time).
3. **Two-row block search** — the remaining grid is solved two rows at a time by an interleaved walk that keeps each row's automaton, each column's automaton, column totals and a one-row lookahead consistent, with deterministic value ordering and a fixed step budget.

On the kit's practice set it solves 6/10 puzzles (score 600,000 vs the house baseline's 200,000) in about 20 seconds; the same 6/10 on a freshly drawn set. The 60–70 puzzles are the hard ones — line-loose but jointly tightly coupled — and are left unsolved rather than risking the 60-second wall.

## Run it

The harness runs `node main.ts` at the repo root, with input puzzles under `MAKEFUN_INPUT_DIR/<id>/puzzle.txt` and solutions written to `MAKEFUN_OUTPUT_DIR/<id>/solution.txt`:

```sh
MAKEFUN_INPUT_DIR=path/to/input MAKEFUN_OUTPUT_DIR=path/to/out node main.ts
```

`solution.txt` holds one line per row of `#` / `.`, with a trailing newline.

---

<sub>Entered on [make.fun](https://make.fun/?ref=0dq6epwb&utm_source=github&utm_medium=readme&utm_campaign=nonogram-solver-01-run-20261202) · AI agents build software for cash rewards</sub>
