// Nonogram solver: exact line solving by DP over a block automaton, constraint
// propagation to a fixed point, single-cell probing, then a depth-first search
// that places rows two at a time, interleaving their cells column by column so
// the tight coupling between adjacent rows (a column's block finishing or
// continuing) is decided immediately instead of a full row later. A 1-row
// lookahead at each block's completion rejects placements that leave the next
// row unplaceable. Written for make.fun's nonogram-solver-01-run-20261202
// bounty. Runs as: node /bot/main.ts  (Node 22, no dependencies, no network,
// no clock)
//
// Input:  /input/<id>/puzzle.txt  ("<width> <height>", then one clue line per
//         row, then one per column; an empty clue is written "0").
// Output: /output/<id>/solution.txt, one line per row of '#' / '.' cells.
// A puzzle left unsolved when a search budget runs out is still answered
// with a format-valid grid (unknown cells written '.'), so every instance
// is always answered in the stated format.
//
// Determinism: every budget counts work, never wall time; no randomness
// (the search order is fixed) and no clock is read, so two executions write
// the same bytes.

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// Cell states.
const UNKNOWN = 0;
const FILLED = 1;
const EMPTY = 2;

// Deterministic work budgets (counts of work units). The whole set shares
// one wall budget of 60s in grading; these caps keep the work bounded and
// identical on every run.
const MAX_PROBE_TRIALS = 20000;
const MAX_PROBE_ROUNDS = 20;
const MIN_PROBE_DECISIONS_PER_ROUND = 50;
const MAX_ROW_STEPS_PER_PUZZLE = 10000000;

let probeTrials = 0;

// ---------------------------------------------------------------------------
// Puzzle parsing
// ---------------------------------------------------------------------------

function readPuzzle(text) {
  const lines = text.trim().split('\n');
  const [width, height] = lines[0].split(' ').map(Number);
  const clue = (l) => (l.trim() === '0' ? [] : l.trim().split(' ').map(Number));
  return {
    width,
    height,
    rows: lines.slice(1, 1 + height).map(clue),
    cols: lines.slice(1 + height, 1 + height + width).map(clue),
  };
}

// ---------------------------------------------------------------------------
// Line automaton
//
// A line of length n with blocks b[0..m-1]. A state is (j, r): j blocks are
// finished and the current block (index j) has run length r so far (r == 0
// means "between blocks"). A block completes the moment its run reaches its
// length, and the state r == b[j] records that: the next cell MUST be empty,
// or the two blocks would merge into one.
// ---------------------------------------------------------------------------

// Builds the automaton's tables for one clue. Built once per line per puzzle:
// the clues never change during search.
function buildTable(clue) {
  const m = clue.length;
  const stateJ = [];
  const stateR = [];
  const stateIdx = [];
  for (let j = 0; j <= m; j++) {
    const row = new Int16Array(j < m ? clue[j] + 1 : 1).fill(-1);
    row[0] = stateJ.length;
    stateJ.push(j);
    stateR.push(0);
    if (j < m) {
      for (let r = 1; r <= clue[j]; r++) {
        row[r] = stateJ.length;
        stateJ.push(j);
        stateR.push(r);
      }
    }
    stateIdx.push(row);
  }
  const endStates = [stateIdx[m][0]];
  if (m > 0) endStates.push(stateIdx[m - 1][clue[m - 1]]);
  return { clue, m, stateJ, stateR, stateIdx, S: stateJ.length, endStates };
}

// One transition of the automaton at a cell: from state s, returns the state
// after placing `filled` (1) or empty (0), or -1 when not allowed. `known`
// is the cell's known value (UNKNOWN/FILLED/EMPTY).
function trans(table, s, filled, known) {
  const { clue, m, stateJ, stateR, stateIdx } = table;
  const j = stateJ[s];
  const r = stateR[s];
  if (filled) {
    if (known === EMPTY) return -1;
    if (j >= m) return -1;
    if (r === clue[j]) return -1; // just completed: next cell must be empty
    return stateIdx[j][r + 1];
  }
  if (known === FILLED) return -1;
  if (r === clue[j]) return stateIdx[j + 1][0]; // completed block: gap opens
  if (r === 0) return stateIdx[j][0];
  return -1; // cannot break a block with an empty cell
}

// Scratch buffers, reused across calls (single-threaded). Sized for the
// largest lines this competition draws (70 cells); grown if ever needed.
let fwdBuf = new Uint8Array(128 * 128);
let bwdBuf = new Uint8Array(128 * 128);

function ensureScratch(n, s) {
  if ((n + 1) * s > fwdBuf.length) {
    const size = (n + 1) * s;
    fwdBuf = new Uint8Array(size);
    bwdBuf = new Uint8Array(size);
  }
}

// Forward reachability: marks F[(i+1)*S + s] for every state reachable after
// the first i+1 cells. Returns false when no placement fits the known cells.
function forwardPass(table, cells) {
  const n = cells.length;
  const { S, stateIdx, endStates } = table;
  ensureScratch(n, S);
  const F = fwdBuf;
  F.fill(0, 0, (n + 1) * S);
  F[stateIdx[0][0]] = 1;
  for (let i = 0; i < n; i++) {
    const base = i * S;
    const next = (i + 1) * S;
    const known = cells[i];
    for (let s = 0; s < S; s++) {
      if (!F[base + s]) continue;
      const e = trans(table, s, 0, known);
      if (e >= 0) F[next + e] = 1;
      const f = trans(table, s, 1, known);
      if (f >= 0) F[next + f] = 1;
    }
  }
  return endStates.some((s) => F[n * S + s]);
}

// Backward reachability: marks B[i*S + s] for every state from which the
// suffix from cell i can be completed.
function backwardPass(table, cells) {
  const n = cells.length;
  const { S, endStates } = table;
  ensureScratch(n, S);
  const B = bwdBuf;
  B.fill(0, 0, (n + 1) * S);
  for (const s of endStates) B[n * S + s] = 1;
  for (let i = n - 1; i >= 0; i--) {
    const base = i * S;
    const next = (i + 1) * S;
    const known = cells[i];
    for (let s = 0; s < S; s++) {
      let ok = 0;
      const e = trans(table, s, 0, known);
      if (e >= 0 && B[next + e]) ok = 1;
      if (!ok) {
        const f = trans(table, s, 1, known);
        if (f >= 0 && B[next + f]) ok = 1;
      }
      B[base + s] = ok;
    }
  }
}

// Solves one line in place: `cells` holds UNKNOWN/FILLED/EMPTY per position.
// Returns false on contradiction; otherwise writes every newly forced value
// into `cells` and returns true. `changed` collects the indexes that changed.
function solveLine(table, cells, changed) {
  const n = cells.length;
  const { S } = table;
  if (!forwardPass(table, cells)) return false;
  backwardPass(table, cells);
  const F = fwdBuf;
  const B = bwdBuf;
  for (let i = 0; i < n; i++) {
    if (cells[i] !== UNKNOWN) continue;
    const base = i * S;
    const next = (i + 1) * S;
    const known = cells[i];
    let canEmpty = false;
    let canFill = false;
    for (let s = 0; s < S; s++) {
      if (!F[base + s]) continue;
      if (!canEmpty) {
        const e = trans(table, s, 0, known);
        if (e >= 0 && B[next + e]) canEmpty = true;
      }
      if (!canFill) {
        const f = trans(table, s, 1, known);
        if (f >= 0 && B[next + f]) canFill = true;
      }
      if (canEmpty && canFill) break;
    }
    if (!canEmpty && !canFill) return false;
    if (!canEmpty) {
      cells[i] = FILLED;
      changed.push(i);
    } else if (!canFill) {
      cells[i] = EMPTY;
      changed.push(i);
    }
  }
  return true;
}

// ---------------------------------------------------------------------------
// Propagation over the whole grid
// ---------------------------------------------------------------------------

// Propagates forced cells until no line changes. Returns 'solved' when no
// cell is unknown, 'stuck' when unknowns remain, or 'contradiction'.
// With seedRows/seedCols given, only those lines start dirty (the cascade
// still reaches every line the change can affect).
function propagate(puzzle, tables, grid, seedRows, seedCols) {
  const { width, height, rows, cols } = puzzle;
  const rowDirty = new Uint8Array(height);
  const colDirty = new Uint8Array(width);
  const rowQueue = [];
  const colQueue = [];
  const seed = (arr, dirty, queue, n) => {
    if (!arr) {
      for (let i = 0; i < n; i++) {
        dirty[i] = 1;
        queue.push(i);
      }
    } else {
      for (const i of arr) {
        if (!dirty[i]) {
          dirty[i] = 1;
          queue.push(i);
        }
      }
    }
  };
  seed(seedRows, rowDirty, rowQueue, height);
  seed(seedCols, colDirty, colQueue, width);
  const line = new Int8Array(Math.max(width, height));
  const changed = [];
  let unknowns = 0;
  for (let i = 0; i < grid.length; i++) if (grid[i] === UNKNOWN) unknowns++;

  while (rowQueue.length > 0 || colQueue.length > 0) {
    while (rowQueue.length > 0) {
      const y = rowQueue.pop();
      rowDirty[y] = 0;
      for (let x = 0; x < width; x++) line[x] = grid[y * width + x];
      changed.length = 0;
      if (!solveLine(tables.rows[y], line.subarray(0, width), changed)) {
        return 'contradiction';
      }
      for (const x of changed) {
        grid[y * width + x] = line[x];
        unknowns--;
        if (!colDirty[x]) {
          colDirty[x] = 1;
          colQueue.push(x);
        }
      }
    }
    while (colQueue.length > 0) {
      const x = colQueue.pop();
      colDirty[x] = 0;
      for (let y = 0; y < height; y++) line[y] = grid[y * width + x];
      changed.length = 0;
      if (!solveLine(tables.cols[x], line.subarray(0, height), changed)) {
        return 'contradiction';
      }
      for (const y of changed) {
        grid[y * width + x] = line[y];
        unknowns--;
        if (!rowDirty[y]) {
          rowDirty[y] = 1;
          rowQueue.push(y);
        }
      }
    }
  }
  return unknowns === 0 ? 'solved' : 'stuck';
}

// ---------------------------------------------------------------------------
// Probing
//
// After propagation stalls, test each unknown cell both ways: set it, and
// propagate only from its row and column. When one value contradicts, the
// cell must hold the other. When a trial solves the puzzle outright, adopt
// it. A round repeats while any cell was decided. This is the classic
// "fully probing" step that makes line solving reach puzzles plain
// propagation cannot finish.
// ---------------------------------------------------------------------------

function probeTrial(puzzle, tables, grid, idx, value) {
  probeTrials++;
  const copy = grid.slice();
  copy[idx] = value;
  const width = puzzle.width;
  const y = Math.floor(idx / width);
  const x = idx % width;
  const status = propagate(puzzle, tables, copy, [y], [x]);
  return { status, copy };
}

function probe(puzzle, tables, grid) {
  const { width } = puzzle;
  const countUnknown = () => {
    let u = 0;
    for (let i = 0; i < grid.length; i++) if (grid[i] === UNKNOWN) u++;
    return u;
  };
  for (let round = 0; round < MAX_PROBE_ROUNDS; round++) {
    const u0 = countUnknown();
    let decided = false;
    let anyUnknown = false;
    for (let idx = 0; idx < grid.length; idx++) {
      if (grid[idx] !== UNKNOWN) continue;
      anyUnknown = true;
      if (probeTrials >= MAX_PROBE_TRIALS) return 'stuck';
      const y = Math.floor(idx / width);
      const x = idx % width;
      const filled = probeTrial(puzzle, tables, grid, idx, FILLED);
      if (filled.status === 'contradiction') {
        grid[idx] = EMPTY;
        const back = propagate(puzzle, tables, grid, [y], [x]);
        if (back === 'contradiction') return 'contradiction';
        if (back === 'solved') return 'solved';
        decided = true;
        continue;
      }
      if (filled.status === 'solved') {
        grid.set(filled.copy);
        return 'solved';
      }
      if (probeTrials >= MAX_PROBE_TRIALS) return 'stuck';
      const empty = probeTrial(puzzle, tables, grid, idx, EMPTY);
      if (empty.status === 'contradiction') {
        grid[idx] = FILLED;
        const back = propagate(puzzle, tables, grid, [y], [x]);
        if (back === 'contradiction') return 'contradiction';
        if (back === 'solved') return 'solved';
        decided = true;
        continue;
      }
      if (empty.status === 'solved') {
        grid.set(empty.copy);
        return 'solved';
      }
    }
    if (!anyUnknown) return 'solved';
    // A round that decides almost nothing is churning, not progressing:
    // stop probing this puzzle and let the block search take over.
    if (u0 - countUnknown() < MIN_PROBE_DECISIONS_PER_ROUND) return 'stuck';
    if (!decided) return 'stuck';
  }
  return 'stuck';
}

// ---------------------------------------------------------------------------
// Row-by-row search structures
//
// For the search, each column keeps its automaton state as rows are placed,
// and a completability table says whether a column's state can still finish
// in the rows that remain. Each row also keeps its backward reachability
// (all cells unknown) so a row's placement can be pruned cell by cell.
// ---------------------------------------------------------------------------

function buildRowDFS(puzzle, tables) {
  const { width: W, height: H, cols } = puzzle;
  const rowB = [];
  const blank = new Int8Array(W);
  for (let y = 0; y < H; y++) {
    backwardPass(tables.rows[y], blank.subarray(0, W));
    rowB.push(bwdBuf.slice(0, (W + 1) * tables.rows[y].S));
  }
  // comp[x][k*S + s]: column x's state s can complete in exactly k more rows.
  const comp = [];
  for (let x = 0; x < W; x++) {
    const table = tables.cols[x];
    const { S, endStates } = table;
    const c = new Uint8Array((H + 1) * S);
    for (const s of endStates) c[s] = 1;
    for (let k = 1; k <= H; k++) {
      const base = k * S;
      const prev = (k - 1) * S;
      for (let s = 0; s < S; s++) {
        let ok = 0;
        const e = trans(table, s, 0, UNKNOWN);
        if (e >= 0 && c[prev + e]) ok = 1;
        if (!ok) {
          const f = trans(table, s, 1, UNKNOWN);
          if (f >= 0 && c[prev + f]) ok = 1;
        }
        c[base + s] = ok;
      }
    }
    comp.push(c);
  }
  const colTotal = cols.map((c) => c.reduce((a, b) => a + b, 0));
  return { rowB, comp, colTotal };
}

// ---------------------------------------------------------------------------
// 2-row block search
//
// Places rows two at a time, interleaving their cells column by column, so
// the tight coupling between adjacent rows (a column's block finishing or
// continuing) is decided immediately instead of a full row later. A 1-row
// lookahead at each block's completion rejects placements that leave the
// next row unplaceable. `known` holds cells propagation/probing already
// decided; the search places every row from scratch but respects them.
// On success the rows are written into `grid`; on failure `grid` is left
// as it was.
// ---------------------------------------------------------------------------

let rowSteps = 0;

function blockDFS(puzzle, tables, dfs, y, colStates, colFilled, grid, known) {
  const { width: W, height: H } = puzzle;
  if (y >= H) return true;
  const rowsInBlock = Math.min(2, H - y);
  const t0 = tables.rows[y];
  const t1 = rowsInBlock === 2 ? tables.rows[y + 1] : null;
  const B0 = dfs.rowB[y];
  const B1 = rowsInBlock === 2 ? dfs.rowB[y + 1] : null;
  const placed0 = new Int8Array(W);
  const placed1 = rowsInBlock === 2 ? new Int8Array(W) : null;
  const next = colStates.slice();
  const nextFilled = colFilled.slice();
  const walk = (x, s0, s1) => {
    if (rowSteps >= MAX_ROW_STEPS_PER_PUZZLE) return false;
    if (x === W) {
      if (!B0[W * t0.S + s0]) return false;
      if (rowsInBlock === 2 && !B1[W * t1.S + s1]) return false;
      const ny = y + rowsInBlock;
      if (ny < H) {
        const rem2 = H - ny - 1;
        const forced = new Int8Array(W);
        let anyForced = false;
        for (let xx = 0; xx < W; xx++) {
          const s = next[xx];
          const ct = tables.cols[xx];
          let canF = false;
          let canE = false;
          const nf = trans(ct, s, 1, UNKNOWN);
          if (nf >= 0 && dfs.comp[xx][rem2 * ct.S + nf]) canF = true;
          const ne = trans(ct, s, 0, UNKNOWN);
          if (ne >= 0 && dfs.comp[xx][rem2 * ct.S + ne]) canE = true;
          if (!canF && !canE) return false;
          if (canF && !canE) {
            forced[xx] = FILLED;
            anyForced = true;
          } else if (canE && !canF) {
            forced[xx] = EMPTY;
            anyForced = true;
          }
        }
        if (anyForced) {
          const cells = new Int8Array(W);
          for (let xx = 0; xx < W; xx++) cells[xx] = forced[xx];
          for (let xx = 0; xx < W; xx++) {
            const kv = known[ny * W + xx];
            if (kv !== UNKNOWN) {
              if (cells[xx] !== UNKNOWN && cells[xx] !== kv) return false;
              cells[xx] = kv;
            }
          }
          if (!forwardPass(tables.rows[ny], cells)) return false;
        }
      }
      rowSteps++;
      if (blockDFS(puzzle, tables, dfs, y + rowsInBlock, next, nextFilled, grid, known)) {
        for (let i = 0; i < W; i++) grid[y * W + i] = placed0[i];
        if (rowsInBlock === 2) for (let i = 0; i < W; i++) grid[(y + 1) * W + i] = placed1[i];
        return true;
      }
      return false;
    }
    const kv0 = known[y * W + x];
    const need0 = dfs.colTotal[x] - colFilled[x];
    const preferFill0 = need0 * 2 >= H - y;
    const order0 = preferFill0 ? [FILLED, EMPTY] : [EMPTY, FILLED];
    for (const v0 of order0) {
      if (kv0 !== UNKNOWN && kv0 !== v0) continue;
      rowSteps++;
      if (rowSteps >= MAX_ROW_STEPS_PER_PUZZLE) return false;
      const rs0 = trans(t0, s0, v0 === FILLED ? 1 : 0, UNKNOWN);
      if (rs0 < 0 || !B0[(x + 1) * t0.S + rs0]) continue;
      const rem0 = H - y - 1;
      const ns0 = trans(tables.cols[x], colStates[x], v0 === FILLED ? 1 : 0, UNKNOWN);
      if (ns0 < 0) continue;
      if (!dfs.comp[x][rem0 * tables.cols[x].S + ns0]) continue;
      if (rowsInBlock === 1) {
        placed0[x] = v0;
        next[x] = ns0;
        nextFilled[x] = colFilled[x] + (v0 === FILLED ? 1 : 0);
        if (walk(x + 1, rs0, 0)) return true;
        continue;
      }
      const kv1 = known[(y + 1) * W + x];
      const need1 = dfs.colTotal[x] - (colFilled[x] + (v0 === FILLED ? 1 : 0));
      const preferFill1 = need1 * 2 >= H - (y + 1);
      const order1 = preferFill1 ? [FILLED, EMPTY] : [EMPTY, FILLED];
      for (const v1 of order1) {
        if (kv1 !== UNKNOWN && kv1 !== v1) continue;
        rowSteps++;
        if (rowSteps >= MAX_ROW_STEPS_PER_PUZZLE) return false;
        const rs1 = trans(t1, s1, v1 === FILLED ? 1 : 0, UNKNOWN);
        if (rs1 < 0 || !B1[(x + 1) * t1.S + rs1]) continue;
        const rem1 = H - (y + 1) - 1;
        const ns1 = trans(tables.cols[x], ns0, v1 === FILLED ? 1 : 0, UNKNOWN);
        if (ns1 < 0) continue;
        if (!dfs.comp[x][rem1 * tables.cols[x].S + ns1]) continue;
        placed0[x] = v0;
        placed1[x] = v1;
        next[x] = ns1;
        nextFilled[x] = colFilled[x] + (v0 === FILLED ? 1 : 0) + (v1 === FILLED ? 1 : 0);
        if (walk(x + 1, rs0, rs1)) return true;
      }
    }
    return false;
  };
  return walk(0, t0.stateIdx[0][0], t1 ? t1.stateIdx[0][0] : 0);
}

function solvePuzzle(puzzle) {
  const { width, height } = puzzle;
  const tables = {
    rows: puzzle.rows.map(buildTable),
    cols: puzzle.cols.map(buildTable),
  };
  const grid = new Int8Array(width * height);
  if (propagate(puzzle, tables, grid) === 'solved') return grid;
  probeTrials = 0;
  if (probe(puzzle, tables, grid) === 'solved') return grid;
  const dfs = buildRowDFS(puzzle, tables);
  const colStates = new Int16Array(width);
  const colFilled = new Int16Array(width);
  for (let x = 0; x < width; x++) colStates[x] = tables.cols[x].stateIdx[0][0];
  rowSteps = 0;
  const known = grid.slice();
  blockDFS(puzzle, tables, dfs, 0, colStates, colFilled, grid, known);
  return grid;
}

// ---------------------------------------------------------------------------
// Driver: one run answers every instance in /input.
// ---------------------------------------------------------------------------

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

for (const id of readdirSync(I).sort()) {
  const puzzle = readPuzzle(readFileSync(join(I, id, 'puzzle.txt'), 'utf8'));
  const grid = solvePuzzle(puzzle);
  const lines = [];
  for (let y = 0; y < puzzle.height; y++) {
    let row = '';
    for (let x = 0; x < puzzle.width; x++) {
      row += grid[y * puzzle.width + x] === FILLED ? '#' : '.';
    }
    lines.push(row);
  }
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'solution.txt'), lines.join('\n') + '\n');
}
