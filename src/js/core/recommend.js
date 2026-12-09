/**
 * Recommendation engine.
 *
 * Given the remaining weeks, which teams should each week hold to maximise the
 * chance of surviving the season? This is not "take the biggest favourite every
 * week" - that strands you in the middle of the year, where nothing is soft. It
 * is a whole-path optimisation under the no-repeat rule.
 *
 * League agnostic: the college pool takes two picks a week with no forgiveness,
 * the NFL pool takes one with a buy back covering the opening weeks. Both fall
 * out of picksPerWeek, buyBackWeeks and buyBacks.
 *
 * Pure and environment-free, so scripts/refresh-odds.mjs runs the same code
 * the browser does and can tell when the recommendation has moved.
 *
 * Three layers:
 *
 *   1. A beam search over the weeks finds the best complete path on the
 *      numbers as they stand. Exact search over the set of spent teams is
 *      infeasible, but the beam keeps the coupling between weeks that a greedy
 *      pass throws away, and the finalists are re-scored on the exact survival
 *      maths so buy backs are valued properly.
 *
 *   2. The frontier judges this week's choice under uncertainty. The best path
 *      commits to a December pick priced off today's ratings, and today's
 *      ratings will be wrong by an amount the calibration knows. Every legal
 *      team is played through a set of futures (core/scenarios.js): alone in
 *      a one-pick pool, or in a viable opening with a compatible partner in a
 *      multi-pick pool. In each future the rest of the season is re-planned
 *      around the opening, exactly, by assignment (core/assignment.js), and
 *      the candidate that survives most of those futures is the call. That
 *      values keeping options open, which a single path priced to the decimal
 *      cannot.
 *
 *   3. The call keeps a floor on this week's chance: the season is the goal,
 *      but not at the price of a week that is nearly a coin flip. Openings the
 *      futures cannot tell apart are ranked by that chance rather than by the
 *      last decimal of a sampled mean (core/equity.js). And when the pool asks
 *      for it (data/<league>/pool.json), the field's leverage weighs in:
 *      surviving alongside everyone else wins nothing. By default the field is
 *      only priced and reported.
 *
 * `buyBacks` here is what the plan may count on, which is not the same as what
 * the pool grants. A board never counts on one - searchRequestFor plans every
 * entry at zero, for the reasons written there - so the covered week, where the
 * season maths prices every opening alike and the call falls to the week alone,
 * is a property of this function rather than a state the board reaches. It is
 * kept because it is the honest answer for a caller that does hand a cushion in,
 * and the checks under scripts/ hand one in.
 */

import { survival } from "./survival.js";
import { assignPath, FORBIDDEN } from "./assignment.js";
import { scenarioSet } from "./scenarios.js";
import { DEFAULT_MODEL } from "./probability.js";
import {
  equityOverlay,
  rankOpenings,
  chooseCall,
  TIE_MARGIN,
  DEFAULT_FLOOR,
  COVERED_FLOOR,
  DEFAULT_MODE,
} from "./equity.js";
import { postseasonFor, FIELD_COUNT } from "./playoffs.js";

/** Beams carried between weeks. Higher = better paths, slower. */
const BEAM_WIDTH = 160;

/** Teams considered per slot per week, best win probability first. */
const CANDIDATE_WIDTH = 12;

/** Future weeks scanned when estimating what a beam has left. */
const LOOKAHEAD_POOL = 16;

/** Beams re-scored on the exact survival maths once the search has finished. */
const FINALISTS = 40;

/**
 * Candidates that get a lookahead each week. An order of magnitude wider than
 * the beam, so the cheap pre-rank cannot realistically drop a path the
 * expensive one would have kept.
 */
const SHORTLIST = 1200;

/**
 * Futures each candidate for this week is played through.
 *
 * 128, up from 32. The call is the highest mean survival across these futures
 * (rankOpenings in core/equity.js), so the number of them is the precision the
 * call is made at, and 32 was not enough of them to separate a close week:
 * measured on week 2 of the NFL board, the top opening led the second by
 * 0.80 parts in a thousand of season survival with a paired standard error of
 * 0.28 - a call made at under three sigma, which is a call that can change
 * because a future landed one way rather than because the football did. At 128
 * the same gap reads 0.89 against 0.12, better than seven. The robustness
 * share each candidate carries moves off thirty-seconds at the same time,
 * which is what made it worth 0.875 or 0.500 and nothing in between.
 *
 * The cost is linear and it is paid in a worker, off the tap: a cold board
 * builds in 307ms for the NFL pool and 591ms for the college one where 32 took
 * 149 and 204 (a phone is some multiple of that, and shows the plan it already
 * had while it waits). The budget is the 2500ms scripts/validate-recommend.mjs
 * holds buildBoard to, and a tap is never waiting on this - it is answered by
 * the exact assignment, which plays no futures at all (`quick`).
 */
const SCENARIO_COUNT = 128;

/** Strongest complete-path openings retained beside the team-complete set. */
const PATH_OPENINGS = 6;

/**
 * Finalists scored again on the bracket itself once the search is over, best
 * on the prices first, for a run that goes on into the playoffs. Each is a
 * bracket solved for the teams its path leaves (core/playoffs.js), so this is
 * what a playoff run costs a search beyond the prices.
 */
const EXACT_FINALISTS = 6;

/**
 * How many calls the coach makes for a week, as a multiple of the picks it has
 * to make there: one pick a week gets a first and a second choice, two picks a
 * week get four ranked. Enough that there is always a named fallback for every
 * slot the week has, and no more - a list longer than the week is deep stops
 * being advice and becomes the whole board over again.
 */
export const COACH_DEPTH = 2;

/**
 * A candidate counts as holding up in a future when it is within this share
 * of the best candidate's survival there.
 */
const ROBUST_MARGIN = 0.03;

/**
 * Which engine produced a plan, for the cache that keeps plans between launches
 * (storage.plans in config.js, signatureBase in core/plan.js).
 *
 * A plan is the output of this file and cannot describe the search that made
 * it, so a cached plan from an older engine is served as though the new one had
 * agreed with it - for as long as the board's inputs hold still, which between
 * two odds pulls is the best part of a day. That is not hypothetical: on
 * 2026-09-18 the coach's own ordering changed, the deploy went out, and a phone
 * went on calling the week for the team the previous ordering liked, through
 * every reload, because the plan behind the call had been worked out forty
 * seconds before the new code landed and nothing in its key said so.
 *
 * Two halves. The tuning constants are read here rather than restated, so a
 * change to any of them invalidates every stored plan on its own - the change
 * that caused the above was one of these numbers and nothing else. The leading
 * count is for everything that is code rather than a number: BUMP IT WHENEVER
 * THE SEARCH OR THE RANKING CHANGES SHAPE, the same ritual as CACHE in sw.js.
 *
 * Bumping storage.plans still works and is still there for a change to the
 * shape of what is stored, but it no longer has to carry this: it lives in
 * config.js, a file away from anything it is guarding, and a launch that took
 * the new config.js beside this file's older self - which is exactly what the
 * cache-first worker allows for a few seconds after a deploy - would write the
 * old engine's plan under the new key and poison it. A version the engine
 * carries itself cannot be paired with the wrong engine.
 */
export const ENGINE_VERSION = [
  // e2: the search stopped planning on buy backs (searchRequestFor), and an
  // opening got one spelling instead of whichever source reached it first
  // (judgeFrontier), which moves the coach's fallback order on a college week.
  // e3: a run that is over is planned from the week after its loss, played
  // weeks included (planScope), rather than from the week on the clock.
  // e4: a run into the playoffs prices every team for what it is worth in
  // January (core/playoffs.js), and plans the rounds as a bracket.
  // e5: a week carries its own number of picks (slotsOf - doubles can stop
  // part way through a run), the playoffs can start on a fresh slate
  // (freshTerminal), and the college playoff is a bracket of its own.
  "e5",
  DEFAULT_MODE,
  TIE_MARGIN,
  DEFAULT_FLOOR,
  COVERED_FLOOR,
  SCENARIO_COUNT,
  ROBUST_MARGIN,
  BEAM_WIDTH,
  CANDIDATE_WIDTH,
  FINALISTS,
  COACH_DEPTH,
  EXACT_FINALISTS,
  FIELD_COUNT,
].join(",");

/** Probabilities multiply, so we add logs and avoid underflow across 26 picks. */
const logp = (p) => Math.log(Math.max(p, 1e-9));

/** A run that stops before the playoffs: what it leaves is worth nothing extra. */
const NO_POSTSEASON = Object.freeze({
  active: false,
  post: null,
  prices: new Map(),
  base: 1,
  price: () => 0,
  approx: () => 1,
  exact: () => 1,
});

/** Every team spent once a path has been played: the burned set, and the path's. */
function usedBy(burned, path) {
  const used = new Set(burned);
  for (const teams of Object.values(path)) for (const team of teams ?? []) used.add(team);
  return used;
}

/**
 * How many picks a week of a request takes. A pool's count is the most it
 * takes; one that plays doubles for its opening weeks and singles after them
 * (picksFor in core/rules.js) sends each week's own as `slots`, and a caller
 * that sends none - the scripts' hand-built weeks - is held to the pool's.
 */
export function slotsOf(week, picksPerWeek) {
  return Number.isInteger(week?.slots) ? week.slots : picksPerWeek;
}

/** Whether a week still has a pick to make: an open slot, and a team to fill it. */
function hasChoice(week, burned, picksPerWeek) {
  const fixed = (week.fixed ?? []).filter(Boolean);
  if (fixed.length >= slotsOf(week, picksPerWeek)) return false;
  return openOptions(week, fixed).some((option) => !burned.has(option.team));
}

/**
 * The playoffs a regular-season search plans towards (core/playoffs.js): the
 * bracket solved for what is spent already, each team's price for spending it
 * before then, and the bracket itself for scoring the paths that come out.
 */
function seasonTerminal(
  spec,
  { burned, picksPerWeek = 2, model = DEFAULT_MODEL, objective = "win" },
  from,
) {
  const post = postseasonFor(spec, { model, objective, picksPerWeek, fixed: {}, from });
  if (!post) return NO_POSTSEASON;
  const prices = post.prices(burned);
  const base = post.value(burned);
  return {
    active: true,
    post,
    prices,
    base,
    price: (team) => prices.get(team) ?? 0,
    approx: (used) => post.approx(burned, used),
    exact: (used) => post.value(used),
  };
}

/**
 * The playoffs for a run that starts them on a fresh slate: nothing the
 * regular season spends is gone for them, so spending a team now costs
 * January nothing, and what the bracket is worth is fixed by the rounds' own
 * locks. Cheap enough for a preview as well - one bracket, solved once.
 */
function freshTerminal(
  spec,
  { picksPerWeek = 2, model = DEFAULT_MODEL, objective = "win" },
  playoffBurned,
  from,
) {
  const post = postseasonFor(spec, { model, objective, picksPerWeek, fixed: {}, from });
  if (!post) return NO_POSTSEASON;
  const value = post.value(playoffBurned);
  return {
    active: true,
    post,
    prices: new Map(),
    base: value,
    price: () => 0,
    approx: () => value,
    exact: () => value,
  };
}

/**
 * The same, read off prices a full search has already worked out - for a
 * preview, which answers a tap and has no time to solve a bracket. Without
 * them the preview plans as if the season stopped at the regular season, and
 * the rehearsal behind it puts that right a beat later.
 */
function pricedTerminal(given) {
  if (!given?.prices || typeof given.prices !== "object") return NO_POSTSEASON;
  const prices = new Map(
    Object.entries(given.prices).filter(([, value]) => Number.isFinite(value)),
  );
  const base = Number.isFinite(given.base) ? given.base : 1;
  const approx = (used) => {
    let cost = 0;
    for (const team of used) cost += prices.get(team) ?? 0;
    return base * Math.exp(-cost);
  };
  return {
    active: true,
    post: null,
    prices,
    base,
    price: (team) => prices.get(team) ?? 0,
    approx,
    exact: approx,
  };
}

/**
 * The playoff rounds a plan reaches, as the board shows a round nobody knows
 * the games of yet: who the coach would most likely take there and how often,
 * and the chance the round holds given the run got that far. Those chances
 * multiply to the bracket's value.
 *
 * The team named for a round is the likeliest one the rounds before it have
 * not already named. Taken round by round on its own, the likeliest pick can
 * be the same team twice - the Bills are the coach's wild card pick in some
 * brackets and its divisional pick in the others - and a line that spends a
 * team twice is the one thing the pool forbids, so the board would show it
 * that way and then refuse it. `taken` holds the teams already on the line.
 */
function projectedRounds(rounds, taken = new Set()) {
  const out = {};
  const named = new Set(taken);
  for (const round of rounds) {
    const pick = round.picks.find((entry) => !named.has(entry.team)) ?? null;
    if (pick) named.add(pick.team);
    out[round.week] = {
      round: round.round,
      team: pick?.team ?? null,
      share: pick?.share ?? 0,
      winProb: round.winProb,
      reach: round.reach,
      picks: round.picks.slice(0, 3),
    };
  }
  return out;
}

/**
 * The plan once the regular season has nothing left to decide: the bracket,
 * played round by round (core/playoffs.js).
 *
 * The round being picked, once its games are posted, is called the way every
 * other week is (chooseCall in core/equity.js): the best chance of coming
 * through the rest of the bracket, among the picks at least `floor` likely to
 * hold this week. The rounds after it are the coach's likeliest picks there,
 * played on from that call. A round with no team left to take - both Super
 * Bowl sides spent - is a round the run cannot get through, and says so.
 */
function bracketPlan({
  weeks,
  burned,
  picksPerWeek = 2,
  model = DEFAULT_MODEL,
  objective = "win",
  pool = null,
  postseason,
}) {
  const empty = { picks: {}, pathProbability: 0, shortfalls: [], frontier: null, ranked: {} };
  const fixedOf = (week) => (week.fixed ?? []).filter(Boolean);
  const fixed = {};
  for (const week of weeks) if (week.round) fixed[week.week] = fixedOf(week);
  const from = weeks[0]?.week ?? postseason.currentWeek;
  let post = postseasonFor(postseason, { model, objective, picksPerWeek, fixed, from });
  if (!post) return empty;

  const picks = {};
  const ranked = {};
  // A regular week left in the plan has nothing to decide, so it holds its locks.
  for (const week of weeks) if (!week.round) picks[week.week] = fixedOf(week);

  // The first round still to pick, when its games are up and the bracket is
  // set: every pick it can take, valued through the rest of the bracket.
  let rounds = post.project(burned);
  // The round being picked: the first the run has a pick to make in. One
  // played out unpicked is behind it, however recently.
  const first = rounds.find((round) => !round.passed);
  const posted = first && weeks.find((week) => week.week === first.week && week.options.length);
  const choices = posted ? post.rank(burned) : null;
  if (posted && choices?.length) {
    const optionOf = (team) => posted.options.find((option) => option.team === team);
    const candidates = choices.map((choice) => ({
      teams: choice.teams,
      weekWinProb: choice.teams.reduce(
        (product, team) => product * (optionOf(team)?.winProb ?? choice.chance),
        1,
      ),
      scenarioMean: choice.value,
      season: choice.value,
    }));
    const call = chooseCall(candidates, {
      mode: "safest",
      floor: Number.isFinite(pool?.floor) ? pool.floor : DEFAULT_FLOOR,
    });
    const order = [call, ...rankOpenings(candidates.filter((candidate) => candidate !== call))];
    const held = fixedOf(posted);
    picks[first.week] = [...held, ...call.teams.filter((team) => !held.includes(team))];
    const list = [];
    for (const candidate of order) {
      for (const team of candidate.teams) {
        if (!held.includes(team) && !list.includes(team)) list.push(team);
      }
    }
    const need = slotsOf(posted, picksPerWeek) - held.length;
    if (need > 0 && list.length) ranked[first.week] = list.slice(0, need * COACH_DEPTH);
    // The floor can call something the bracket alone would not. The rounds
    // after are then played on from the call that was made.
    if (!sameSet(call.teams, choices[0].teams)) {
      post = postseasonFor(postseason, {
        model,
        objective,
        picksPerWeek,
        fixed: { ...fixed, [first.week]: picks[first.week] },
        from,
      });
      rounds = post.project(burned);
    }
  } else if (posted && choices === null) {
    // The round is up but the bracket is not yet one fact - the feed has five
    // of the six wild card games, say, so the seeds are still a guess. The
    // coach's likeliest picks there are still the best answer it has, and
    // they are teams with a game.
    const held = fixedOf(posted);
    const playing = first.picks
      .map((entry) => entry.team)
      .filter((team) => posted.options.some((option) => option.team === team));
    const open = playing.filter((team) => !held.includes(team));
    const need = slotsOf(posted, picksPerWeek) - held.length;
    picks[first.week] = [...held, ...open.slice(0, Math.max(0, need))];
    if (need > 0 && open.length) ranked[first.week] = open.slice(0, need * COACH_DEPTH);
  }

  const projected = projectedRounds(
    rounds.filter((round) => round.week !== first?.week || !posted),
    new Set(Object.values(picks).flat()),
  );
  // A posted round with nothing the coach would take in it is no projection:
  // the picks the bracket could make there are all spent.
  const dead = deadEndsOf(rounds);
  if (posted && !(picks[first.week] ?? []).length && !dead.includes(first.week)) {
    dead.push(first.week);
  }
  // A regular week left in the plan with an open slot and nothing to fill it
  // is short by nature, as the search would have reported it.
  // So is a round played out with nothing locked in it: the pick was never
  // made, and the run is carried through it the way a missed week is.
  const shortfalls = [
    ...weeks
      .filter((week) => !week.round && fixedOf(week).length < slotsOf(week, picksPerWeek))
      .map((week) => week.week),
    ...rounds.filter((round) => round.passed).map((round) => round.week),
  ];
  return {
    picks,
    pathProbability: rounds.reduce((product, round) => product * round.winProb, 1),
    shortfalls,
    deadEnds: deadEndsOf(rounds),
    frontier: null,
    ranked,
    projected,
    postseason: { value: post.value(burned), prices: {}, base: post.value(burned) },
  };
}

/**
 * The rounds a run reaches with no team left to take: both sides of the Super
 * Bowl spent, say. Not short by nature, the way a week down to one game is -
 * the pool has no pick to give, and the run ends there. The board prices them
 * at nothing (core/plan.js), as the bracket does.
 */
function deadEndsOf(rounds) {
  return rounds
    .filter((round) => round.reach > 0 && round.picks.length === 0 && !round.passed)
    .map((round) => round.week);
}

/**
 * @param {object} args
 * @param {Array} args.weeks  [{week, options:[{team,winProb,...}], fixed:[teamOrNull,teamOrNull]}]
 * @param {Set<string>} args.burned Teams already spent and unavailable.
 * @param {number} args.picksPerWeek
 * @param {number[]} args.buyBackWeeks Weeks where a loss is forgiven.
 * @param {number} args.buyBacks How many losses the pool forgives in total.
 * @param {object|null} [args.seed] A path to compete as a finalist.
 * @param {object} [args.model] The probability model, for the futures.
 * @param {number} [args.scenarios] How many futures to play; 0 skips the frontier.
 * @param {"win"|"lose"} [args.objective] What a pick has to do. Every winProb
 *   handed in is already the chance the pick carries its week, so this is only
 *   for the futures, which price spreads of their own (core/scenarios.js).
 * @param {boolean} [args.quick] The exact assignment alone, no beam and no
 *   frontier: a millisecond's answer for a preview, where the full search's
 *   hundred would be felt on every tap. The beam still runs if the assignment
 *   has no legal answer.
 * @param {object|null} [args.pool] data/<league>/pool.json, when kept. The
 *   frontier prices leverage against the field it names, or against one
 *   implied from the lines (core/equity.js), and calls the week by its mode.
 * @param {number} [args.poolBuyBacks] The buy backs the pool grants everyone,
 *   for the field's own cushion; `buyBacks` is what this entry has left.
 * @returns {{picks:Object<number,string[]>, pathProbability:number, shortfalls:number[],
 *            frontier:object|null, ranked:Object<number,string[]>}} `ranked` is
 *   the coach's calls for each week, best first and COACH_DEPTH times as many
 *   as the week needs (see rankCalls). Empty for a quick answer.
 */
export function recommendPath({
  postseason = null,
  postseasonPrices = null,
  playoffBurned = null,
  ...args
}) {
  if (!postseason) return searchSeason(args, NO_POSTSEASON);

  // A playoff round can only be planned as the bracket it is. Once no regular
  // week has a choice left in it, the bracket is the whole of the plan - with
  // the teams the playoffs have spent, which on a fresh slate are only their
  // own (searchRequestFor).
  const regular = args.weeks.filter((week) => !week.round);
  const choosing = regular.some((week) => hasChoice(week, args.burned, args.picksPerWeek ?? 2));
  if (!choosing) return bracketPlan({ ...args, burned: playoffBurned ?? args.burned, postseason });

  // Otherwise the regular season is searched as it always was, with what each
  // team would be worth in January as the price of spending it now, and the
  // rounds the plan reaches are the bracket played with what the path leaves.
  // On a fresh slate nothing the regular season spends reaches January, so
  // nothing is priced and the bracket is played with the playoffs' own.
  const from = regular[0]?.week ?? postseason.currentWeek;
  const terminal = playoffBurned
    ? freshTerminal(postseason, args, playoffBurned, from)
    : args.quick
      ? pricedTerminal(postseasonPrices)
      : seasonTerminal(postseason, args, from);
  const found = searchSeason({ ...args, weeks: regular }, terminal);
  if (!terminal.post || !found.picks) return found;
  const used = playoffBurned ?? usedBy(args.burned, found.picks);
  const rounds = terminal.post.project(used);
  return {
    ...found,
    projected: projectedRounds(rounds, used),
    deadEnds: deadEndsOf(rounds),
    postseason: {
      value: terminal.exact(used),
      prices: Object.fromEntries(terminal.prices),
      base: terminal.base,
    },
  };
}

/**
 * The search over a run of weeks, with what the run leaves for the playoffs
 * (`terminal`) priced in. Without a postseason the terminal is worth one and
 * costs nothing, and this is the search as it was.
 */
function searchSeason(
  {
    weeks,
    burned,
    picksPerWeek = 2,
    buyBackWeeks = [],
    buyBacks = 0,
    seed = null,
    model = DEFAULT_MODEL,
    scenarios = SCENARIO_COUNT,
    quick = false,
    objective = "win",
    pool = null,
    poolBuyBacks = buyBacks,
  },
  terminal,
) {
  const forgiving = new Set(buyBacks > 0 ? buyBackWeeks : []);
  /** A pick's weight: its week, less what spending the team costs January. */
  const priced = (team, lp) => lp - terminal.price(team);
  /** A finished path's survival, the playoffs it leaves included. */
  const valueOf = (path, { exactly = false } = {}) => {
    const regular = survivalOfPath({ weeks, path, buyBackWeeks, buyBacks });
    if (!terminal.active || regular === 0) return regular;
    const used = usedBy(burned, path);
    return regular * (exactly ? terminal.exact(used) : terminal.approx(used));
  };

  // The beam has to prune long before it knows how a path ends, and the score
  // it prunes on cannot express "a loss here is forgiven" - that is a property
  // of the whole path, not of one week. So the search is run more than once at
  // different levels of forgiveness, and every finalist from every pass is then
  // compared on the real survival maths.
  //
  // 0 discounts nothing (the college pool, one pass). 1 treats a forgiving week
  // as free, which finds the paths that spend a weak team early to keep a
  // strong one for later. The share in between is what one buy back spread over
  // its weeks is actually worth. The exact re-score at the end decides.
  const credits = forgiving.size === 0 ? [0] : ladder(Math.min(1, buyBacks / forgiving.size));

  const finalists = [];
  for (const credit of credits) {
    if (!quick) finalists.push(...search(credit).slice(0, FINALISTS));
    // The same problem with the coupling between weeks dropped is an
    // assignment, solved exactly in a millisecond (core/assignment.js). When
    // its answer breaks no rule - it never takes a spent team, and only the
    // two-sides-of-one-game rule is outside it - it is a finalist too, and
    // the exact re-score below decides between it and the beam's own. A quick
    // answer is this finalist alone.
    const exact = assignedFinalist(credit);
    if (exact) finalists.push(exact);
  }
  // Nothing legal from the assignment at any level, so the beam has to run
  // after all: quick was a preference, not a promise of a worse answer.
  if (quick && finalists.length === 0) {
    for (const credit of credits) finalists.push(...search(credit).slice(0, FINALISTS));
  }

  // The path already on the board competes on equal terms, so the
  // recommendation can never come back worse than what you already have.
  if (seed) {
    const seeded = scorePath({ weeks, burned, path: seed, picksPerWeek });
    if (seeded) finalists.push(seeded);
  }

  if (finalists.length === 0) {
    return { picks: {}, pathProbability: 0, shortfalls: [], frontier: null, ranked: {} };
  }

  for (const beam of finalists) beam.survival = valueOf(beam.picks);
  finalists.sort((a, b) => b.survival - a.survival);
  // What a path leaves for the playoffs is priced team by team while the
  // search runs, and a price is a first-order reading: spending two teams that
  // could each cover the Super Bowl costs more than the two prices say. So the
  // leaders are scored again on the bracket itself, the way buy backs are.
  if (terminal.active && !quick) {
    const leaders = finalists.slice(0, EXACT_FINALISTS);
    for (const beam of leaders) beam.survival = valueOf(beam.picks, { exactly: true });
    leaders.sort((a, b) => b.survival - a.survival);
    finalists.splice(0, leaders.length, ...leaders);
  }
  let best = finalists[0];

  // This week's call, judged across futures rather than on one path.
  const frontier =
    scenarios > 0 && !quick
      ? judgeFrontier({
          weeks,
          burned,
          picksPerWeek,
          buyBackWeeks,
          buyBacks,
          finalists,
          model,
          scenarios,
          objective,
          pool,
          poolBuyBacks,
          terminal,
        })
      : null;

  // The path shown is the best path that starts the way the frontier says.
  // Usually that is the best path outright. When the futures prefer another
  // opening, the frontier's own best path through it - the better of the
  // beam's finalist and the exact assignment - is what is shown, and failing
  // both the beam is run again with the opening fixed.
  if (frontier?.chosen) {
    const opening = frontier.chosen.teams;
    const through = frontier.chosen.path
      ? {
          picks: frontier.chosen.path,
          survival: frontier.chosen.season,
          // A week holding fewer picks than the pool asks for is short by
          // nature - one fixture left, say - and reports itself so, exactly
          // as the beam's own paths do.
          shortfalls: weeks
            .filter(
              (week) =>
                (frontier.chosen.path[week.week] ?? []).length < slotsOf(week, picksPerWeek),
            )
            .map((week) => week.week),
        }
      : (finalists.find((beam) => sameSet(beam.picks[weeks[0].week] ?? [], opening)) ??
        pathThrough(opening));
    if (
      through &&
      (through.survival > best.survival || !sameSet(opening, best.picks[weeks[0].week] ?? []))
    ) {
      best = through;
    }
  }

  return {
    picks: best.picks,
    // The path the frontier chose may have been scored on the prices; the
    // number it goes out with is the bracket's own.
    pathProbability:
      terminal.active && !quick ? valueOf(best.picks, { exactly: true }) : best.survival,
    shortfalls: best.shortfalls,
    frontier: frontier ? { ...frontier, chosen: { teams: frontier.chosen.teams } } : null,
    // A preview is answering a tap and gets the path alone; the coach's ranked
    // board belongs to the committed plan, which is what the board shows it
    // from (core/plan.js).
    ranked: quick ? {} : rankCalls(best.picks, frontier),
  };

  /**
   * The coach's calls for every week, best first and COACH_DEPTH times as many
   * as the week needs: the path's own pick or picks, then the fallbacks behind
   * them.
   *
   * A fallback is not "the next biggest favourite this week". It is what the
   * whole rest of the season does when the calls already ranked for that week
   * are off the table, which is the only reading of second choice a survivor
   * pool has: the team you would take instead, given everything you would then
   * spend the other weeks on. So each rank is a re-plan (nextBest), and the
   * week on the clock skips it - the frontier has already ranked that week's
   * openings across the futures, which is a better answer than a re-plan on
   * today's numbers alone.
   *
   * Weeks whose slots are all locked get nothing: there is no call left to
   * make, and the fallback for a decision already committed to is not advice.
   */
  function rankCalls(path, judged) {
    const board = {};
    for (const week of weeks) {
      const fixed = (week.fixed ?? []).filter(Boolean);
      if (slotsOf(week, picksPerWeek) - fixed.length <= 0) continue;
      const list = (path[week.week] ?? []).filter((team) => !fixed.includes(team));
      // Twice what the coach actually calls for the week, which is what the
      // week needs except where the fixtures are short of it: a week down to
      // one game left is one call, and one call gets one fallback. A week the
      // path could not fill at all gets nothing - a fallback stands behind a
      // call, and with no call there is nothing for it to stand behind.
      if (list.length === 0) continue;
      const depth = list.length * COACH_DEPTH;

      if (judged?.week === week.week) {
        for (const candidate of judged.candidates ?? []) {
          for (const team of candidate.teams) {
            if (fixed.includes(team)) continue;
            if (list.length < depth && !list.includes(team)) list.push(team);
          }
        }
      }

      while (list.length < depth) {
        const found = nextBest(week, fixed, list);
        if (found.length === 0) break;
        list.push(...found);
      }
      if (list.length > 0) board[week.week] = list.slice(0, depth);
    }
    return board;
  }

  /**
   * What a week takes when the calls already ranked for it are barred: the
   * remaining season re-planned around that by exact assignment, at each level
   * of forgiveness, and judged on the same survival maths the path itself was
   * chosen on. Barred in that week only - a team ruled out of week 5 is still
   * the best thing week 9 has.
   *
   * A week with no complete re-plan behind it - late in a season the teams
   * cannot cover - falls back to its own best remaining line, which is still
   * the honest next call even where the path cannot be finished.
   */
  function nextBest(week, fixed, taken) {
    const barred = new Set(taken);
    let found = null;
    for (const credit of credits) {
      const effective = (at, p) => (forgiving.has(at) ? 1 - (1 - p) * (1 - credit) : p);
      const assigned = assignPath({
        weeks,
        burned,
        picksPerWeek,
        weightOf: (at, team, winProb) =>
          at === week.week && barred.has(team)
            ? FORBIDDEN
            : priced(team, logp(effective(at, winProb))),
      });
      if (!assigned.complete || !conflictFree(weeks, assigned.picks)) continue;
      const survived = valueOf(assigned.picks);
      if (!found || survived > found.survival)
        found = { survival: survived, picks: assigned.picks };
    }
    const teams = (found?.picks[week.week] ?? []).filter(
      (team) => !fixed.includes(team) && !barred.has(team),
    );
    if (teams.length > 0) return teams;

    const spare = openOptions(week, fixed).find(
      (option) => !burned.has(option.team) && !barred.has(option.team),
    );
    return spare ? [spare.team] : [];
  }

  /**
   * The exact best path with the coupling dropped, at one level of
   * forgiveness, or null when it takes both sides of a game somewhere or
   * leaves a slot unfilled.
   */
  function assignedFinalist(credit) {
    const effective = (week, p) => (forgiving.has(week) ? 1 - (1 - p) * (1 - credit) : p);
    const assigned = assignPath({
      weeks,
      burned,
      picksPerWeek,
      weightOf: (week, team, winProb) => priced(team, logp(effective(week, winProb))),
    });
    if (!assigned.complete || !conflictFree(weeks, assigned.picks)) return null;
    return {
      used: usedBy(burned, assigned.picks),
      score: assigned.value,
      picks: assigned.picks,
      shortfalls: [],
    };
  }

  /** The best complete path that opens with these teams, by a second beam. */
  function pathThrough(teams) {
    const [first, ...rest] = weeks;
    const slots = [...(first.fixed ?? [])];
    const open = teams.filter((team) => !slots.includes(team));
    for (let index = 0; index < slots.length && open.length; index += 1) {
      if (!slots[index]) slots[index] = open.shift();
    }
    while (open.length) slots.push(open.shift());
    const fixed = [{ ...first, fixed: slots }, ...rest];
    const found = searchSeason(
      {
        weeks: fixed,
        burned,
        picksPerWeek,
        buyBackWeeks,
        buyBacks,
        model,
        scenarios: 0,
      },
      terminal,
    );
    if (!found.picks[first.week]) return null;
    return { picks: found.picks, survival: found.pathProbability, shortfalls: found.shortfalls };
  }

  /** One beam search, scoring forgiving weeks at the given discount. */
  function search(credit) {
    const effective = (week, p) => (forgiving.has(week) ? 1 - (1 - p) * (1 - credit) : p);
    // Ranking beams on score alone is myopically greedy: a path that spends its
    // best teams early looks best right up until the late weeks it has ruined.
    // Each beam is ranked on score PLUS an optimistic estimate of what it has
    // left, so paths are compared over the whole season.
    const pools = weeks.map((week) =>
      week.options
        .map((option) => ({
          team: option.team,
          lp: priced(option.team, logp(effective(week.week, option.winProb))),
        }))
        .sort((a, b) => b.lp - a.lp)
        .slice(0, LOOKAHEAD_POOL),
    );

    // Each later week takes the best teams it has left, and a team taken by
    // one week is reserved from the ones after it. Still optimistic - the
    // earlier week gets first call on a team two weeks both want - but a
    // team is never counted twice, which is what made the old estimate value
    // a saved star as if it could play every remaining Saturday.
    const estimateRemaining = (used, fromIndex) => {
      const reserved = new Set();
      let total = 0;
      for (let i = fromIndex; i < pools.length; i += 1) {
        const wants = slotsOf(weeks[i], picksPerWeek);
        let taken = 0;
        for (const entry of pools[i]) {
          if (used.has(entry.team) || reserved.has(entry.team)) continue;
          reserved.add(entry.team);
          total += entry.lp;
          taken += 1;
          if (taken === wants) break;
        }
      }
      return total;
    };

    let beams = [{ used: new Set(burned), score: 0, picks: {}, shortfalls: [] }];

    for (const [index, week] of weeks.entries()) {
      const fixed = (week.fixed ?? []).filter(Boolean);
      const need = slotsOf(week, picksPerWeek) - fixed.length;

      const lp = (winProb) => logp(effective(week.week, winProb));
      /** What taking a team here scores: the week, less what it costs January. */
      const take = (option) => priced(option.team, lp(option.winProb));

      // Fixed picks still score, so totals stay comparable between beams.
      const fixedScore = fixed.reduce((sum, team) => {
        const option = week.options.find((o) => o.team === team);
        return sum + lp(option?.winProb ?? 0.5);
      }, 0);

      // Best first by what a pick scores, which is its chance until a playoff
      // run puts a price on the team: a strong team worth more in January than
      // this week is not one of the first twelve the week should look at.
      const ranked = terminal.active
        ? openOptions(week, fixed).sort((a, b) => take(b) - take(a))
        : openOptions(week, fixed);

      // A two-pick week expands every beam into ~66 candidates, so this list
      // runs to ten thousand entries. They are proposals, not beams: just the
      // parent, the teams taken and the running score. Copying the spent-team
      // set for each one was the single most expensive thing the search did,
      // and all but a handful of those copies were thrown away unread.
      const next = [];

      for (const beam of beams) {
        const available = ranked
          .filter((option) => !beam.used.has(option.team))
          .slice(0, CANDIDATE_WIDTH);

        if (need <= 0 || available.length === 0) {
          next.push(propose(beam, fixed, fixedScore, available.length < need));
          continue;
        }

        if (need === 1) {
          for (const option of available) {
            next.push(propose(beam, [...fixed, option.team], fixedScore + take(option)));
          }
          continue;
        }

        if (available.length === 1) {
          const only = available[0];
          next.push(propose(beam, [...fixed, only.team], fixedScore + take(only), true));
          continue;
        }

        // The same rule between two open slots: one game cannot fill both of
        // them. When that pairing is all the week has left - one fixture still
        // to play, both slots open - the week takes one pick rather than a
        // guaranteed loss alongside it, and reports itself short.
        let paired = false;
        for (let i = 0; i < available.length; i += 1) {
          for (let j = i + 1; j < available.length; j += 1) {
            const a = available[i];
            const b = available[j];
            if (a.opponent === b.team) continue;
            paired = true;
            next.push(propose(beam, [...fixed, a.team, b.team], fixedScore + take(a) + take(b)));
          }
        }

        if (!paired) {
          // Sorted best first, so this is the better side of the one game left.
          const top = available[0];
          next.push(propose(beam, [...fixed, top.team], fixedScore + take(top), true));
        }
      }

      // The lookahead is the other expensive part: it walks every remaining
      // week for every candidate it is given. Score alone is a cheap and
      // well-correlated ordering, so the field is cut on that first and only
      // the shortlist pays for a set copy and a lookahead. The shortlist is an
      // order of magnitude wider than the beam that survives it.
      if (next.length > SHORTLIST) {
        next.sort((a, b) => b.score - a.score);
        next.length = SHORTLIST;
      }

      // Rank on score + lookahead, but keep `score` as the true path score.
      const scored = next.map((proposal) => {
        const beam = materialise(proposal, week.week);
        beam.rank = beam.score + estimateRemaining(beam.used, index + 1);
        return beam;
      });
      scored.sort((a, b) => b.rank - a.rank);

      // Two beams holding the same spent set are interchangeable from here on;
      // keeping both just crowds out genuinely different paths.
      const seen = new Set();
      beams = [];
      for (const beam of scored) {
        const signature = [...beam.used].sort().join("|");
        if (seen.has(signature)) continue;
        seen.add(signature);
        beams.push(beam);
        if (beams.length === BEAM_WIDTH) break;
      }
      if (beams.length === 0) break;
    }

    return beams;
  }
}

/**
 * The teams a week's open slots can choose from, best first. Both sides of one
 * game cannot both come through it, so a team playing one this week already
 * holds is no candidate: it would spend a slot on a certain loss.
 */
function openOptions(week, fixed) {
  const fixedOpponents = new Set(
    fixed.flatMap((team) => {
      const option = week.options.find((o) => o.team === team);
      return option ? [option.opponent] : [];
    }),
  );
  return [...week.options]
    .filter((option) => !fixed.includes(option.team) && !fixedOpponents.has(option.team))
    .sort((a, b) => b.winProb - a.winProb);
}

/**
 * This week's choice, judged across futures.
 *
 * Every legal team belongs to at least one candidate. In a one-pick pool that
 * candidate is simply the team. A multi-pick week is combinatorial, so it does
 * not brute-force every possible pair: it keeps the openings from the best
 * complete paths, then anchors one viable opening on every legal team and
 * fills its other slot(s) with the strongest compatible choices. That makes
 * the frontier team-complete without turning a college week into thousands of
 * candidate pairs.
 *
 * Each candidate is played through the same set of futures: the rest of the
 * season is re-planned around it by exact assignment on the future's numbers,
 * and the whole path is scored on the exact survival maths. What comes back
 * per candidate is its survival in every future, and from that its mean, its
 * downside, and how often it was within a whisker of the best. The pool's
 * field is then laid over the candidates and the mode makes the call
 * (core/equity.js): the best mean above the floor - or the best equity, when
 * the pool asks - with the best chance this week deciding between openings the
 * futures cannot separate, and the floor dropping in a week a buy back covers.
 *
 * @returns {object|null} Null when this week has nothing open to decide.
 */
function judgeFrontier({
  weeks,
  burned,
  picksPerWeek,
  buyBackWeeks,
  buyBacks,
  finalists,
  model,
  scenarios,
  objective = "win",
  pool = null,
  poolBuyBacks = buyBacks,
  terminal = NO_POSTSEASON,
}) {
  const [first, ...rest] = weeks;
  if (!first) return null;
  // What a future's path leaves for the playoffs, read off the prices: a
  // hundred and twenty-eight futures for every opening is far too many
  // brackets to solve, and every opening meets the same prices.
  const leaves = (path) => (terminal.active ? terminal.approx(usedBy(burned, path)) : 1);
  const fixed = (first.fixed ?? []).filter(Boolean);
  const need = slotsOf(first, picksPerWeek) - fixed.length;
  if (need <= 0) return null;

  const ranked = openOptions(first, fixed).filter((option) => !burned.has(option.team));
  if (ranked.length === 0) return null;

  // Openings, distinct. If only one slot is open, every legal team is the
  // complete choice. With multiple open slots, keep the strongest complete
  // paths and also build a viable opening around every legal team. The latter
  // is O(teams), rather than the O(teams^slots) cartesian product.
  // `ranked` is a total order over this week's teams - strongest first, and
  // stable under a tie - so it is also the one spelling an opening is allowed
  // to have. The key already ignores order, so a pair is judged once however it
  // arrives; what it is *called* was whatever the first source to reach it
  // happened to list, and there are two sources below with no reason to agree.
  // A finalist carries its own week's order; the anchor sweep carries rank
  // order. On the college board that returned the same pair as "Texas
  // Tech+Arkansas" from buildBoard's search and "Arkansas+Texas Tech" from a
  // bare recommendForBoard over the same board - identical maths, identical
  // mean to the last digit, different label.
  //
  // Not just a check that cannot hold (scripts/validate-recommend.mjs).
  // rankCalls walks candidate.teams in order when it builds the coach's
  // fallback list, so the spelling decides which partner the board offers next,
  // and strongest-first is the order that list wants anyway.
  const rankOf = new Map(ranked.map((option, index) => [option.team, index]));
  const byRank = (a, b) =>
    (rankOf.get(a) ?? Number.MAX_SAFE_INTEGER) - (rankOf.get(b) ?? Number.MAX_SAFE_INTEGER) ||
    (a < b ? -1 : a > b ? 1 : 0);
  const candidates = [];
  const seenKey = new Set();
  const consider = (teams) => {
    const open = teams.filter((team) => !fixed.includes(team));
    if (open.length === 0) return;
    const key = [...open].sort().join("|");
    if (seenKey.has(key)) return;
    seenKey.add(key);
    // A team a finalist names that `ranked` does not hold - burned since, or
    // its game already final - sorts last by name rather than by nothing.
    candidates.push([...open].sort(byRank));
  };
  if (need === 1) {
    for (const option of ranked) consider([option.team]);
  } else {
    for (const beam of finalists) {
      if (candidates.length >= PATH_OPENINGS) break;
      consider(beam.picks[first.week] ?? []);
    }

    // Every team gets a fair hearing. Anchor it, then fill the other slots with
    // the strongest teams that neither duplicate it nor play the other side of
    // any game already in the opening.
    for (const anchor of ranked) {
      const opening = [anchor];
      for (const option of ranked) {
        if (opening.some((taken) => taken.team === option.team)) continue;
        if (
          opening.some((taken) => taken.opponent === option.team || option.opponent === taken.team)
        ) {
          continue;
        }
        opening.push(option);
        if (opening.length === need) break;
      }
      consider(opening.map((option) => option.team));
    }
  }
  if (candidates.length === 0) return null;

  const forgiving = new Set(buyBacks > 0 ? buyBackWeeks : []);
  const optionOf = (week, team) => week.options.find((option) => option.team === team);
  const weeklyProb = (teams) =>
    [...fixed, ...teams].reduce(
      (product, team) => product * (optionOf(first, team)?.winProb ?? 0.5),
      1,
    );

  // Every candidate is judged on the same futures. A week's distance from
  // this one is what the futures draw on; the board sets it, and a caller
  // that has not is read as one week per week.
  const ahead = rest.map((week, index) => ({
    ...week,
    options: week.options.map((option) => ({
      ...option,
      weeksAhead: option.weeksAhead ?? index + 1,
    })),
  }));
  // The futures re-price a drawn spread, so they need to know which side of it
  // this pool is on (see core/scenarios.js).
  const futures = scenarioSet({ weeks: ahead, model, count: scenarios, objective });

  const judged = candidates.map((teams) => {
    const opening = [...fixed, ...teams];
    const spent = new Set([...burned, ...opening]);
    const openingProb = weeklyProb(teams);
    const weekly = continuationWeights({
      currentWeek: first.week,
      openingProb,
      weeks: rest,
      forgiving,
      buyBacks,
    });
    const weightOf = terminal.active
      ? (week, team, winProb) => weekly(week, team, winProb) - terminal.price(team)
      : weekly;

    const survivals = futures.map((future) => {
      const continuation = assignPath({ weeks: future, burned: spent, picksPerWeek, weightOf });
      if (!continuation.complete || !conflictFree(future, continuation.picks)) return 0;
      const path = { ...continuation.picks, [first.week]: opening };
      return (
        survivalOfPath({ weeks: [first, ...future], path, buyBackWeeks, buyBacks }) * leaves(path)
      );
    });

    // The point-estimate path through this opening, for the number the strip
    // shows: the better of the best finalist that opens this way and the
    // exact assignment of the rest around it. The beam's finalists are the
    // paths that survived a search for the best opening, so the ones through
    // another opening can be poor company; the assignment is not.
    const finalist = finalists.find((beam) => sameSet(beam.picks[first.week] ?? [], opening));
    let season = finalist?.survival ?? 0;
    let path = finalist?.picks ?? null;
    const continuation = assignPath({ weeks: rest, burned: spent, picksPerWeek, weightOf });
    if (continuation.complete && conflictFree(rest, continuation.picks)) {
      const assigned = { ...continuation.picks, [first.week]: opening };
      const assignedSurvival =
        survivalOfPath({ weeks, path: assigned, buyBackWeeks, buyBacks }) * leaves(assigned);
      if (assignedSurvival > season) {
        season = assignedSurvival;
        path = assigned;
      }
    }

    return {
      // Fixed teams are part of the opening too. This matters for a college
      // preview: one picked team is fixed while every possible partner is
      // simulated, and the UI must be able to find the exact pair being shown.
      teams: [...opening],
      path,
      weekWinProb: openingProb,
      season,
      scenarioMean: mean(survivals),
      scenarioLow: quantile(survivals, 0.2),
      survivals,
    };
  });

  // Robustness: in what share of the futures was each candidate within a
  // whisker of that future's best?
  for (let index = 0; index < futures.length; index += 1) {
    const top = Math.max(...judged.map((candidate) => candidate.survivals[index]));
    for (const candidate of judged) {
      candidate.robust =
        (candidate.robust ?? 0) + (candidate.survivals[index] >= top * (1 - ROBUST_MARGIN) ? 1 : 0);
    }
  }

  // The pool's field over each opening - its leverage, and survival across
  // the futures times that as equity - and the mode's call among them. A week
  // is covered when it is forgiving and this entry still holds a buy back; the
  // field's own cushion is what the pool grants everyone.
  const covered = forgiving.has(first.week) && buyBacks > 0;
  const overlaid = equityOverlay({
    frontier: { week: first.week, candidates: judged },
    options: first.options,
    pool,
    picksPerWeek: slotsOf(first, picksPerWeek),
    forgiving: new Set(poolBuyBacks > 0 ? buyBackWeeks : []),
    poolBuyBacks,
    covered,
  });
  const byMode = overlaid.pool
    ? rankOpenings(overlaid.candidates, overlaid.pool.mode, overlaid.pool.margin)
    : rankOpenings(judged);
  const chosen =
    (overlaid.pool && overlaid.candidates.find((candidate) => candidate.preferred)) || byMode[0];
  const ordered = [chosen, ...byMode.filter((candidate) => candidate !== chosen)];
  const bestSeason = Math.max(...ordered.map((candidate) => candidate.season));
  const bestMean = Math.max(...ordered.map((candidate) => candidate.scenarioMean));

  return {
    week: first.week,
    scenarios: futures.length,
    chosen: { teams: chosen.teams, path: chosen.path, season: chosen.season },
    pool: overlaid.pool ?? null,
    candidates: ordered.map((candidate, index) => ({
      teams: candidate.teams,
      weekWinProb: candidate.weekWinProb,
      season: candidate.season,
      scenarioMean: candidate.scenarioMean,
      scenarioLow: candidate.scenarioLow,
      // Every future's own answer, for the board to draw (ui/coach.js): the
      // mean and the low above are what these come to, and a row of the
      // points themselves says how they got there - bunched or scattered.
      survivals: candidate.survivals,
      robust: candidate.robust / futures.length,
      ...(overlaid.pool
        ? {
            popularity: candidate.popularity,
            fieldSurvival: candidate.fieldSurvival,
            leverage: candidate.leverage,
            equity: candidate.equity,
            equityCost: candidate.equityCost,
          }
        : {}),
      // Against the best on each measure, as a share of it: what the call
      // costs on the numbers as they stand, and across the futures.
      seasonCost: bestSeason > 0 ? 1 - candidate.season / bestSeason : 0,
      scenarioCost: bestMean > 0 ? 1 - candidate.scenarioMean / bestMean : 0,
      chosen: index === 0,
      preferred: index === 0,
    })),
  };
}

/**
 * The weight a team earns in a later week when the rest of the season is
 * planned by assignment, given what this week's opening already risks.
 *
 * An ordinary week is worth the log of the win probability. A forgiving week
 * is not separable, but the cases this pool has are exact:
 *
 *   - every remaining forgiving week can be bought back: the week costs
 *     nothing to lose, so it is worth nothing to win (the team is still spent,
 *     which is the only reason to care which one);
 *   - one buy back, this week forgiving with probability q of holding, one
 *     forgiving week f left: the pair survives with q + (1 - q) p_f, so f is
 *     worth log(q + (1 - q) p_f).
 *
 * Anything else falls back to the credit the beam uses, and the path is
 * still scored exactly afterwards; only the choice of continuation is
 * approximate there.
 *
 * Exported for scripts/validate-recommend.mjs, which checks the exact cases
 * against core/survival.js.
 */
export function continuationWeights({ currentWeek, openingProb, weeks, forgiving, buyBacks }) {
  const remaining = weeks.filter((week) => forgiving.has(week.week)).map((week) => week.week);
  const currentForgiving = forgiving.has(currentWeek);
  const exposure = remaining.length + (currentForgiving ? 1 : 0);

  if (remaining.length === 0) return (week, team, winProb) => logp(winProb);
  if (buyBacks >= exposure) {
    return (week, team, winProb) => (forgiving.has(week) ? 0 : logp(winProb));
  }
  if (buyBacks === 1 && currentForgiving && remaining.length === 1) {
    return (week, team, winProb) =>
      forgiving.has(week) ? logp(openingProb + (1 - openingProb) * winProb) : logp(winProb);
  }
  const credit = Math.min(1, buyBacks / remaining.length);
  return (week, team, winProb) =>
    forgiving.has(week) ? logp(1 - (1 - winProb) * (1 - credit)) : logp(winProb);
}

/** Whether a path ever takes both sides of one game in the same week. */
function conflictFree(weeks, picks) {
  for (const week of weeks) {
    const teams = picks[week.week] ?? [];
    for (const team of teams) {
      const option = week.options.find((o) => o.team === team);
      if (option && teams.includes(option.opponent)) return false;
    }
  }
  return true;
}

/** The discount levels to search at: none, what a buy back is worth, and free. */
function ladder(share) {
  return [...new Set([share, (share + 1) / 2, 1])];
}

/** Exact survival for a finished path, using the same maths as the board. */
function survivalOfPath({ weeks, path, buyBackWeeks, buyBacks }) {
  const picks = [];

  for (const week of weeks) {
    for (const team of path[week.week] ?? []) {
      const option = week.options.find((o) => o.team === team);
      picks.push({ week: week.week, winProb: option?.winProb ?? 0.5, result: null });
    }
  }

  return survival({ picks, buyBackWeeks, buyBacks }).probability;
}

/**
 * Validate a specific path, or null when it breaks the no-repeat rule or names
 * a game that is not there. Scored like every other finalist, on survival.
 */
function scorePath({ weeks, burned, path, picksPerWeek }) {
  const used = new Set(burned);
  const picks = {};

  for (const week of weeks) {
    const teams = path[week.week] ?? [];
    if (teams.length !== slotsOf(week, picksPerWeek)) return null;
    // A locked slot is not the path's to fill: it must carry the locked team,
    // which sits in `burned` for every other week's sake and is let through
    // here for its own.
    const fixed = (week.fixed ?? []).filter(Boolean);
    if (!fixed.every((team) => teams.includes(team))) return null;
    for (const team of teams) {
      if (used.has(team) && !fixed.includes(team)) return null;
      if (!week.options.some((o) => o.team === team)) return null;
      used.add(team);
    }
    picks[week.week] = [...teams];
  }

  return { used, score: 0, picks, shortfalls: [] };
}

/** A candidate extension, cheap enough to make ten thousand of. */
function propose(parent, teams, score, shortfall = false) {
  return { parent, teams, score: parent.score + score, shortfall };
}

/** Turn a surviving proposal into a real beam, paying for the copies now. */
function materialise({ parent, teams, score, shortfall }, week) {
  const used = new Set(parent.used);
  for (const team of teams) used.add(team);

  return {
    used,
    score,
    picks: { ...parent.picks, [week]: teams },
    shortfalls: shortfall ? [...parent.shortfalls, week] : parent.shortfalls,
  };
}

function sameSet(a, b) {
  if (a.length !== b.length) return false;
  const sorted = [...b].sort();
  return [...a].sort().every((value, index) => value === sorted[index]);
}

function mean(values) {
  return values.length ? values.reduce((total, value) => total + value, 0) / values.length : 0;
}

function quantile(values, q) {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const position = Math.min(sorted.length - 1, Math.max(0, Math.floor(q * (sorted.length - 1))));
  return sorted[position];
}

/**
 * Everything a search needs, as plain data, and nothing else.
 *
 * A slot is FIXED when a user locked it - the recommendation has to work
 * around a decision you have committed to, not pretend you can take it back.
 * An unlocked pick is not fixed: the coach plans as if the slot were open, so
 * trying a team out costs nothing, and locking is what makes it re-plan.
 *
 * Pulled out of recommendForBoard so a search can be handed to a worker
 * (core/search.js): what crosses that boundary is this request, which is the
 * weeks the plan covers (planScope) with their options and their fixed slots, and
 * not the board it came from - a board carries every past week, every slot's
 * annotated copy of the week's list and a plan for each of them, none of which
 * the search reads.
 *
 * @param {object} board From buildBoard, far enough along to carry weeks,
 *   options and locks.
 * @param {object|null} [seed] A path to compete as a finalist.
 * @param {object} [options]
 * @param {boolean|((pick:object) => boolean)} [options.holdPicks] Treat a
 *   picked slot the way a locked one is treated - its team placed and spent -
 *   to see what locking it would do. True holds every picked slot; a function
 *   says which slots are held, locks included, and is what a rehearsal of one
 *   lock passes (core/plan.js). Off, only locks constrain the search.
 * @param {boolean} [options.quick] The assignment alone; see recommendPath.
 * @returns {object} The arguments recommendPath takes.
 */
export function searchRequestFor(board, seed = null, { holdPicks = false, quick = false } = {}) {
  const burned = new Set();
  // On a fresh slate the playoffs spend teams of their own (rules.freshPlayoffs):
  // a team taken in the regular season is still the bracket's to pick, and only
  // the rounds' own locks are spent there. Null where the run spends one set.
  const fresh = Boolean(board.rules.freshPlayoffs);
  const playoffBurned = new Set();
  const upcoming = [];
  const { picksPerWeek, buyBackWeeks, buyBacks } = board.rules;
  const held =
    typeof holdPicks === "function"
      ? holdPicks
      : (pick) => pick.status.locked || (holdPicks && Boolean(pick.team));
  const scope = planScope(board);

  for (const week of board.weeks) {
    const isPast = week.week < scope.from;
    const spends = fresh && week.round ? playoffBurned : burned;

    for (const pick of week.picks) {
      if (held(pick)) spends.add(pick.team);
    }
    // The ghost's calls spend their teams as locks do, and the one it has made
    // for a week still being played holds its slot.
    const ghostTeams = board.ghost?.[week.week]?.teams ?? [];
    for (const team of ghostTeams) spends.add(team);

    if (isPast) continue;

    const ghostLeft = ghostTeams.filter(
      (team) => !week.picks.some((pick) => held(pick) && pick.team === team),
    );
    const fixed = week.picks.map((pick) => (held(pick) ? pick.team : (ghostLeft.shift() ?? null)));
    upcoming.push({
      week: week.week,
      // A playoff round, which the search plans as a bracket rather than as a
      // week of games (core/playoffs.js). Null for a regular week.
      round: week.round ?? null,
      // How many picks the week takes: two through a pool's doubles and one
      // after them (picksFor in core/rules.js), which is the week's own count
      // of slots on the board.
      slots: week.picks.length,
      // A game already played is not a pick anyone can still make, so it is no
      // candidate: advising it would put a badge on a row the board disables.
      // A locked slot's team stays in the list even once its game is final,
      // because `fixed` places it rather than choosing it and the search still
      // needs its number to score the path. A run that is over keeps every
      // game (planScope).
      options: week.options.filter(
        (option) => scope.played || !option.result || fixed.includes(option.team),
      ),
      fixed,
    });
  }

  // A team locked in a future week stays in `burned`, which keeps any
  // earlier week from spending it. Its own slot still gets it, because fixed
  // teams are placed directly rather than drawn from the candidate pool.
  //
  // The search plans as though the pool forgave nothing, whatever this entry
  // still holds. A buy back is insurance bought with real money, not a resource
  // the plan is entitled to spend, and a plan that counts on one is a plan to
  // pay for it. So it is deliberately withheld from the only thing it would
  // otherwise distort - the choice of pick - and left intact everywhere it is
  // reported: the record, the elimination, what the cushion has left and what
  // the season's chances actually are (core/survival.js, called from
  // core/plan.js) all still know it is there. The net raises the odds without
  // moving the hand, which is what a net is.
  //
  // Withholding it is not a preference. A lone forgiving week costs nothing at
  // all in the season maths - survival() ends up asking for at most one loss
  // out of one covered week, which is p + (1 - p), or 1 - so every legal
  // opening comes back on the identical number and the call falls through to
  // the tie-break. On the live NFL board in week 2 that was 22 of 32 teams
  // scoring 0.045621 apiece, a 78% favourite level with an 11% dog, and the
  // week's safest team at 88.5% passed over because spending it cost future
  // equity that the free week had nothing to weigh against. Planning at zero,
  // the same board calls that team on both the week and the season.
  return {
    weeks: upcoming,
    burned,
    playoffBurned: fresh ? playoffBurned : null,
    picksPerWeek,
    buyBackWeeks,
    buyBacks: 0,
    seed,
    model: board.model ?? DEFAULT_MODEL,
    scenarios: quick ? 0 : (board.scenarioCount ?? SCENARIO_COUNT),
    quick,
    // Every probability on the board is already the chance the pick carries
    // the week, so the search needs this for one thing only: the futures it
    // draws re-price their own spreads.
    objective: board.rules?.objective ?? "win",
    // The pool's field, for the frontier's leverage. This one keeps the pool's
    // real grant and is not zeroed with the line above: declining to plan on a
    // buy back is a decision about how this entry plays, not a belief about how
    // everyone else does. The field pays the fee and comes back, and how much
    // of it survives a week is what leverage is measuring.
    pool: board.pool ?? null,
    poolBuyBacks: buyBacks,
    // The playoffs the run goes on into, as plain data (core/plan.js
    // postseasonSpec); null for a run that stops at the regular season. A
    // preview has no time to solve a bracket, so it plans on the prices the
    // board's own plan worked out.
    postseason: board.postseason ?? null,
    postseasonPrices: quick ? (board.recommendation?.postseason ?? null) : null,
  };
}

/**
 * Which weeks a board's plan covers, and whether a game already played can be
 * in it.
 *
 * A board still playing plans from the week on the clock, and a played game is
 * no pick anyone can make. A run that is over has nothing left to pick: what
 * its plan draws past the loss is the coach's account of the season it would
 * have played (the route chart in ui/coach.js). That account runs from the
 * week after the loss, weeks since played included, each game priced as it
 * stood before kickoff and never by how it went. Planned from the clock
 * instead, it lost a week off its front every time the clock moved: a losers
 * pool out in week 1 had no call at all in weeks 2 and 3 by week 4.
 *
 * @param {{currentWeek:number, eliminated?:boolean, eliminatedWeek?:number|null}} board
 * @returns {{from:number, played:boolean}} The first week planned, and whether
 *   a settled game stays a candidate.
 */
export function planScope(board) {
  // A run that is out and has a ghost playing it on (core/ghost.js) is planned
  // the way a live one is: from the week on the clock, on games still to come.
  // The ghost's calls behind it are its history, kept in the entry, and only
  // what the ghost has spent reaches the search (searchRequestFor).
  if (board.eliminated && board.ghost) return { from: board.currentWeek, played: false };
  if (board.eliminated && Number.isFinite(board.eliminatedWeek)) {
    return { from: Math.min(board.currentWeek, board.eliminatedWeek + 1), played: true };
  }
  return { from: board.currentWeek, played: false };
}

/**
 * Search for a board, here and now.
 *
 * What the scripts and the validators call, and what the browser falls back to
 * when there is nowhere to hand the search to.
 *
 * @param {object} board Result of buildBoard().
 * @param {object|null} [seed] A path to compete as a finalist.
 * @param {object} [options] As searchRequestFor.
 * @returns {{picks:Object<number,string[]>, pathProbability:number, shortfalls:number[],
 *            frontier:object|null}}
 */
export function recommendForBoard(board, seed = null, options = {}) {
  return recommendPath(searchRequestFor(board, seed, options));
}
