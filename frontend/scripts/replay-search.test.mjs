// The Race replay's plan search must find a plan as good as trying every single one.
// Usage: npm test   (ALL=1 npm test checks every driver instead of one per race)
import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { bestCall, context, pitCost, replayable, tyreLimit } from "../src/lib/replay.ts";

const DATA = new URL("../public/data/races/", import.meta.url);
const MIN_STINT = 3;

/** What the search minimises, added up lap by lap; Infinity for a plan it may not pick. */
function score(ctx, plan, hindsight) {
  let lap = 0, sum = 0;
  plan.forEach((s, i) => {
    const own = ctx.actual[i]?.c === s.c;
    const age = own ? ctx.actual[i].age : 1;
    if (!own) sum += 0.02; // the team's own compounds win ties
    if (s.laps < MIN_STINT || age + s.laps - 1 > tyreLimit(ctx, s.c)) sum = Infinity;
    for (let k = 0; k < s.laps; k++) {
      lap++;
      if (!(hindsight && ctx.neutral[lap])) sum += (ctx.model.offset[s.c] ?? 0) + (ctx.model.deg[s.c] ?? 0) * (age + k);
    }
    if (i < plan.length - 1) sum += pitCost(lap, ctx.pitLoss, ctx.neutral, hindsight);
  });
  return lap === ctx.laps && new Set(plan.map((s) => s.c)).size > 1 ? sum : Infinity;
}

/** Lowest score of every one-, two- and three-stop plan, the slow way. */
function bruteForce(ctx, hindsight) {
  const comps = ["S", "M", "H"].filter((c) => ctx.model.deg[c] != null);
  const L = ctx.laps;
  // cost[i][c][q][p]: stint i on compound c from lap q + 1 to lap p, with the stop that ends it
  const cost = [0, 1, 2, 3].map((i) => comps.map((c) => {
    const own = ctx.actual[i]?.c === c;
    const age = own ? ctx.actual[i].age : 1;
    return Array.from({ length: L + 1 }, (_, q) => {
      const row = new Float64Array(L + 1).fill(Infinity);
      let sum = own ? 0 : 0.02;
      for (let p = q + 1; p <= L && age + p - q - 1 <= tyreLimit(ctx, c); p++) {
        if (!(hindsight && ctx.neutral[p])) sum += (ctx.model.offset[c] ?? 0) + (ctx.model.deg[c] ?? 0) * (age + p - q - 1);
        if (p - q >= MIN_STINT) row[p] = sum + (p < L ? pitCost(p, ctx.pitLoss, ctx.neutral, hindsight) : 0);
      }
      return row;
    });
  }));
  let best = Infinity;
  const go = (i, q, sum, used) => {
    for (let c = 0; c < comps.length; c++) {
      const row = cost[i][c][q], now = used | (1 << c);
      if (i > 0 && now & (now - 1)) best = Math.min(best, sum + row[L]);
      if (i < 3) for (let p = q + MIN_STINT; p <= L - MIN_STINT; p++) if (row[p] < Infinity) go(i + 1, p, sum + row[p], now);
    }
  };
  go(0, 0, 0, 0);
  return best;
}

test("best plan matches trying every plan, in every race", () => {
  let searches = 0;
  for (const file of fs.readdirSync(DATA)) {
    const race = JSON.parse(fs.readFileSync(new URL(file, DATA), "utf8"));
    const drivers = replayable(race);
    // a different finisher each race, so the sample covers the whole field
    for (const d of process.env.ALL ? drivers : drivers.slice(race.id % (drivers.length || 1)).slice(0, 1)) {
      const ctx = context(race, d);
      for (const hindsight of [false, true]) {
        const expected = bruteForce(ctx, hindsight);
        const found = bestCall(ctx, hindsight);
        const what = `race ${race.id} ${d.code}, ${hindsight ? "with" : "without"} hindsight`;
        if (expected === Infinity) assert.equal(found, null, what);
        else {
          assert.ok(found, what);
          assert.ok(Math.abs(score(ctx, found.plan, hindsight) - expected) < 1e-6, `${what}: ${score(ctx, found.plan, hindsight)} instead of ${expected}`);
        }
        searches++;
      }
    }
  }
  assert.ok(searches > 200, `only ${searches} searches ran`);
});
