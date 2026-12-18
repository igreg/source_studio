import { Commit } from './types';

/**
 * A lane colour: 0, 1, 2… in the order lanes are opened, for the view to cycle through its palette, or one of
 * the special colours below for the commits passed in `special`.
 */
export type GraphColor = number;
/** The checked-out commit and the lane it continues down. */
export const GRAPH_CURRENT: GraphColor = -1;
/** The upstream of the checked-out branch, and the lane it continues down. */
export const GRAPH_UPSTREAM: GraphColor = -2;

export interface GraphSegment {
  /** Column in the row above. */
  from: number;
  /** Column in this row. */
  to: number;
  /** Colour of the lane the rail belongs to. */
  color: GraphColor;
}

export interface GraphRow {
  commit: Commit;
  /** Column of this commit's dot. */
  col: number;
  /** Colour of this commit's dot, which its first parent's lane carries on. */
  color: GraphColor;
  /** Rails entering this row from the row above. */
  incoming: GraphSegment[];
}

/**
 * Assigns a column to every commit and the rail segments between consecutive rows.
 * Input must be child-before-parent ordered (`git log --date-order` / `--topo-order`).
 *
 * Each lane holds the SHA it expects to meet next. A commit lands on the first lane
 * expecting it (or a free lane), its first parent inherits that lane, and every other
 * parent either joins a lane already expecting it or opens a new one.
 *
 * Colours follow VS Code's Graph view: a lane keeps its colour down its first parents, each new lane takes the
 * next colour, and a commit in `special` (the checked-out commit, its upstream) starts its colour from there.
 */
export function layoutGraph(commits: Commit[], special: ReadonlyMap<string, GraphColor> = new Map()): { rows: GraphRow[]; width: number } {
  const lanes: (string | null)[] = [];
  const colors: GraphColor[] = [];
  let lastColor = -1;
  const nextColor = (): GraphColor => ++lastColor;
  /** For each lane, the columns in the previous row that feed into it. */
  let sources: number[][] = [];
  const rows: GraphRow[] = [];
  let width = 0;

  const free = (): number => {
    const i = lanes.indexOf(null);
    if (i >= 0) return i;
    lanes.push(null);
    colors.push(0);
    sources.push([]);
    return lanes.length - 1;
  };

  for (const commit of commits) {
    const matching = lanes.flatMap((sha, i) => (sha === commit.sha ? [i] : []));
    const col = matching.length ? matching[0] : free();

    const color = special.get(commit.sha) ?? (matching.length ? colors[col] : nextColor());

    const incoming: GraphSegment[] = [];
    lanes.forEach((sha, i) => {
      if (sha === null) return;
      const to = sha === commit.sha ? col : i;
      for (const from of sources[i] ?? [i]) incoming.push({ from, to, color: colors[i] });
    });

    for (const i of matching) lanes[i] = null;
    const nextSources: number[][] = lanes.map((sha, i) => (sha === null ? [] : [i]));

    const [first, ...rest] = commit.parents;
    lanes[col] = first ?? null;
    colors[col] = color;
    nextSources[col] = first ? [col] : [];
    for (const parent of rest) {
      let j = lanes.indexOf(parent);
      if (j >= 0) {
        nextSources[j].push(col);
      } else {
        j = free();
        lanes[j] = parent;
        colors[j] = special.get(parent) ?? nextColor();
        nextSources[j] = [col];
      }
    }

    while (lanes.length && lanes[lanes.length - 1] === null) {
      lanes.pop();
      colors.pop();
      nextSources.pop();
    }
    sources = nextSources;
    width = Math.max(width, lanes.length, col + 1);
    rows.push({ commit, col, color, incoming });
  }

  return { rows, width };
}
