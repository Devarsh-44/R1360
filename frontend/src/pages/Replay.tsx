import { useMemo } from "react";
import { Legend, LineChart, type Series } from "../charts/LineChart";
import type { Index, Race, RaceDriver } from "../lib/data";
import { COMPOUND_NAME, shortName, useRace } from "../lib/data";
import { signed, stopsLabel } from "../lib/format";
import { modelCompounds, type PlanStint } from "../lib/model";
import { addStop, bestCall, context, decodePlan, encodePlan, gapToRival, moveStop, removeStop, replay, replayable, replayBlocker, sameStints, tyreLimit, type ReplayResult } from "../lib/replay";
import { href, replace } from "../lib/router";
import { Delta, ErrorNote, Loading, Select } from "../ui";

// 2022 Saudi Arabian GP: Pérez led, stopped on lap 15, and the safety car came out a lap later
// (on the same tyres two laps later, the stop would have cost half as much)
const DEFAULT = { race: 2, driver: "PER", rival: "VER", plan: "M17-H33" };
const MAX_STINTS = 5;

interface Props {
  index: Index;
  raceId: number | null;
  driver: string | null;
  rival: string | null;
  plan: string | null;
}

export function Replay({ index, raceId, driver, rival, plan }: Props) {
  const usable = index.races.filter((r) => r.model && r.model.quality !== "mixed");
  const known = raceId != null && usable.some((r) => r.id === raceId);
  const id = known ? raceId : usable.some((r) => r.id === DEFAULT.race) ? DEFAULT.race : usable[0].id;
  const landing = !known && id === DEFAULT.race;
  const { data, error } = useRace(id);
  const summary = index.races.find((r) => r.id === id)!;
  const years = [...new Set(usable.map((r) => r.year))];

  const drivers = useMemo(() => (data ? replayable(data) : []), [data]);
  const wanted = landing ? DEFAULT.driver : driver;
  const d = drivers.find((x) => x.code === wanted) ?? drivers[0];
  const asked = data?.drivers.find((x) => x.code === wanted);
  const blocked = data && asked && d && asked.code !== d.code ? replayBlocker(data, asked) : null;

  return (
    <div className="wrap section">
      <div className="section-head">
        <div>
          <div className="kicker">Race replay</div>
          <h1 className="display-l" style={{ marginTop: 8 }}>Overrule the pit wall</h1>
          <p className="lede">
            Take a driver's real race, with its safety cars and rivals, and change only the tyre call. See where they would have finished against what the team decided.
          </p>
        </div>
      </div>
      <div className="row" style={{ marginBottom: 24, alignItems: "end" }}>
        <Select label="Season" value={summary.year} options={years.map((y) => [y, String(y)])} onChange={(y) => replace("replay", { race: usable.find((r) => r.year === y)!.id })} />
        <Select
          label="Race"
          value={id}
          options={usable.filter((r) => r.year === summary.year).map((r) => [r.id, `R${r.round} ${shortName(r.name)}`])}
          onChange={(v) => replace("replay", { race: v })}
        />
        {d && (
          <Select
            label="Driver"
            value={d.code}
            options={drivers.map((x) => [x.code, `P${x.pos} ${x.code} · ${x.team}`])}
            onChange={(v) => replace("replay", { race: id, driver: v, rival: rival === v ? null : rival })}
          />
        )}
      </div>
      {error && <ErrorNote message={error} />}
      {!data && !error && <Loading />}
      {blocked && <div className="callout callout--warn" style={{ marginBottom: 24 }}>{blocked} Showing {d.code} instead.</div>}
      {data && !d && <div className="callout callout--warn">No driver in this race has complete enough data to replay. Pick another race.</div>}
      {data && d && <ReplayView key={`${data.id}-${d.code}`} race={data} d={d} rivalCode={landing ? DEFAULT.rival : rival} planParam={landing ? DEFAULT.plan : plan} />}
    </div>
  );
}

const gapFormat = (v: number) => signed(v, Number.isInteger(Math.round(v * 1000) / 1000) ? 0 : 1, "s");

function ReplayView({ race, d, rivalCode, planParam }: { race: Race; d: RaceDriver; rivalCode: string | null; planParam: string | null }) {
  const ctx = useMemo(() => context(race, d), [race, d]);
  const comps = modelCompounds(ctx.model);
  const real = useMemo(() => replay(ctx, ctx.actual), [ctx]);
  // without measurable wear every stop lap costs the same, so a "best plan" would be arbitrary
  const measured = ctx.model.quality !== "weak" && Math.max(...comps.map((c) => ctx.model.deg[c] ?? 0)) >= 0.005;
  const planned = useMemo(() => (measured ? bestCall(ctx, false) : null), [ctx, measured]);
  const hindsight = useMemo(() => bestCall(ctx, true), [ctx]);

  // the plan lives in the URL, so any what-if can be shared as a link
  const plan = decodePlan(planParam, comps, ctx.laps) ?? ctx.actual.map(({ c, laps }) => ({ c, laps }));
  const planKey = encodePlan(plan);
  const mine = useMemo(() => replay(ctx, plan), [ctx, planKey]); // eslint-disable-line react-hooks/exhaustive-deps

  const others = race.drivers.filter((x) => x.code !== d.code && x.g);
  const rival =
    others.find((x) => x.code === rivalCode) ??
    others.find((x) => x.pos === d.pos - 1) ??
    others.find((x) => x.pos === d.pos + 1) ??
    others[0];

  const go = (p: PlanStint[], r = rival?.code) => replace("replay", { race: race.id, driver: d.code, rival: r, plan: encodePlan(p) });
  const isReal = sameStints(plan, ctx.actual);

  const rows = [
    { id: "mine", name: "Your call", kind: "focus", r: mine, note: isReal ? "same as the team's" : null },
    { id: "real", name: `What ${d.team} did`, kind: "compare", r: real, note: null },
    planned && { id: "planned", name: "Best plan before the race", kind: "third", r: planned, note: "no knowledge of safety cars" },
    hindsight && { id: "hindsight", name: "Best call with hindsight", kind: "muted", r: hindsight, note: "knows every safety car" },
  ].filter(Boolean) as { id: string; name: string; kind: string; r: ReplayResult; note: string | null }[];

  const bands = race.neutral.map((n) => ({ from: n.from, to: n.to, label: n.type }));
  const series: Series[] = useMemo(() => {
    if (!rival) return [];
    const points = (delta?: number[]) => gapToRival(ctx, rival, delta).map((y, i) => ({ x: i + 1, y }));
    const out: Series[] = [{ id: "real", label: "Real race", kind: "compare", points: points() }];
    if (!isReal) out.push({ id: "mine", label: "Your call", kind: "focus", points: points(mine.delta) });
    return out;
  }, [ctx, rival, mine, isReal]);

  const gained = d.pos - mine.position;
  const caution =
    !measured
      ? "Tyre wear could not be measured in this race, so plans differ mainly by when the stops fall."
      : ctx.model.quality === "pooled"
        ? "This race uses one wear rate for every compound, so differences between tyres are rough."
        : null;
  const overrun = mine.plan.find((s) => s.age + s.laps - 1 > tyreLimit(ctx, s.c));

  return (
    <div className="lab">
      <aside className="ri-card stack">
        <div>
          <div className="title">Your call for {d.code}</div>
          <div className="caption">{ctx.laps} laps · {stopsLabel(plan.length - 1)}. Pick the tyres and the lap for each stop.</div>
        </div>
        <div className="plan">
          {plan.map((s, i) => {
            const from = plan.slice(0, i).reduce((a, x) => a + x.laps, 0);
            const stop = from + s.laps;
            const flag = ctx.neutral[stop];
            return (
              <div key={i} className="replay-stint">
                <div className="row row--between">
                  <span className="data-label">Stint {i + 1} · laps {from + 1}–{stop}</span>
                  <div className="ri-seg" role="group" aria-label={`Stint ${i + 1} compound`}>
                    {comps.map((c) => (
                      <button key={c} aria-pressed={s.c === c} title={COMPOUND_NAME[c]} aria-label={COMPOUND_NAME[c]} onClick={() => go(plan.map((x, j) => (j === i ? { ...x, c } : x)))}>
                        {c}
                      </button>
                    ))}
                  </div>
                </div>
                {i < plan.length - 1 && (
                  <div className="replay-stop">
                    <label className="label" htmlFor={`stop-${i}`}>
                      Stop {i + 1}: <span className="mono">lap {stop}</span>
                      {flag && <span className="ri-pill" style={{ marginLeft: 8 }}>{flag === "RED" ? "Red flag" : flag}</span>}
                    </label>
                    <button className="ri-btn ri-btn--ghost ri-btn--sm" aria-label={`Remove stop ${i + 1}`} onClick={() => go(removeStop(plan, i))}>✕</button>
                    <input id={`stop-${i}`} type="range" min={1} max={ctx.laps - 1} value={stop} onChange={(e) => go(moveStop(plan, i, Number(e.target.value)))} />
                  </div>
                )}
              </div>
            );
          })}
          <div className="row">
            <button className="ri-btn ri-btn--secondary ri-btn--sm" disabled={plan.length >= MAX_STINTS} onClick={() => go(addStop(plan, comps))}>+ Add stop</button>
            {!isReal && <button className="ri-btn ri-btn--ghost ri-btn--sm" onClick={() => go(ctx.actual)}>Back to the team's call</button>}
          </div>
          {!mine.legal && <div className="callout callout--warn">Race rules require two different dry compounds. This plan uses one.</div>}
          {overrun && <div className="callout callout--warn">Nobody ran the {COMPOUND_NAME[overrun.c].toLowerCase()} tyre beyond {ctx.longest[overrun.c]} laps in this race, so this plan is a guess.</div>}
        </div>
        <div className="caption">
          A stop costs {race.pitLoss.toFixed(1)}s in this race, measured from {race.pitLossSamples} green-flag stops. The replay counts half of that under a safety car, 60% under a virtual one, and nothing under a red flag.
        </div>
        {caution && <div className="callout callout--warn">{caution}</div>}
      </aside>

      <div className="stack">
        <div className="ri-card replay-verdict" aria-live="polite">
          <div>
            <div className="data-label">Real result</div>
            <div className="replay-pos">P{d.pos}</div>
          </div>
          <div className="replay-arrow" aria-hidden="true">→</div>
          <div>
            <div className="data-label">Your call</div>
            <div className="replay-pos" data-gain={gained > 0 || undefined}>P{mine.position}</div>
          </div>
          <p>
            {isReal ? (
              <>This is the call {d.team} made. Move a stop or change a tyre to see what it would have been worth.</>
            ) : (
              <>
                <b>{Math.abs(mine.total) < 0.05 ? "No time difference" : `${Math.abs(mine.total).toFixed(1)}s ${mine.total < 0 ? "faster" : "slower"}`}</b> than the team's call
                {gained ? `, ${gained > 0 ? "gaining" : "losing"} ${Math.abs(gained)} ${Math.abs(gained) === 1 ? "place" : "places"}` : ", for the same position"}. Tyres {signed(mine.tyre, 1, "s")}, pit stops {signed(mine.pit, 1, "s")}.
              </>
            )}
          </p>
        </div>

        <div className="ri-card ri-card--flush">
          <div style={{ padding: "20px 24px 4px" }}>
            <div className="title">Your call against the team's</div>
            <div className="caption">Race time compared with what really happened. Negative is faster.</div>
          </div>
          <div style={{ padding: "0 24px 8px" }}>
            {rows.map(({ id, name, kind, r, note }) => (
              <div className="result-row" key={id}>
                <i className={`sw k-${kind}`} />
                <div style={{ minWidth: 0 }}>
                  <div style={{ fontWeight: 600 }}>
                    {name}
                    {note && <span className="caption" style={{ fontWeight: 400, marginLeft: 8 }}>{note}</span>}
                  </div>
                  <div className="row" style={{ gap: 6, marginTop: 4 }}>
                    <div className="stintbar" style={{ width: 160, minWidth: 0 }}>
                      {r.plan.map((s, i) => (
                        <span key={i} className={`fill-${s.c}`} style={{ flex: `${s.laps} 0 0` }} title={`${COMPOUND_NAME[s.c]} ${s.laps} laps`}>{s.laps >= 6 ? s.c : ""}</span>
                      ))}
                    </div>
                    <span className="caption mono">{r.pits.length ? `stop lap ${r.pits.join(", ")}` : "no stop"}</span>
                    {(id === "planned" || id === "hindsight") && !sameStints(r.plan, plan) && (
                      <button className="ri-btn ri-btn--ghost ri-btn--sm" aria-label={`Use this: ${name.toLowerCase()}`} onClick={() => go(r.plan)}>Use this</button>
                    )}
                  </div>
                </div>
                <span className="mono">P{r.position}</span>
                {id === "real" ? <span className="ri-delta ri-delta--flat">Real</span> : <Delta v={r.total} digits={1} unit="s" />}
              </div>
            ))}
          </div>
        </div>

        {rival && (
          <div className="ri-card">
            <div className="card-head">
              <div>
                <div className="title">Gap to {rival.code}, lap by lap</div>
                <div className="caption">Above zero, {d.code} is ahead of {rival.code}. {rival.code} always runs their real race.</div>
              </div>
              <Select label="Compare with" value={rival.code} options={others.map((x) => [x.code, `P${x.pos} ${x.code} · ${x.team}`])} onChange={(v) => go(plan, v)} />
            </div>
            <Legend items={series.map((s) => ({ kind: s.kind, label: s.label }))} />
            <LineChart
              height={300}
              series={series}
              bands={bands}
              yFormat={gapFormat}
              zeroLine
              directLabels={false}
              xLabel="Lap"
              tipTitle={(x) => `Lap ${x} · P${real.positions[x - 1]}${isReal ? "" : ` real, P${mine.positions[x - 1]} yours`}`}
              ariaLabel={`Gap between ${d.code} and ${rival.code} on every lap, in the real race and with your call`}
            />
          </div>
        )}

        <div className="ri-card">
          <div className="title">What the replay assumes</div>
          <p className="caption" style={{ marginTop: 8 }}>
            It keeps {d.code}'s real lap times and changes only tyre wear and pit stops, using this race's own pace model. Rivals don't react, and traffic, overtaking difficulty and a slow stop aren't modelled, so a position gained on time would still have to be won on track.{" "}
            <a className="link" href={href(`race/${race.id}`, { a: d.code, b: rival?.code })}>See the real race →</a>
          </p>
        </div>
      </div>
    </div>
  );
}
