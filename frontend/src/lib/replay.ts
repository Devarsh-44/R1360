import type { Compound, PaceModel, Race, RaceDriver } from "./data";
import type { PlanStint } from "./model";

/**
 * Race replay: re-run one driver's real race with a different tyre call.
 *
 * The Strategy lab predicts a clean race from the pace model alone. The replay starts from what
 * actually happened instead: the driver's real lap times, safety cars and rivals. Only two things
 * change with the plan, and both come from the race's own data:
 *
 *   tyre effect   offset[compound] + deg[compound] × tyre_age, per green-flag lap
 *                 (under a safety car everyone crawls, so tyres make no difference there)
 *   pit stops     the race's measured pit loss, cheaper when the in-lap is neutralised
 *                 (the field is slow, so less time is lost to it)
 *
 *   replayed lap time = real lap time + (new tyre effect − real tyre effect) + (new pit cost − real pit cost)
 *
 * With the team's own plan every term cancels, so the replay reproduces the real result exactly.
 * Rivals keep their real race, so positions are what the new time would have been worth.
 */

export const SC_PIT_FACTOR = 0.5; // a stop under a safety car costs about half
export const VSC_PIT_FACTOR = 0.6; // under a VSC the field still circulates at ~60% of race pace

const MIN_STINT = 3;
const STRETCH = 1.25; // a tyre is trusted up to 25% beyond the oldest one seen in the race

export type NeutralType = "SC" | "VSC" | "RED";

export interface ReplayStint extends PlanStint {
  age: number; // tyre age on its first lap (1 = new)
}

export interface ReplayContext {
  race: Race;
  driver: RaceDriver;
  model: PaceModel;
  pitLoss: number;
  laps: number; // this driver's race distance (lapped finishers run fewer laps than the winner)
  neutral: (NeutralType | null)[]; // index = lap number
  actual: ReplayStint[];
  /** real gap to the race's reference line at the end of each lap (bigger = further ahead) */
  gap: Float64Array;
  /** the same for every driver; NaN after they stopped */
  gaps: Map<string, Float64Array>;
  /** share of a stop's cost already paid when crossing the line on the in-lap (depends on where the pits are) */
  inShare: number;
  /** oldest each compound got on any car in this race: how far the tyre is known to last */
  longest: Partial<Record<Compound, number>>;
}

export interface ReplayResult {
  plan: ReplayStint[];
  pits: number[];
  /** seconds gained (−) or lost (+) against the real race, by the end of each lap */
  delta: number[];
  total: number; // final delta
  tyre: number; // part of it from tyres
  pit: number; // part of it from pit stops
  position: number; // finishing position with this plan
  positions: number[]; // running position at the end of each lap
  legal: boolean; // used two dry compounds
}

export function neutralByLap(race: Race): (NeutralType | null)[] {
  const out: (NeutralType | null)[] = new Array(race.laps + 1).fill(null);
  for (const n of race.neutral) for (let l = n.from; l <= n.to && l <= race.laps; l++) out[l] = n.type;
  return out;
}

export function pitCost(lap: number, pitLoss: number, neutral: (NeutralType | null)[], hindsight = true): number {
  if (!hindsight) return pitLoss;
  const n = neutral[lap];
  if (n === "RED") return 0; // everyone may change tyres while the race is stopped
  return n === "VSC" ? pitLoss * VSC_PIT_FACTOR : n === "SC" ? pitLoss * SC_PIT_FACTOR : pitLoss;
}

/**
 * Gap to the race's reference line at the end of every lap the driver completed. Laps missing from
 * the timing feed (a handful per race) are filled in linearly from their neighbours.
 */
export function gapSeries(d: RaceDriver, laps: number): Float64Array {
  const out = new Float64Array(laps + 1).fill(NaN);
  if (!d.g) return out;
  const known: [number, number][] = [];
  d.n.forEach((n, i) => {
    const g = d.g![i];
    if (g != null && n >= 1 && n <= laps) known.push([n, g]);
  });
  if (!known.length) return out;
  let k = 0;
  for (let lap = 1; lap <= Math.min(d.laps, laps); lap++) {
    while (k < known.length - 1 && known[k + 1][0] <= lap) k++;
    const [n0, g0] = known[k];
    const next = known[k + 1];
    if (lap <= n0 || !next) out[lap] = g0; // before the first or after the last timed lap: nearest
    else out[lap] = g0 + ((next[1] - g0) * (lap - n0)) / (next[0] - n0);
  }
  return out;
}

/** Time per lap of the reference line the gaps are measured against (gap changes by it minus the lap time). */
function referenceLap(d: RaceDriver): number | null {
  const v: number[] = [];
  for (let i = 1; i < d.n.length; i++) {
    const g0 = d.g?.[i - 1], g1 = d.g?.[i], t = d.t[i];
    if (d.n[i] === d.n[i - 1] + 1 && g0 != null && g1 != null && t != null) v.push(t + g1 - g0);
  }
  if (!v.length) return null;
  v.sort((a, b) => a - b);
  return v[v.length >> 1];
}

/**
 * Did the driver take the chequered flag? On the lead lap, or lapped but crossing the line after the
 * winner had finished (a retirement stops before that).
 */
export function finished(race: Race, d: RaceDriver): boolean {
  if (d.laps >= race.laps) return true;
  const w = race.drivers.find((x) => x.laps >= race.laps);
  if (!w || !d.g) return false;
  const ref = referenceLap(w);
  const gw = gapSeries(w, race.laps)[race.laps];
  const gd = gapSeries(d, race.laps)[d.laps];
  if (ref == null || !isFinite(gw) || !isFinite(gd)) return false;
  // end time = reference(lap) − gap; finished if their last lap ended no earlier than the winner's
  return (d.laps - race.laps) * ref - gd >= -gw - 2;
}

/** Why a driver can't be replayed in this race, or null when they can. */
export function replayBlocker(race: Race, d: RaceDriver): string | null {
  const m = race.model;
  if (!m || m.quality === "mixed") return "This race was partly wet, so dry-tyre plans can't be compared.";
  if (!finished(race, d)) return `${d.code} didn't finish this race.`;
  if (m.base[d.code] == null) return `${d.code} has too few clean laps in this race for the pace model.`;
  const timed = d.g ? d.g.filter((g) => g != null).length : 0;
  if (timed < d.laps * 0.8 || d.n[d.n.length - 1] !== d.laps) return `${d.code}'s timing has too many gaps to replay.`;
  if (d.stints.some((s) => m.deg[s.c] == null)) return `${d.code} ran a tyre the model has no data for in this race.`;
  if (d.stints[0]?.from !== 1) return `${d.code}'s tyre data is incomplete.`;
  return null;
}

export function replayable(race: Race): RaceDriver[] {
  return race.drivers.filter((d) => replayBlocker(race, d) == null);
}

/** How much of a green-flag stop's lost time falls on the in-lap; the rest falls on the out-lap. */
function inLapShare(race: Race): number {
  const neutral = neutralByLap(race);
  const v: number[] = [];
  for (const d of race.drivers) {
    if (d.pace == null) continue;
    for (const p of d.pits) {
      const a = d.t[d.n.indexOf(p)], b = d.t[d.n.indexOf(p + 1)];
      if (p < 3 || neutral[p] || neutral[p + 1] || a == null || b == null) continue;
      const lost = a + b - 2 * d.pace;
      if (lost > 10 && lost < 40) v.push((a - d.pace) / lost);
    }
  }
  if (v.length < 3) return 0.2; // typical circuit
  v.sort((a, b) => a - b);
  return Math.max(0, Math.min(1, v[v.length >> 1]));
}

function longestStints(race: Race): Partial<Record<Compound, number>> {
  const out: Partial<Record<Compound, number>> = {};
  for (const d of race.drivers) for (const s of d.stints) out[s.c] = Math.max(out[s.c] ?? 0, s.age + s.to - s.from);
  return out;
}

/** Oldest age the replay trusts a compound to reach in this race. */
export function tyreLimit(ctx: ReplayContext, c: Compound): number {
  return Math.round((ctx.longest[c] ?? 0) * STRETCH);
}

export function context(race: Race, d: RaceDriver, pitLoss = race.pitLoss): ReplayContext {
  const gaps = new Map(race.drivers.map((o) => [o.code, gapSeries(o, race.laps)]));
  const actual = d.stints.map((s, i) => ({
    c: s.c,
    laps: (i < d.stints.length - 1 ? d.stints[i + 1].from : d.laps + 1) - s.from,
    age: s.age,
  }));
  return { race, driver: d, model: race.model!, pitLoss, laps: d.laps, neutral: neutralByLap(race), actual, gap: gaps.get(d.code)!, gaps, inShare: inLapShare(race), longest: longestStints(race) };
}

/** A plan inherits the real tyre age where it uses the same compound in the same stint (e.g. used qualifying tyres at the start). */
export function withAges(ctx: ReplayContext, plan: PlanStint[]): ReplayStint[] {
  return plan.map((s, i) => ({ c: s.c, laps: s.laps, age: ctx.actual[i]?.c === s.c ? ctx.actual[i].age : 1 }));
}

function tyreByLap(ctx: ReplayContext, plan: ReplayStint[]): { effect: number[]; pits: number[] } {
  const m = ctx.model;
  const effect = new Array(ctx.laps + 1).fill(0);
  const pits: number[] = [];
  let lap = 0;
  plan.forEach((s, i) => {
    for (let k = 0; k < s.laps && lap < ctx.laps; k++) {
      lap++;
      effect[lap] = ctx.neutral[lap] ? 0 : (m.offset[s.c] ?? 0) + (m.deg[s.c] ?? 0) * (s.age + k);
    }
    if (i < plan.length - 1 && lap < ctx.laps) pits.push(lap);
  });
  return { effect, pits };
}

export function sameStints(a: PlanStint[], b: PlanStint[]): boolean {
  return a.length === b.length && a.every((s, i) => s.c === b[i].c && s.laps === b[i].laps);
}

export function replay(ctx: ReplayContext, plan: PlanStint[]): ReplayResult {
  const stints = withAges(ctx, plan);
  const real = tyreByLap(ctx, ctx.actual);
  const alt = tyreByLap(ctx, stints);
  const realPits = new Set(real.pits);
  const altPits = new Set(alt.pits);

  const delta: number[] = [];
  const positions: number[] = [];
  let sum = 0, tyre = 0, pit = 0, owed = 0;
  for (let lap = 1; lap <= ctx.laps; lap++) {
    const dt = alt.effect[lap] - real.effect[lap];
    // a stop at the real stop lap costs the same as it did; only moved, added or removed stops change the time
    const stop = (altPits.has(lap) && !realPits.has(lap) ? pitCost(lap, ctx.pitLoss, ctx.neutral) : 0) -
      (realPits.has(lap) && !altPits.has(lap) ? pitCost(lap, ctx.pitLoss, ctx.neutral) : 0);
    // the time is lost partly before the line on the in-lap and partly on the out-lap
    const dp = owed + stop * ctx.inShare;
    owed = stop * (1 - ctx.inShare);
    tyre += dt;
    pit += dp;
    sum += dt + dp;
    delta.push(sum);
    positions.push(shiftedPosition(ctx, lap, sum));
  }
  return {
    plan: stints,
    pits: alt.pits,
    delta,
    total: sum,
    tyre,
    pit,
    position: positions[positions.length - 1],
    positions,
    legal: new Set(stints.map((s) => s.c)).size >= 2 || ctx.race.wetShare > 0,
  };
}

/**
 * Position after a lap with the driver `delta` seconds later than they really were: the real position
 * plus the rivals passed or lost on the road. Anchoring to the real (classified) position keeps
 * penalties and disqualifications the timing feed doesn't show.
 */
function shiftedPosition(ctx: ReplayContext, lap: number, delta: number): number {
  const d = ctx.driver;
  const i = d.n.indexOf(lap);
  const real = lap === ctx.laps ? d.pos : i >= 0 ? d.p[i] : positionAt(ctx, lap, ctx.gap[lap]);
  if (Math.abs(delta) < 1e-9) return real;
  return Math.max(1, real + positionAt(ctx, lap, ctx.gap[lap] - delta) - positionAt(ctx, lap, ctx.gap[lap]));
}

/** Running order at the end of a lap if this driver's gap were `gap`; rivals keep their real race. */
function positionAt(ctx: ReplayContext, lap: number, gap: number): number {
  let ahead = 0;
  for (const o of ctx.race.drivers) {
    if (o.code === ctx.driver.code) continue;
    const g = ctx.gaps.get(o.code)![lap]; // NaN once they've retired or been lapped: behind
    if (g > gap) ahead++;
  }
  return ahead + 1;
}

/** Gap to a rival at the end of each lap (positive = ahead of them), for the real race or a replayed one. */
export function gapToRival(ctx: ReplayContext, rival: RaceDriver, delta?: number[]): (number | null)[] {
  return Array.from({ length: ctx.laps }, (_, i) => {
    const lap = i + 1;
    const g = ctx.gaps.get(rival.code)![lap];
    if (!isFinite(g)) return null;
    return Number((ctx.gap[lap] - (delta ? delta[i] : 0) - g).toFixed(2));
  });
}

/**
 * Find the one-, two- or three-stop plan that would have finished furthest up the road. With
 * hindsight it knows when the safety cars came; without it, it plans for a green race and the plan
 * is then replayed against what really happened. No tyre is run much longer than somebody managed
 * in this race, and the team's own compounds win ties.
 *
 * Built stint by stint: the cheapest way to reach a stop on lap `p` only depends on the stint number,
 * the compound and whether two compounds have been used, so each of those is worked out once instead
 * of once per plan. Same result as trying every plan (scripts/replay-search.test.mjs checks it), but
 * the work grows with laps² rather than laps³, which froze the page on long races.
 */
export function bestCall(ctx: ReplayContext, hindsight: boolean, maxStops = 3): ReplayResult | null {
  const m = ctx.model;
  const comps = (["S", "M", "H"] as Compound[]).filter((c) => m.deg[c] != null);
  if (comps.length < 2) return null;
  const L = ctx.laps;
  // prefix sums over green laps of 1 and of the lap number make any stint's tyre cost O(1)
  const G = new Float64Array(L + 1), K = new Float64Array(L + 1), stop = new Float64Array(L + 1);
  for (let l = 1; l <= L; l++) {
    const green = hindsight && ctx.neutral[l] ? 0 : 1;
    G[l] = G[l - 1] + green;
    K[l] = K[l - 1] + green * l;
    if (l < L) stop[l] = pitCost(l, ctx.pitLoss, ctx.neutral, hindsight); // the flag is not a stop
  }

  // cost[at(i, c, two, p)]: cheapest way to end stint i on compound c at lap p; two = 1 once two
  // compounds have been used. from[] remembers the state the stint before it ended in.
  const C = comps.length, stints = maxStops + 1;
  const at = (i: number, c: number, two: number, p: number) => ((i * C + c) * 2 + two) * (L + 1) + p;
  const cost = new Float64Array(at(stints, 0, 0, 0)).fill(Infinity);
  const from = new Int32Array(cost.length).fill(-1);
  let best = Infinity, end = -1;

  for (let i = 0; i < stints; i++) {
    for (let c = 0; c < C; c++) {
      const own = ctx.actual[i]?.c === comps[c];
      const age = own ? ctx.actual[i].age : 1;
      const tie = own ? 0 : 0.02;
      const offset = m.offset[comps[c]] ?? 0, deg = m.deg[comps[c]] ?? 0;
      const limit = tyreLimit(ctx, comps[c]);
      for (let p = MIN_STINT * (i + 1); p <= L; p++) {
        if (p < L && p > L - MIN_STINT) continue; // no room for another stint
        // q = lap of the stop before this stint (0 = the start)
        const oldest = p + age - 1 - limit;
        const last = i === 0 ? 0 : p - MIN_STINT;
        for (let q = Math.max(i * MIN_STINT, oldest); q <= last; q++) {
          const g = G[p] - G[q];
          const stint = tie + stop[p] + offset * g + deg * ((age - q - 1) * g + K[p] - K[q]);
          if (i === 0) {
            cost[at(0, c, 0, p)] = stint;
            continue;
          }
          for (let b = 0; b < C; b++) {
            for (let two = 0; two < 2; two++) {
              const before = at(i - 1, b, two, q);
              const here = at(i, c, two || b !== c ? 1 : 0, p);
              if (cost[before] + stint < cost[here]) {
                cost[here] = cost[before] + stint;
                from[here] = before;
              }
            }
          }
        }
      }
      const done = at(i, c, 1, L);
      if (cost[done] < best) {
        best = cost[done];
        end = done;
      }
    }
  }
  if (end < 0) return null;

  // walk back from the flag to the start
  const plan: PlanStint[] = [];
  for (let k = end; k >= 0; k = from[k]) {
    const start = from[k] < 0 ? 0 : from[k] % (L + 1);
    plan.unshift({ c: comps[Math.floor(k / (2 * (L + 1))) % C], laps: (k % (L + 1)) - start });
  }
  return replay(ctx, plan);
}

/** "M22-H49" <-> plan, for shareable links. */
export function encodePlan(plan: PlanStint[]): string {
  return plan.map((s) => `${s.c}${s.laps}`).join("-");
}

export function decodePlan(s: string | null, comps: Compound[], laps: number): PlanStint[] | null {
  if (!s) return null;
  const parts = s.split("-").map((p) => /^([SMH])(\d{1,3})$/.exec(p));
  if (!parts.length || parts.length > 10 || parts.some((p) => !p)) return null;
  const plan = parts.map((p) => ({ c: p![1] as Compound, laps: Number(p![2]) }));
  if (plan.some((p) => !comps.includes(p.c) || p.laps < 1) || plan.reduce((a, p) => a + p.laps, 0) !== laps) return null;
  return plan;
}

/**
 * Move the stop that ends stint `i` to `lap`. Neighbouring stops stay where they are, so the lap is
 * kept between them.
 */
export function moveStop(plan: PlanStint[], i: number, lap: number): PlanStint[] {
  const start = plan.slice(0, i).reduce((a, s) => a + s.laps, 0);
  const span = plan[i].laps + plan[i + 1].laps;
  const first = Math.max(1, Math.min(span - 1, lap - start));
  return plan.map((s, j) => (j === i ? { ...s, laps: first } : j === i + 1 ? { ...s, laps: span - first } : s));
}

/** Split the longest stint in two, on a different compound. */
export function addStop(plan: PlanStint[], comps: Compound[]): PlanStint[] {
  const i = plan.reduce((b, s, j) => (s.laps > plan[b].laps ? j : b), 0);
  const s = plan[i];
  if (s.laps < 2) return plan;
  const first = Math.ceil(s.laps / 2);
  return [...plan.slice(0, i), { c: s.c, laps: first }, { c: comps.find((c) => c !== s.c) ?? s.c, laps: s.laps - first }, ...plan.slice(i + 1)];
}

/** Drop the stop that ends stint `i`; the stint before it runs on. */
export function removeStop(plan: PlanStint[], i: number): PlanStint[] {
  return plan.flatMap((s, j) => (j === i ? [{ ...s, laps: s.laps + plan[i + 1].laps }] : j === i + 1 ? [] : [s]));
}
