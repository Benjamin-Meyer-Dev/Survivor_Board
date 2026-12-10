/**
 * Domain model.
 *
 * Three inputs come together here, all scoped to the league that is open:
 *   plan   - data/<league>/plan.json: the pool's rules, the season calendar,
 *            and an authored path that seeds the optimiser
 *   odds   - data/<league>/odds.json, market lines from the refresh workflow
 *   entry  - the shared user state (picks, locks, results) from the store
 *
 * Every slot on the board is user-picked. The coach never fills one: it makes
 * suggestions, and those ride alongside the slot for the UI to badge or ghost.
 * Locking a pick is what commits it, and the coach re-plans the rest of the
 * season around whatever is locked.
 *
 * The rest of it, and not the week the lock was made in. That week keeps the
 * board the coach gave it: the calls and the fallbacks behind them answer to
 * the odds and the results, and to nothing the user does in the week itself.
 * Lock the coach's own first call and its second is still its second and its
 * third is still its third - you agreed with the coach, which is no reason for
 * the coach to change its mind. A week holding a lock is therefore ranked from
 * a plan of its own, made as if its slots were open (memoisedAdvice).
 *
 * The coach names twice what a week needs, ranked (`week.coachRanked`, and
 * `option.coachRank` on each of the week's rows): one pick a week gets a first
 * and a second choice, two picks a week get four. The order is the engine's
 * (core/recommend.js) - each fallback is the whole season re-planned without
 * the calls above it, not the next name down the week's own list.
 *
 * Everything the UI renders is derived from `buildBoard`, including how many
 * picks a week holds and whether a loss can be bought back. No module below
 * src/js/ui/ should reach into the raw JSON directly, and none of them should
 * know which league is loaded.
 */

import {
  winProbFromSpread,
  marketWinProb,
  confidenceTier,
  projectSpread,
  marginSigma,
  horizonVariance,
  resolveModel,
  DEFAULT_TIERS,
} from "./probability.js";
import { recommendForBoard, searchRequestFor, planScope, ENGINE_VERSION } from "./recommend.js";
import { announceSearchSettled, searchRunner } from "./search.js";
import { advanceProb, advanceResult, bySpread, dangerSign } from "./objective.js";
import { mergeRules, sameRules, picksFor } from "./rules.js";
import { nextRefreshAt } from "./refresh.js";
import { survival } from "./survival.js";
import { availabilityAdjustment, availabilityNote } from "./availability.js";
import {
  ROUND_NAMES,
  conferenceOf,
  seedsFromBracket,
  validSeeds,
  formatOf,
  isNeutralRound,
  validCfpSeeds,
  cfpContenders,
} from "./playoffs.js";
import { validCall } from "./ghost.js";

/**
 * The schedule with the playoff games the refresh job has found laid into it.
 *
 * Nobody can write a playoff round into schedule.json in the spring: who plays
 * in it is decided by the round before. So the refresh job reads each round's
 * games off the market feed as they are announced and keeps them in odds.json
 * under `playoffs.games`, by week (scripts/refresh-odds.mjs), and every reader
 * of the schedule reads it through here. A round a human has typed into the
 * schedule is left as typed. The Super Bowl - and every college playoff game
 * after the first round, each one a bowl - is played at a neutral site
 * whatever the feed calls home (isNeutralRound in core/playoffs.js).
 *
 * @param {object} schedule data/<league>/schedule.json
 * @param {object|null} odds data/<league>/odds.json
 * @param {object|null} [plan] The calendar, to know which week is the final.
 */
export function withPlayoffGames(schedule, odds, plan = null) {
  const found = odds?.playoffs?.games;
  if (!found || typeof found !== "object") return schedule;
  const neutralWeeks = new Set(
    (plan?.weeks ?? [])
      .filter((week) => isNeutralRound(week.round))
      .map((week) => String(week.week)),
  );
  const weeks = { ...(schedule.weeks ?? {}) };
  for (const [week, games] of Object.entries(found)) {
    if (!Array.isArray(games) || games.length === 0) continue;
    if ((weeks[week] ?? []).length > 0) continue;
    weeks[week] = games
      .filter((game) => typeof game?.home === "string" && typeof game?.away === "string")
      .map((game) => ({
        home: game.home,
        away: game.away,
        ...(game.neutral || neutralWeeks.has(week) ? { neutral: true } : {}),
      }));
  }
  return { ...schedule, weeks };
}

/**
 * The rules a board runs on: what data/<league>/plan.json ships, with the
 * pool's shared overrides from the settings sheet laid over it.
 *
 * The college pool takes two picks a week and forgives nothing. The NFL
 * winners pool takes one and grants a single buy back covering weeks 1 and 2.
 * The NFL losers pool takes one, forgives nothing, and needs its team to lose.
 * Any of that can be changed from the board, for everyone, and core/rules.js
 * is what keeps the result coherent whatever arrives. Everything downstream
 * reads these rather than assuming a league.
 *
 * @param {object} plan data/<league>/plan.json
 * @param {object|null} [overrides] entry.rules, the pool's saved overrides.
 *   Omit for the plan's own rules - which is what the scripts want, and what
 *   the board compares against to know whether a pool has its own.
 */
export function rulesOf(plan, overrides = null) {
  const rules = plan.rules ?? {};
  return {
    ...mergeRules(
      rules,
      overrides,
      (plan.weeks ?? []).map((week) => week.week),
    ),
    // Probabilities that the pick carries the week, not spreads: see
    // confidenceTier. In a losers pool that is the chance the team loses.
    // Not the pool's to change from the board: a tier is what the model calls
    // a number, not a rule of the competition.
    tiers: plan.tiers ?? DEFAULT_TIERS,
  };
}

/** A fresh, mutable copy of the empty entry. */
export function emptyEntry() {
  return { picks: {}, swaps: {} };
}

/**
 * Whether two entries hold the same picks, whatever order their keys are in.
 * A round trip through a store can reorder keys (jsonb does) without changing
 * a thing, and the board should not repaint for that.
 */
export function sameEntry(a, b) {
  return stableJson(a) === stableJson(b);
}

/**
 * JSON with object keys sorted, so equal values serialise identically.
 *
 * Exported for the merge a save does when two devices write at once
 * (store/merge.js), which has to know whether one of them touched a slot at
 * all - and cannot ask that of jsonb's own key order.
 */
export function stableJson(value) {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object") {
    const keys = Object.keys(value)
      .filter((key) => value[key] !== undefined)
      .sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

/** Stable key for a pick slot. Also the key format used in data/odds.json. */
export function slotKey(week, slot) {
  return `${week}-${slot}`;
}

/**
 * Key for a market line in data/odds.json. Keyed by team rather than by slot
 * so a line can be found for any team the users pick, not just the ones the
 * authored plan happened to name.
 */
export function lineKey(week, team) {
  return `${week}|${team}`;
}

/**
 * Resolve one slot into the pick it holds: the team the users put there, priced
 * off the market line when there is one.
 *
 * A slot nobody has picked is empty (`team: null`). The coach's suggestion for
 * it is attached later, once the recommendation has run, and never becomes the
 * pick by itself.
 *
 * @returns {{team:string|null, status:{picked:boolean, locked:boolean,
 *            result:"W"|"L"|null, resultSource:"you"|"final"|null}}} plus, when
 *   a team is held: opponent, site, conference, spread, source, winProb, tier.
 */
function resolvePick({
  weekPlan,
  odds,
  entry,
  eligible,
  options,
  week,
  slot,
  tiers,
  model,
  objective,
}) {
  const key = slotKey(week, slot);
  const saved = entry.picks?.[key] ?? {};
  // `locked` is the persisted name for a committed pick. A result implies one:
  // a game cannot be won or lost by a slot nobody picked.
  const locked = Boolean(saved.locked || saved.result);

  // `swaps` holds the team picked for each slot. The name predates slots being
  // user-picked, when it held only departures from the authored plan, and is
  // kept so saved entries keep loading. Anything that is not a team playing
  // this week counts as no pick, so a stale entry degrades quietly.
  const picked = entry.swaps?.[key];
  let base =
    typeof picked === "string" ? options.find((option) => option.team === picked) : undefined;

  // Entries saved before slots were user-picked could lock the authored plan's
  // team without storing it. That is still a lock on that team.
  if (!base && locked) {
    const planPick = weekPlan.picks?.[slot];
    base = options.find((option) => option.team === planPick?.team) ?? planPick;
  }

  // The game has been played and nobody committed to it, so it was never this
  // entry's pick and it cannot become one now: the slot goes back to being open
  // and the coach's suggestion stands in. Leaving it would hold a team nobody
  // can lock, priced off a line that is history. A locked pick keeps its team
  // whatever the feed says - that one was committed, and the result is its own.
  if (base && !locked && odds.results?.[lineKey(week, base.team)]) base = undefined;

  if (!base) {
    return {
      week,
      slot,
      team: null,
      status: { picked: false, locked: false, result: null, resultSource: null },
    };
  }

  // An option already carries the number the week priced it at, market or
  // projection, adjustments included. Only a legacy lock on a team the week's
  // list does not hold is priced here, off the market line if there is one and
  // the plan's own spread if not.
  const listed = base.winProb !== undefined;
  const line = odds.lines?.[lineKey(week, base.team)];
  const spread = listed ? base.spread : (line?.spread ?? base.spread);
  // A listed option has been through the objective already (see weekOptions).
  // Only the legacy path prices from scratch, and what it prices is the team's
  // chance of winning its game, which is the pick's chance of carrying the
  // week in one pool and its opposite in the other.
  const winProb = listed
    ? base.winProb
    : advanceProb(line?.winProb ?? winProbFromSpread(spread, model, { weeksAhead: 0 }), objective);
  const source = listed ? base.source : line ? "market" : (base.source ?? "projected");
  // Results are the refresh job's recorded finals, so a locked pick keeps up on
  // its own. A result saved in the entry, from when they were tapped in, is
  // still honoured and still wins. An unlocked pick never receives one: the
  // feed cannot commit a choice for you.
  const fetched = locked
    ? advanceResult(odds.results?.[lineKey(week, base.team)], objective)
    : null;

  // How far the line has moved in the pick's favour since it was locked, in
  // points: the spread saved with the lock against the spread now, signed so
  // a positive number is good news in either pool (core/objective.js). Null
  // for a pick that is not locked, or a lock made before the spread was saved.
  const sinceLock =
    locked && Number.isFinite(saved.spread) && Number.isFinite(spread)
      ? Number((dangerSign(objective) * (saved.spread - spread)).toFixed(1))
      : null;

  return {
    week,
    slot,
    team: base.team,
    opponent: base.opponent,
    site: base.site,
    conference: eligible[base.team]?.conference ?? "",
    spread,
    source,
    winProb,
    tier: confidenceTier(winProb, tiers),
    weeksAhead: base.weeksAhead ?? 0,
    movement: base.movement ?? null,
    kickoff: base.kickoff ?? line?.kickoff ?? null,
    sinceLock,
    availability: base.availability ?? null,
    pricing: base.pricing ?? null,
    status: {
      ...saved,
      picked: true,
      locked,
      result: saved.result ?? fetched,
      resultSource: saved.result ? "you" : fetched ? "final" : null,
    },
  };
}

/**
 * Every team a slot could legally hold this week: anyone in an eligible
 * conference with a game against a rated opponent. A team missing from
 * ratings.json is outside the league we price, which in college means FCS and
 * makes that game an invalid pick.
 *
 * Spread comes from the market when odds.json has a line for the team,
 * otherwise it is projected from ratings - the fitted ones from form.json
 * where the daily pull has seen the team, and the ones the league shipped with
 * where it has not (see ratingFor). Only the current week is ever priced by
 * the market, so the projection is what the optimiser plans the rest of the
 * season on. An option also carries how its game went, once the refresh job
 * has recorded a final: a played game is no longer a choice, so it leaves the
 * coach's pool and the list shows the outcome where the line used to be.
 *
 * The win probability comes through the league's calibrated model
 * (core/probability.js). A market line carries the number the refresh job
 * priced it at, from the spread, the total and the de-vigged moneyline; a
 * projection is priced from its spread and how many weeks out it is, because a
 * projection for week 12 made in week 3 is wrong by an amount the calibration
 * knows, and the probability says so. Player availability moves the spread
 * first, where a report is newer than the line or the line is a projection
 * (core/availability.js).
 */
function weekOptions({
  schedule,
  ratings,
  eligible,
  odds,
  form,
  week,
  currentWeek = week,
  model = resolveModel(null),
  availability = null,
  objective = "win",
}) {
  const games = schedule.weeks?.[String(week)] ?? [];
  const home = ratings.homeFieldPoints ?? 2.5;
  const rating = (team) => ratingFor({ team, ratings, form, eligible });
  const weeksAhead = Math.max(0, week - currentWeek);
  const options = [];

  for (const game of games) {
    for (const [team, opponent] of [
      [game.home, game.away],
      [game.away, game.home],
    ]) {
      if (!(team in eligible)) continue;
      if (!(opponent in ratings.ratings)) continue; // FCS opponent - not a legal pick

      const site = game.neutral ? "Neutral" : team === game.home ? "Home" : "Away";
      const line = odds.lines?.[lineKey(week, team)];
      const source = line ? "market" : "projected";
      const lineAt = line?.updatedAt ?? odds.updatedAt ?? null;
      const baseSpread =
        line?.spread ??
        projectSpread(
          rating(team),
          rating(opponent),
          site === "Home",
          site === "Neutral" ? 0 : home,
        );

      // Availability, as points, for both sides. What the market has already
      // priced is left alone; the rest moves the spread before it is priced.
      const ownAvailability = availabilityAdjustment({ availability, team, week, source, lineAt });
      const theirAvailability = availabilityAdjustment({
        availability,
        team: opponent,
        week,
        source,
        lineAt,
      });
      const adjustment = ownAvailability.points - theirAvailability.points;
      const spread = Number((baseSpread + adjustment).toFixed(1));
      // Sides the fit has never seen a line for are still priced off their
      // preseason rating alone, and a projection between them misses by more
      // (core/probability.js horizonVariance). Before the first fit that is
      // every side.
      const unseenSides = [team, opponent].filter((name) => !form?.ratings?.[name]).length;

      // A line the calibrated ingest priced carries its probability; one from
      // before it (no moneylineProb field) carries a number from the old curve
      // and the old de-vig, and is re-priced from its spread instead.
      const pricedByModel =
        Boolean(line) && "moneylineProb" in line && Number.isFinite(line.winProb);
      let winProb;
      if (line && adjustment === 0) {
        winProb = pricedByModel
          ? line.winProb
          : marketWinProb({
              spread,
              total: line.total ?? null,
              moneylineProb: line.moneylineProb ?? null,
              model,
            });
      } else if (line) {
        winProb = winProbFromSpread(spread, model, { total: line.total ?? null });
      } else {
        winProb = winProbFromSpread(spread, model, { weeksAhead, unseenSides });
      }

      options.push({
        team,
        opponent,
        site,
        spread,
        source,
        // The chance this pick carries the week: the team's own chance of
        // winning in a winners pool, one minus it in a losers pool. The spread
        // above is left as the market states it, which is what makes a +9.5
        // read as the good pick it is there (see core/objective.js).
        winProb: advanceProb(winProb, objective),
        conference: eligible[team].conference,
        // How far out the game is, for the futures the coach plays (see
        // core/scenarios.js). Zero for the week the market has priced.
        weeksAhead: line ? 0 : weeksAhead,
        unseenSides: line ? 0 : unseenSides,
        total: line?.total ?? null,
        // When the game kicks off, from the market feed: nothing until the
        // week has been priced.
        kickoff: line?.kickoff ?? null,
        // How the number above was arrived at, station by station, for the
        // board to show its working (ui/coach.js): the two ratings and the
        // line they project, the market's line where there is one and where
        // it opened, the spread's own probability and the moneyline's before
        // the blend, and how wide the margin's bell is. Every probability is
        // in the pool's terms, like winProb - a losers pool reads them as the
        // chance the pick carries the week, not the chance the team wins.
        pricing: {
          team: { rating: rating(team), preseason: ratings.ratings?.[team] ?? null },
          opponent: { rating: rating(opponent), preseason: ratings.ratings?.[opponent] ?? null },
          homeField: site === "Neutral" ? 0 : site === "Home" ? home : -home,
          projected: projectSpread(
            rating(team),
            rating(opponent),
            site === "Home",
            site === "Neutral" ? 0 : home,
          ),
          market: line
            ? {
                spread: line.spread,
                opened: Number.isFinite(line.opened) ? line.opened : null,
                books: line.books ?? null,
                moneyline: line.moneyline ?? null,
                moneylineProb: Number.isFinite(line.moneylineProb)
                  ? advanceProb(line.moneylineProb, objective)
                  : null,
                weight: Number.isFinite(line.moneylineProb) ? model.moneylineWeight : 0,
              }
            : null,
          adjustment,
          sigma: marginSigma(spread, model, line?.total ?? null),
          horizonSd: line ? 0 : Math.sqrt(horizonVariance(weeksAhead, model, unseenSides)),
          fromSpread: advanceProb(
            winProbFromSpread(
              spread,
              model,
              line ? { total: line.total ?? null } : { weeksAhead, unseenSides },
            ),
            objective,
          ),
        },
        // Where the line opened, when the refresh job has seen it move: the
        // spread now less the spread when the week was first priced, so a
        // negative number is the market warming to the team.
        movement:
          line && Number.isFinite(line.opened) && line.opened !== line.spread
            ? Number((line.spread - line.opened).toFixed(1))
            : null,
        availability: ownAvailability.applied.length
          ? { points: ownAvailability.points, note: availabilityNote(ownAvailability) }
          : null,
        // "W", "L", or null while the game is still to come. Unlike a pick's
        // result this needs no lock: it is a fact about the fixture, not about
        // anyone's entry, which is why it shows on every row in the list. It
        // reads as what the outcome did to a pick of this team, so in a losers
        // pool the team that lost its game is the row that says "Won".
        result: advanceResult(odds.results?.[lineKey(week, team)], objective),
        // By how much, signed from the team's side whatever the pool: a fact
        // about the game, as the refresh job records it. The season's ending
        // quotes it (ui/notices.js); null until the game has a final.
        margin: odds.scores?.[lineKey(week, team)] ?? null,
      });
    }
  }

  // Best pick for the objective first: the biggest favourite in a winners
  // pool, the biggest underdog in a losers one.
  return options.sort(bySpread(objective));
}

/**
 * The teams in the roster, best first, as the bench draws them.
 *
 * Flattened once per build and handed over on the board, so the depth chart
 * needs nothing but the board it is drawing - which is the rule for everything
 * under src/js/ui and was the one place still reaching past it into the raw
 * teams file.
 */
function rosterOf(eligible) {
  return Object.entries(eligible)
    .map(([team, { rating, conference }]) => ({ team, rating, conference }))
    .sort((a, b) => b.rating - a.rating || a.team.localeCompare(b.team));
}

/**
 * The rating to price a team with.
 *
 * `form.json` is the refresh job's fit to the market lines and final margins
 * it has pulled this season, and it holds only the teams that pull has
 * actually seen. Anyone missing from it - a team whose games are all still
 * ahead of them, or an opponent outside the pool - keeps the rating the league
 * shipped with, so the board works the same whether the file is there or not.
 *
 * ratings.json stays the FBS membership test either way: a fitted rating is a
 * better number for a team we already price, never a reason to price one we do
 * not (see weekOptions).
 */
function ratingFor({ team, ratings, form, eligible }) {
  return form?.ratings?.[team] ?? eligible[team]?.rating ?? ratings.ratings?.[team];
}

/** Flat map of every team the season lists to its power rating. */
function allTeams(teams) {
  const out = {};
  for (const [conference, roster] of Object.entries(teams.conferences)) {
    for (const [team, rating] of Object.entries(roster)) {
      out[team] = { rating, conference };
    }
  }
  return out;
}

/**
 * The conferences a pool can pick its regular season from, or null where it
 * cannot: the plan's list of them (`conferenceChoices`, else `conferences`),
 * when teams.json is grouped by exactly those names and there is more than one
 * of them. College offers every FBS conference and the independents, and
 * plays SEC, Big Ten and Big 12 until told otherwise (mergeRules); the NFL's
 * file is grouped by division and every team is always eligible, so it offers
 * no choice and its list filters nothing.
 */
export function conferenceChoices(planRules, teams) {
  const offered = Array.isArray(planRules?.conferenceChoices) ? planRules.conferenceChoices : [];
  const own = Array.isArray(planRules?.conferences) ? planRules.conferences : [];
  const named = offered.length ? offered : own;
  const groups = Object.keys(teams?.conferences ?? {});
  if (named.length < 2 || groups.length === 0) return null;
  return groups.every((group) => named.includes(group)) ? [...named] : null;
}

/**
 * What a sheet that sets a pool's rules needs to know about its season beyond
 * the calendar, read off the same files a board is built from: which weeks are
 * playoff rounds (asked about only by a run that reaches one), the conferences
 * the regular season can be narrowed to, and how many teams each holds - which
 * is what bounds the picks a week and how many weeks can take two.
 *
 * @param {object} plan data/<league>/plan.json
 * @param {object} teams data/<league>/teams.json
 * @returns {{playoffWeeks:number[], conferenceChoices:string[]|null,
 *   conferenceTeams:Object<string,number>|null, totalTeams:number}}
 */
export function seasonFacts(plan, teams) {
  const choices = conferenceChoices(plan?.rules, teams);
  const count = (conference) => Object.keys(teams?.conferences?.[conference] ?? {}).length;
  return {
    playoffWeeks: (plan?.weeks ?? []).filter((week) => roundOf(week)).map((week) => week.week),
    conferenceChoices: choices,
    conferenceTeams: choices
      ? Object.fromEntries(choices.map((conference) => [conference, count(conference)]))
      : null,
    totalTeams: Object.keys(teams?.conferences ?? {}).reduce(
      (total, conference) => total + count(conference),
      0,
    ),
  };
}

/**
 * The teams the regular season can pick: the season's roster, narrowed to the
 * conferences the pool plays (rules.conferences) where the season offers that
 * choice at all (conferenceChoices).
 */
function eligibleOf(roster, rules, choices) {
  if (!choices || !Array.isArray(rules.conferences)) return roster;
  const playing = new Set(rules.conferences);
  return Object.fromEntries(
    Object.entries(roster).filter(([, { conference }]) => playing.has(conference)),
  );
}

/**
 * Who a playoff round can pick: anyone with a game in it. A bracket is the
 * season's best whatever conference they play in - the college playoff seeds
 * Notre Dame and the ACC's champion beside the SEC's - and a pool that runs on
 * into it picks from the bracket, not from the regular season's list. A team
 * the roster does not know is priced off ratings.json, which is every FBS
 * side, and carries no conference.
 */
function roundEligible(games, roster, ratings) {
  const out = {};
  for (const game of games) {
    for (const team of [game.home, game.away]) {
      if (roster[team]) out[team] = roster[team];
      else if (Number.isFinite(ratings.ratings?.[team])) {
        out[team] = { rating: ratings.ratings[team], conference: "" };
      }
    }
  }
  return out;
}

/** The fields of a pick or an option that describe its game, and nothing else. */
function lineOf(pick) {
  const { team, opponent, site, conference, spread, source, winProb, tier } = pick;
  return {
    team,
    opponent,
    site,
    conference,
    spread,
    source,
    winProb,
    tier,
    weeksAhead: pick.weeksAhead ?? 0,
    movement: pick.movement ?? null,
    kickoff: pick.kickoff ?? null,
    availability: pick.availability ?? null,
    pricing: pick.pricing ?? null,
    // Set on the coach's pick for a playoff round still to be set: there is no
    // game to describe, only how the coach came to the team (projectedPick).
    projected: pick.projected ?? null,
  };
}

/** The playoff round a calendar week is, or null for a regular week. */
function roundOf(weekPlan) {
  return weekPlan.round && ROUND_NAMES[weekPlan.round] ? weekPlan.round : null;
}

/**
 * What a calendar week is called: "Week 12", "12" and "week 12", or "Wild
 * Card", "WC" and "the Wild Card round" (see weekPhrase in core/format.js).
 */
function nameOf(weekPlan) {
  const round = roundOf(weekPlan);
  return round
    ? { ...ROUND_NAMES[round] }
    : {
        name: `Week ${weekPlan.week}`,
        short: String(weekPlan.week),
        phrase: `week ${weekPlan.week}`,
      };
}

/**
 * What every week of a calendar is called, by week (nameOf): the board carries
 * it as `weekNames`, and the new-league sheet reads it off the plan to name
 * the weeks a pool can start and end on before there is a board.
 */
export function weekNamesOf(plan) {
  return Object.fromEntries(
    (plan?.weeks ?? []).map((weekPlan) => [weekPlan.week, nameOf(weekPlan)]),
  );
}

/** The year of an ISO date, or null for anything that is not one. */
function yearOf(date) {
  const year = /^(\d{4})-/.exec(String(date ?? ""))?.[1];
  return year ? Number(year) : null;
}

/**
 * The playoffs a pool's run goes on into, as plain data for the search
 * (core/playoffs.js), or null when the run stops at the regular season or the
 * league is not one a bracket can be drawn for.
 *
 * Everything in it is a fact about the sport rather than the pool, but for the
 * rounds the pool plays and how many picks each takes. For the NFL: every
 * regular-season game - its winner where it has been played, and the chance
 * the home side wins where it has not, priced the way the board prices it -
 * because the bracket is seeded off all of them, whichever weeks this pool
 * happens to play. For college, the ratings of the teams the committee could
 * pick, and how much regular season is left to move them (simulateCfpFields).
 * Then for either the playoff games already announced, the bracket's seeds
 * (once the NFL's wild card games say what they are, and for college only once
 * someone has written the committee's twelve into odds.json - a hand-kept
 * `playoffs.seeds` wins for both), and the ratings a game nobody has posted a
 * line for is priced off.
 */
function postseasonSpec({
  plan,
  schedule,
  odds,
  ratings,
  roster,
  form,
  model,
  availability,
  rules,
  currentWeek,
  weekByNumber,
}) {
  const playoffWeeks = plan.weeks.filter((weekPlan) => roundOf(weekPlan));
  const inRun = (week) => week >= rules.startWeek && week <= rules.endWeek;
  if (!playoffWeeks.some((weekPlan) => inRun(weekPlan.week))) return null;
  const format = formatOf(playoffWeeks[0].round);
  if (!format) return null;
  const college = format.id === "cfp";

  // The NFL's bracket is two conferences of divisions: a roster that is not
  // shaped like one has no playoffs that bracket can draw. It is the whole
  // league's, whichever teams this pool picks from.
  const teams = Object.fromEntries(
    Object.entries(roster).map(([team, { conference }]) => [team, conference]),
  );
  if (!college && !Object.values(teams).every((division) => conferenceOf(division))) return null;

  // Each team's chance of winning its game, whichever way the pool picks: the
  // week's own list where the pool plays the week (turned back from the
  // pool's terms in a losers pool), and the week priced for winners where it
  // does not - a round from everyone in it, a regular week from the roster.
  const homeWins = (weekPlan) => {
    const played = weekByNumber.get(weekPlan.week);
    const options = played
      ? played.options
      : weekOptions({
          schedule,
          ratings,
          eligible: roundOf(weekPlan)
            ? roundEligible(schedule.weeks?.[String(weekPlan.week)] ?? [], roster, ratings)
            : roster,
          odds,
          form,
          week: weekPlan.week,
          currentWeek,
          model,
          availability,
          objective: "win",
        });
    const flip = Boolean(played) && rules.objective === "lose";
    return new Map(
      options.map((option) => [option.team, flip ? 1 - option.winProb : option.winProb]),
    );
  };
  const tidy = (p) => Number(p.toFixed(4));

  // The NFL is seeded off its regular season's results; the college field is
  // drawn from ratings and needs none of them.
  const regular = [];
  for (const weekPlan of college ? [] : plan.weeks) {
    if (roundOf(weekPlan)) continue;
    let chances = null;
    for (const game of schedule.weeks?.[String(weekPlan.week)] ?? []) {
      if (!(game.home in teams) || !(game.away in teams)) continue;
      const result = odds.results?.[lineKey(weekPlan.week, game.home)];
      const winner = result === "W" ? game.home : result === "L" ? game.away : null;
      const margin = odds.scores?.[lineKey(weekPlan.week, game.home)];
      const entry = { home: game.home, away: game.away, winner };
      if (Number.isFinite(margin)) entry.margin = margin;
      if (!winner) {
        chances ??= homeWins(weekPlan);
        entry.pHome = tidy(chances.get(game.home) ?? 0.5);
      }
      regular.push(entry);
    }
  }

  const games = {};
  for (const weekPlan of playoffWeeks) {
    const list = schedule.weeks?.[String(weekPlan.week)] ?? [];
    if (list.length === 0) continue;
    const chances = homeWins(weekPlan);
    games[weekPlan.week] = list.map((game) => {
      const result = odds.results?.[lineKey(weekPlan.week, game.home)];
      return {
        home: game.home,
        away: game.away,
        winner: result === "W" ? game.home : result === "L" ? game.away : null,
        pHome: tidy(chances.get(game.home) ?? 0.5),
      };
    });
  }

  const kept = odds.playoffs?.seeds;
  const rated = (team) => ratingFor({ team, ratings, form, eligible: roster });
  let seeds = null;
  let rating;
  let weeksLeft = 0;
  if (college) {
    // Every FBS side the ratings know, fitted where the refresh job has seen
    // it; a field drawn from them needs only the contenders, and a field the
    // committee has named needs only its twelve.
    const all = {};
    for (const team of new Set([...Object.keys(ratings.ratings ?? {}), ...Object.keys(roster)])) {
      const value = rated(team);
      if (Number.isFinite(value)) all[team] = Number(value.toFixed(2));
    }
    seeds = validCfpSeeds(kept, all) ? [...kept] : null;
    rating = Object.fromEntries((seeds ?? cfpContenders(all)).map((team) => [team, all[team]]));
    weeksLeft = plan.weeks.filter(
      (weekPlan) => !roundOf(weekPlan) && weekPlan.week >= currentWeek,
    ).length;
  } else {
    const wildcardWeek = playoffWeeks.find((weekPlan) => weekPlan.round === "wildcard")?.week;
    seeds = validSeeds(kept, teams)
      ? kept
      : seedsFromBracket({ teams, regular, wildcard: games[wildcardWeek] ?? [] });
    rating = Object.fromEntries(Object.keys(teams).map((team) => [team, rated(team)]));
  }

  return {
    format: format.id,
    rounds: playoffWeeks.map((weekPlan) => ({
      week: weekPlan.week,
      round: weekPlan.round,
      inRun: inRun(weekPlan.week),
      // Two picks or one: a pool's doubles can stop before its playoffs.
      picks: picksFor(rules, weekPlan.week),
    })),
    teams: college ? {} : teams,
    regular,
    games,
    seeds: seeds ?? null,
    rating,
    homeField: ratings.homeFieldPoints ?? 2.5,
    currentWeek,
    weeksLeft,
  };
}

/**
 * Build the full derived board the UI renders from.
 *
 * @param {object} args
 * @param {object} args.plan  data/<league>/plan.json
 * @param {object} args.odds  data/<league>/odds.json
 * @param {object} args.teams data/<league>/teams.json
 * @param {object} [args.form] data/<league>/form.json, the ratings fitted to
 *   this season's pulls. Optional: without it the board prices unposted weeks
 *   off the ratings the league shipped with, which is what it did before the
 *   fit existed.
 * @param {object} args.entry shared user state
 * @param {object} [args.calibration] data/<league>/calibration.json, the
 *   league's fitted probability model. Optional: without it the board runs on
 *   the college defaults in core/probability.js.
 * @param {object} [args.availability] data/<league>/availability.json, player
 *   availability by hand. Optional: nothing listed moves nothing.
 * @param {object} [args.pool] data/<league>/pool.json, the pool's size and
 *   this week's pick popularity. Optional: without it the coach prices
 *   leverage against a field implied from the lines (core/equity.js).
 * @param {boolean} args.allowSearch Pass false to build without running the
 *   optimiser when its answer is not already cached. The board comes back with
 *   `recommendationPending` set and the previous plan standing in where there
 *   is one (`recommendationStale`), and the caller is expected to paint it and
 *   then build again. The search takes a few hundred milliseconds and blocks
 *   the main thread, so this is what stops a league switch freezing mid-fade.
 * @param {{week:number, slot:number}|null} [args.inHand] The slot the lock
 *   button would lock: the week being looked at and the slot the sideline is
 *   filling. While that slot holds a pick, "if locked" prices that lock alone
 *   (see heldFor). Null, and every pending pick is held.
 */
export function buildBoard({
  plan,
  odds,
  teams,
  schedule,
  ratings,
  form = null,
  calibration = null,
  availability = null,
  pool = null,
  entry,
  refreshSchedule,
  allowSearch = true,
  inHand = null,
}) {
  // The playoff rounds whose games have been announced, laid into the
  // schedule like any other week's (withPlayoffGames).
  schedule = withPlayoffGames(schedule, odds, plan);
  // The pool's own rules, and the plan's for comparison: the settings sheet
  // needs both, to show what a reset would go back to.
  const ruleDefaults = rulesOf(plan);
  const rules = rulesOf(plan, entry?.rules);
  const model = resolveModel(calibration);
  // The roster, flattened once. It was rebuilt for every week's option list,
  // again for the total, and again by the bench - fifteen passes over the
  // conferences for one college build, twenty for an NFL one - and it is the
  // same map every time. `roster` is the whole season's; `eligible` is the
  // part of it this pool's regular season picks from (rules.conferences).
  const roster = allTeams(teams);
  const facts = seasonFacts(plan, teams);
  const choices = facts.conferenceChoices;
  const eligible = eligibleOf(roster, rules, choices);
  // The season calendar by week number, for the same reason: the authored plan
  // for a week is looked up in three places, one of them inside a loop over
  // every week there is.
  const planByWeek = new Map(plan.weeks.map((weekPlan) => [weekPlan.week, weekPlan]));
  // The week the season is in, over the whole calendar rather than the pool's
  // slice of it: it is a fact about the sport, and the horizon the model
  // prices an unposted week at is measured from it. A pool whose run has not
  // started, or has finished, simply has no week that is "now".
  const currentWeek = clampWeek(odds.currentWeek ?? 1, plan.weeks.length);

  // Pass one: resolve what each slot holds. Options for a week are built once
  // and shared by every slot in it. Only the weeks the pool plays: a week
  // outside its start and end is not on the board at all, so nothing is picked
  // in it, nothing is spent in it and the season it survives is the run it
  // actually plays (see core/rules.js).
  const weeks = plan.weeks
    .filter((weekPlan) => weekPlan.week >= rules.startWeek && weekPlan.week <= rules.endWeek)
    .map((weekPlan) => {
      // A playoff round picks from its bracket, a regular week from the
      // pool's conferences (roundEligible).
      const pickable = roundOf(weekPlan)
        ? roundEligible(schedule.weeks?.[String(weekPlan.week)] ?? [], roster, ratings)
        : eligible;
      const options = weekOptions({
        schedule,
        ratings,
        eligible: pickable,
        odds,
        form,
        week: weekPlan.week,
        currentWeek,
        model,
        availability,
        objective: rules.objective,
      });
      // As many slots as the week takes: the pool's count, or one once a pool
      // that opens on doubles has played them out (picksFor in core/rules.js).
      // Everything downstream counts a week's picks off this list.
      const slots = Array.from({ length: picksFor(rules, weekPlan.week) }, (_, index) => index);
      const picks = slots.map((slot) =>
        resolvePick({
          weekPlan,
          odds,
          entry,
          eligible: pickable,
          options,
          week: weekPlan.week,
          slot,
          tiers: rules.tiers,
          model,
          objective: rules.objective,
        }),
      );

      const round = roundOf(weekPlan);
      return {
        week: weekPlan.week,
        label: weekPlan.label,
        // Every date shown in the UI carries its year, so a label is never
        // ambiguous once a screenshot leaves the app. The year is the date's
        // own: a season's last weeks and its playoffs are played in January.
        labelFull: `${weekPlan.label}, ${yearOf(weekPlan.kickoff) ?? plan.season}`,
        kickoff: weekPlan.kickoff,
        // What the week is called: "Week 12", or a playoff round's name, and
        // the short form a yard line has room for ("12", "WC").
        ...nameOf(weekPlan),
        // The playoff round this week is, or null for a regular week.
        round,
        // A playoff round whose games nobody knows yet: the round before has
        // not been played. Nothing can be picked in it, and the coach can only
        // say who it would most likely take there (`projected` on its pick).
        bracketPending:
          Boolean(round) && (schedule.weeks?.[String(weekPlan.week)] ?? []).length === 0,
        options,
        // The week's options by team. Naming a team - the coach's call, a
        // ghost, the frontier's candidates - is a lookup rather than a scan
        // over every game in the week.
        optionByTeam: new Map(options.map((option) => [option.team, option])),
        picks,
        isBuyBack: rules.buyBackWeeks.includes(weekPlan.week),
      };
    });

  /** The weeks the pool plays, by week number. */
  const weekByNumber = new Map(weeks.map((week) => [week.week, week]));

  // Only locked picks spend teams. An unlocked pick is still being weighed and
  // the coach's advice is only advice, so neither can burn a team or create a
  // rule conflict.
  //
  // Spent for the rest of the run - unless the pool starts the playoffs on a
  // fresh slate (rules.freshPlayoffs), and then the regular season and the
  // playoffs each spend their own: a team taken in October can be taken again
  // in January, but only once in each.
  const phaseOf = (week) => (rules.freshPlayoffs && week.round ? "playoffs" : "season");
  const spentBy = { season: {}, playoffs: {} };
  /** The teams spent in the part of the run a week is in, by the week each was spent. */
  const spentFor = (week) => spentBy[phaseOf(week)];
  const conflicts = [];
  for (const week of weeks) {
    const spentTeams = spentFor(week);
    for (const pick of week.picks) {
      if (!pick.status.locked) continue;
      if (spentTeams[pick.team] !== undefined) {
        conflicts.push({ team: pick.team, weeks: [spentTeams[pick.team], week.week] });
      } else {
        spentTeams[pick.team] = week.week;
      }
    }
  }
  // The spending the board reports - the bench's crossed-out teams, the count
  // on the strip - is the part of the run the season is in: the playoffs' once
  // a fresh slate has reached them, and the whole run's otherwise.
  const nowWeek =
    weekByNumber.get(currentWeek) ?? (currentWeek > rules.endWeek ? weeks.at(-1) : weeks[0]);
  const spentTeams = nowWeek ? spentFor(nowWeek) : spentBy.season;

  // What a week is called on a tag, for a team spent in it: "Week 12", or a
  // playoff round's short name.
  const tagOf = new Map(weeks.map((week) => [week.week, week.round ? week.short : week.name]));
  const phraseOf = new Map(weeks.map((week) => [week.week, week.phrase]));

  // Pass two: annotate each slot's options with why one may be unavailable -
  // held by the other slot this week, or locked in another week. Whether the
  // coach likes an option is filled in below, once the recommendation is known.
  for (const week of weeks) {
    for (const pick of week.picks) {
      // Every other slot's team this week, and whether that slot has locked
      // it. Empty in a one-pick league.
      const siblings = new Map(
        week.picks
          .filter((other) => other.slot !== pick.slot && other.team)
          .map((other) => [other.team, Boolean(other.status.locked)]),
      );
      // Sorted by spread. A team locked in another week sinks to the bottom, so
      // the top of the list is teams you can actually take, and that order only
      // moves on a lock, when a reshuffle is expected. Nothing about an
      // unlocked pick affects the order: the team in the slot and a team held
      // by the other slot this week keep their place, so a tap on the list
      // never rearranges it under the thumb that made it.
      const spentTeams = spentFor(week);
      const spentElsewhere = (team) =>
        spentTeams[team] !== undefined && spentTeams[team] !== week.week;
      // A row you cannot take sinks to the bottom, so the top of the list is
      // teams you can actually have, in three bands: what can be taken, then
      // this week's games that have already been played, then - at the very
      // foot of the list - the teams a lock in another week has burned. That
      // last band is the season's record rather than the week's, so it is the
      // furthest thing from the pick being made, and it runs backwards through
      // the weeks below (week 1 is the last line in the list). The slot's own
      // team is the exception and keeps its place even once its game is final,
      // so a tap on the list never rearranges it under the thumb that made it.
      const band = (option) => {
        if (option.isCurrent) return 0;
        if (spentElsewhere(option.team)) return 2;
        return option.result ? 1 : 0;
      };
      // Favourites first, or underdogs first in a losers pool: the same order
      // the week's own list came in (see weekOptions).
      const byObjective = bySpread(rules.objective);
      pick.options = week.options
        .map((option) => {
          const takenBySibling = siblings.has(option.team);
          const usedElsewhere = spentElsewhere(option.team);
          // Its game is over, so there is nothing left to pick here. Only for
          // this week: the team's other fixtures are still ahead of it.
          const settled = option.result;
          return {
            ...option,
            tier: confidenceTier(option.winProb, rules.tiers),
            isCurrent: option.team === pick.team,
            isCoach: false,
            /** Where the coach ranks it this week, 1-based; null for unranked. */
            coachRank: null,
            disabled: Boolean(settled) || takenBySibling || usedElsewhere,
            // The other slot has not just picked this team but locked it: a
            // firmer hold, and the list wears the padlock for it.
            siblingLocked: takenBySibling && siblings.get(option.team) === true,
            /** The week's other slot holds it, locked or not (core/amend.js). */
            heldBySibling: takenBySibling,
            /** The week a lock burned this team, for any week but this one. */
            spentWeek: usedElsewhere ? spentTeams[option.team] : null,
            /** As a tag names it, "Week 12" or "WC"... */
            spentTag: usedElsewhere
              ? (tagOf.get(spentTeams[option.team]) ?? `Week ${spentTeams[option.team]}`)
              : null,
            /** ...and as a sentence says it: "week 12", "the Wild Card round". */
            spentPhrase: usedElsewhere
              ? (phraseOf.get(spentTeams[option.team]) ?? `week ${spentTeams[option.team]}`)
              : null,
            reason: settled
              ? settled === "W"
                ? "Won"
                : "Lost"
              : takenBySibling
                ? "Other Slot"
                : usedElsewhere
                  ? (tagOf.get(spentTeams[option.team]) ?? `Week ${spentTeams[option.team]}`)
                  : "",
          };
        })
        .sort((a, b) => {
          const aBand = band(a);
          const bBand = band(b);
          if (aBand !== bBand) return aBand - bBand;
          // Inside the burned band the latest week comes first, so the weeks
          // read back down to week 1 at the floor of the list.
          if (aBand === 2 && a.spentWeek !== b.spentWeek) return b.spentWeek - a.spentWeek;
          return byObjective(a, b);
        });
    }
  }

  // Results live only on locked picks, so the record and the buy backs come
  // from what the users hold. The season number is worked out further down,
  // once the coach has filled in the open slots. core/survival.js owns the
  // maths either way: a buy back week can be lost and played through.
  const outcome = survival({
    picks: weeks.flatMap((week) =>
      week.picks
        .filter((pick) => pick.team)
        .map((pick) => ({
          week: week.week,
          winProb: pick.winProb,
          result: pick.status.result ?? null,
        })),
    ),
    buyBackWeeks: rules.buyBackWeeks,
    buyBacks: rules.buyBacks,
  });

  const nextRefresh = nextRefreshAt(Date.now(), refreshSchedule);

  const board = {
    // Which pool this is, for anything in the UI that remembers across renders
    // and must not carry one league's state onto the other's board.
    league: plan.league ?? "cfb",
    weeks,
    // Every week the calendar has, whether the pool plays it or not: the
    // settings sheet needs the whole season to offer a start and an end from,
    // and `weeks` above is only the run between them.
    seasonWeeks: plan.weeks.map((weekPlan) => weekPlan.week),
    // What each of those weeks is called, long and short, by week: the
    // settings sheet names a playoff round rather than numbering it.
    weekNames: weekNamesOf(plan),
    // Which of them are playoff rounds, so the sheet asks whether the
    // playoffs start afresh only of a run that reaches one; the conferences
    // the regular season can be narrowed to, in the plan's order, or null for
    // a season that offers no such choice (the NFL); and how many teams each
    // holds (seasonFacts).
    playoffWeeks: facts.playoffWeeks,
    conferenceChoices: facts.conferenceChoices,
    conferenceTeams: facts.conferenceTeams,
    rules,
    currentWeek,
    // The probability model the week was priced with, for the coach's futures
    // and for anything in the UI that wants to say how it was priced.
    model,
    calibratedAt: calibration?.fittedAt ?? null,
    // How the model's numbers have held up: for each band of predicted
    // probability, how many past games landed in it and how many of them the
    // favourite actually won (scripts/calibrate.mjs). The board's working
    // quotes the band the week's pick falls in.
    calibrationBands: calibration?.report?.bands ?? null,
    spentTeams,
    spentCount: Object.keys(spentTeams).length,
    totalTeams: Object.keys(eligible).length,
    // Every eligible team, best first, and what its rating is called. The
    // bench draws these; nothing under src/js/ui reads the teams file itself.
    roster: rosterOf(eligible),
    ratingSource: teams.ratingSource ?? "rating",
    record: outcome.record,
    eliminated: outcome.eliminated,
    // The week of the loss that ended the run, and the loss itself. The UI
    // goes into review on these: nothing more to pick or lock, the deck opened
    // on that week, later weeks marked as never played.
    eliminatedWeek: outcome.eliminatedWeek,
    elimination: eliminationOf(weekByNumber, outcome),
    pathProbability: outcome.probability,
    // Null when the pool grants none, so the UI can simply omit the cell.
    buyBack: rules.buyBacks
      ? {
          total: rules.buyBacks,
          used: outcome.buyBacksUsed,
          left: outcome.buyBacksLeft,
          // The weeks the pool forgives, and - a different list - the weeks it
          // actually had to. `weeks` is a rule; `spent` is what happened.
          weeks: rules.buyBackWeeks,
          spent: outcome.boughtBackWeeks,
        }
      : null,
    conflicts,
    // What the plan ships, and whether this pool is running something else.
    // A slot the rules no longer hold keeps whatever was saved in it: the
    // entry is keyed by week and slot, so dropping a pick a week is a change
    // of what the board shows rather than of what it holds, and putting it
    // back brings the picks back with it.
    ruleDefaults,
    rulesCustom: !sameRules(rules, ruleDefaults),
    updatedAt: odds.updatedAt,
    nextRefreshAt: nextRefresh,
    // The pool's file, for the coach's field (core/equity.js); null, and the
    // field is implied from the lines.
    pool,
  };

  // A pool that is out goes on as the coach's ghost (core/ghost.js): its calls
  // for the weeks after the loss, as kept in the entry, by week. Null while
  // the pool is alive, or out with no call kept yet - and then the weeks after
  // the loss are the coach's account of them, as they always were.
  board.ghost = ghostOf(entry, outcome, weekByNumber);

  // The playoffs the run goes on into, as the search needs them: who plays
  // whom in the regular season still to come, the bracket where it is set,
  // and the ratings its games are priced on. Null for a run that stops at the
  // end of the regular season, which is every run but one a pool extends.
  board.postseason = postseasonSpec({
    plan,
    schedule,
    odds,
    ratings,
    roster,
    form,
    model,
    availability,
    rules,
    currentWeek,
    weekByNumber,
  });

  // The recommendation is the expensive part of a build (a beam search over
  // the remaining weeks), and it depends only on the week, what is locked, and
  // the odds - NOT on the unlocked picks you are still weighing. So it is
  // memoised on those: locking or unlocking re-plans, picking does not.
  const {
    value: cached,
    fresh,
    constraints,
    running: searchRunning = false,
  } = memoisedRecommendation(board, plan, odds, form, allowSearch, planByWeek, {
    calibration,
    availability,
    pool,
  });
  const recommendation = cached ?? {
    picks: {},
    pathProbability: 0,
    shortfalls: [],
    frontier: null,
    ranked: {},
  };
  board.recommendation = recommendation;
  // This week's call across futures, with the pool's numbers laid over it
  // when there are any, and each candidate's teams described the way the
  // week's list describes them. Only for a fresh plan: a stand-in's frontier
  // belongs to the locks it was planned around.
  board.frontier = fresh ? frontierOf(recommendation.frontier, weekByNumber, rules) : null;

  // The coach's board for a week does not move because you locked one of its
  // slots. You lock what the coach said, and a decision taken is no reason for
  // it to change its mind about the week you took it in: the week's calls and
  // the fallbacks behind them move on the odds and the results, and on nothing
  // else you do. So a week holding a lock is ranked from a plan made as if its
  // own slots were open. Every OTHER lock is still a constraint - spending a
  // team is precisely what the rest of the season has to plan around, and the
  // coach's job is to do that - but the week the lock was made in keeps the
  // board it had.
  //
  // A week that has nothing left to decide is not one of them. Where every
  // slot is locked and every lock wrote down what the coach was saying at the
  // time (status.coachRanked, saved by app.js), that record IS the week's
  // board and rankTeams reads it straight back. A plan made fresh for such a
  // week can only disagree with it, and once the week has been played it
  // always does: a search cannot name a team whose game is over, so the board
  // refills with whoever the week has left to play. Week 2 of the live NFL
  // pool was locked on the Buccaneers over the Eagles and read "1. Rams, 2.
  // Giants" by the Monday, beside a call card still correctly badging the
  // Buccaneers - the one disagreement the record exists to prevent.
  //
  // It is also a search nothing else reads: a fully locked week takes its
  // path from its locks, which fill picksPerWeek on their own, so the plan's
  // names for that week are dropped either way.
  //
  // Only where the record is complete, though. A lock saved before rankings
  // were kept has no board of its own to read back, and for those weeks the
  // plan made as if the slots were open is still the best account there is of
  // what the coach had said - which is what it was introduced for.
  //
  // So: one search per upcoming week that holds a lock and has something left
  // to say. For that week the search is the one made before the lock, still
  // under its own key in the cache, so the ordinary case costs nothing at all
  // (memoisedAdvice). A week with no lock is already ranked without reference
  // to one, and the board's own plan answers for it.
  const adviceByWeek = new Map();
  for (const week of board.weeks) {
    if (week.week < currentWeek) continue;
    const locks = week.picks.filter((pick) => pick.status.locked);
    if (locks.length === 0) continue;
    if (
      locks.length === week.picks.length &&
      locks.every((pick) => Array.isArray(pick.status.coachRanked))
    ) {
      continue;
    }
    const advice = memoisedAdvice(
      board,
      plan,
      odds,
      form,
      allowSearch,
      planByWeek,
      { calibration, availability, pool },
      week.week,
    );
    if (advice) adviceByWeek.set(week.week, advice);
  }
  // A search is still owed - the board's plan, a week's advice, or both; app.js
  // schedules it once this board is painted, unless one is already running
  // somewhere else, in which case its landing is what asks for the next build.
  const owed = [...adviceByWeek.values()];
  board.recommendationPending = !fresh || owed.some((advice) => !advice.fresh);
  board.recommendationRunning = Boolean(searchRunning) || owed.some((advice) => advice.running);

  // While a pick is being weighed, the ghosts in the open slots and the "if
  // locked" number come from a preview: the rest of the season re-solved
  // around the picks as if they were locked. Without it the plan went on
  // spending the picked team later - the Jaguars in week 1 and again in week
  // 12 - and the preview priced that path half a point above what the lock
  // then produced. The preview is the lock rehearsed: the search the lock will
  // be answered with, run ahead of it (memoisedPreview), with the exact
  // assignment standing in for the beat it takes - so a tap stays a tap, and
  // "if locked" is the number the lock then shows, to the digit. The committed
  // plan and its number are untouched: they still move only on a lock.
  //
  // The lock rehearsed is the lock the button would make: the slot in hand,
  // when it is one of the picks pending. The other pending picks stay in their
  // slots on screen, but the rehearsal plans around them as the lock will, so
  // the number is the lock's and not the number for locking everything at
  // once (see heldFor).
  const { weighed, target } = targetOf(board, inHand);
  const weighing = weighed.length > 0;
  const rehearsal = weighing
    ? memoisedPreview(
        board,
        plan,
        odds,
        form,
        planByWeek,
        { calibration, availability, pool },
        target && { week: target.week, slot: target.slot },
      )
    : null;
  const preview = rehearsal?.value ?? recommendation;
  // The rehearsal is still out and the assignment stands in for it. app.js
  // builds again when it lands, as it does for a plan (onSearchSettled).
  board.previewPending = Boolean(rehearsal?.pending);
  // The coach's chart draws something else: every pick pending, held at once,
  // so two or three picks pencilled into different weeks compound into one
  // route rather than the chart showing only the one the lock button would
  // take. With one pick pending, or none in hand, the two are the same search.
  const compounding = weighing && target !== null && weighed.length > 1;
  const routeRehearsal = compounding
    ? memoisedPreview(
        board,
        plan,
        odds,
        form,
        planByWeek,
        { calibration, availability, pool },
        null,
      )
    : rehearsal;
  const routePreview = routeRehearsal?.value ?? recommendation;
  board.routePending = compounding && Boolean(routeRehearsal?.pending);
  // The committed frontier answers "what should I take?"; a settled rehearsal
  // answers the more specific "how does the opening I am weighing behave?" In
  // a two-pick week the held slot is fixed and every legal partner is simulated,
  // so this frontier contains the exact pair on the card and its full set of
  // dots. Keep the committed frontier while the rehearsal is still travelling.
  if (fresh && weighing && !board.previewPending && preview.frontier) {
    board.frontier = frontierOf(preview.frontier, weekByNumber, rules);
  }
  // Meanwhile a recent plan is what is painted, not a blank (see
  // memoisedRecommendation). Its badges always show. Its numbers show only if
  // it still fills every open week: a team it planned for a later week may
  // since have been locked into this one, and a path with a week missing reads
  // higher than any real path, not lower. Settled below, once that is known.
  let standInComplete = !fresh && cached !== null;
  // Weeks the search reported short: it ran out of games to take, not out of
  // plan. Late on a Saturday a two-pick week can have one fixture left, and one
  // pick is then the whole of what the week holds. Without this the week and
  // every week after it would drop their numbers, as if the path were unfinished.
  const shortWeeks = new Set(recommendation.shortfalls ?? []);
  // A round still to be set is projected one pick deep whatever the pool asks
  // for: the coach's likeliest team there carries the round's whole chance.
  // In a two-pick week that is a week short by nature, not an unfinished path.
  for (const week of weeks) {
    if (week.bracketPending && week.picks.length > 1) shortWeeks.add(week.week);
  }
  // A playoff round the run reaches with no team left to take - both sides of
  // the Super Bowl spent - is where the run ends, and every number below
  // prices it at nothing rather than leaving it out (deadEndsOf in
  // core/recommend.js). `source` is the plan a figure is read from.
  const deadEndsOf = (source) => new Set(source?.deadEnds ?? recommendation.deadEnds ?? []);
  const deadEnds = deadEndsOf(recommendation);
  for (const week of weeks) {
    week.noTeamLeft = deadEnds.has(week.week) && week.week >= currentWeek;
    if (week.noTeamLeft) shortWeeks.add(week.week);
  }
  /** What a dead end puts on a path: no team, and no way through. */
  const deadEnd = (week) => ({ week: week.week, winProb: 0, result: null });
  /**
   * The coach's likeliest pick for a round nobody knows the games of, as an
   * option the path can carry: its team and the chance the round holds once
   * the run has got there, with no opponent, line or site, because there are
   * none yet. From `source`'s plan when it made a projection, and the board's
   * own plan when it did not (a preview, which has no time to solve a bracket).
   */
  const projectedPick = (week, source) => {
    const entry = source?.projected?.[week.week] ?? recommendation.projected?.[week.week];
    if (!entry?.team) return null;
    return {
      team: entry.team,
      opponent: null,
      site: null,
      conference: roster[entry.team]?.conference ?? "",
      spread: null,
      source: "bracket",
      winProb: entry.winProb,
      tier: confidenceTier(entry.winProb, rules.tiers),
      weeksAhead: Math.max(0, week.week - currentWeek),
      movement: null,
      kickoff: null,
      availability: null,
      pricing: null,
      total: null,
      result: null,
      // How the coach came to it: how often it takes this team there, the
      // others it might, and how often the run reaches the round at all.
      projected: { share: entry.share, reach: entry.reach, picks: entry.picks ?? [] },
    };
  };
  // The path the lock would leave: the locks, then what the rehearsal plans
  // around them. Gathered week by week below and priced as "if locked". Not the
  // path on screen: a second pick pending in another week is shown in its slot,
  // but the lock leaves it unlocked, and the coach plans past it.
  const rehearsalPicks = [];
  // The route the chart draws (routeRehearsal): every pick pending held.
  const routePicks = [];
  // Each week's candidates for its open slots, in board order (see below).
  const suggestionPools = new Map();
  // A run that is over keeps the coach's account of every week after its loss,
  // games since played included (planScope in core/recommend.js).
  const keepsPlayed = planScope(board).played;

  for (const week of board.weeks) {
    // Spent in this week's part of the run: the whole run's, or the regular
    // season's and the playoffs' apart on a fresh slate (spentFor).
    const spentTeams = spentFor(week);
    const lockedTeams = new Set(
      week.picks.filter((pick) => pick.status.locked).map((pick) => pick.team),
    );
    // Teams whose game this week has been played. A pick is a bet on a game
    // still to come, so these are off the menu (see weekOptions) and the coach
    // must not name one: it would badge a row the board disables. Except on a
    // run that is over, where nothing is picked and the coach's calls are an
    // account of the season rather than advice.
    const settledTeams = new Set(
      keepsPlayed
        ? []
        : week.options.filter((option) => option.result).map((option) => option.team),
    );
    // Which plan speaks for this week. A week holding a lock is read off its
    // own advice plan, made as if its slots were open (memoisedAdvice), so
    // what the coach says about the week never depends on what you did in it.
    // Every other week is the board's own plan, which is already ranked
    // without reference to a lock of its own.
    const advice = adviceByWeek.get(week.week) ?? null;
    const source = advice?.value ?? recommendation;
    const obeyed = advice ? advice.constraints : constraints;
    // The one name the advice plan can produce that the week cannot take: the
    // other side of a game a lock has already taken. It never saw the lock, so
    // it had no reason not to name its opponent.
    const lockedOpponents = new Set(
      [...lockedTeams].map((team) => week.optionByTeam.get(team)?.opponent).filter(Boolean),
    );
    // Four names a plan can carry that are not the coach's call for this week:
    // a team locked into another week since the plan was made, a lock the plan
    // was made around that has since been undone (both only from a stand-in,
    // which a fresh search never produces), a game that has been played since -
    // which a cached plan can carry even when it was fresh when made - and the
    // opponent of a lock. None wears the badge.
    const callable = (team) =>
      (spentTeams[team] === undefined || spentTeams[team] === week.week) &&
      !obeyed.has(`${week.week}:${team}`) &&
      !settledTeams.has(team) &&
      !lockedOpponents.has(team);
    const planned = (source.picks[week.week] ?? []).filter(
      (team) =>
        (spentTeams[team] === undefined || spentTeams[team] === week.week) &&
        (lockedTeams.has(team) || callable(team)),
    );
    // And one name it can miss: a lock made since it was planned. On the path
    // a locked slot holds its team, so the locks go first and the plan's own
    // calls fill what is left. A fresh plan already names its locks, so for it
    // this changes nothing but the order.
    const names = [...lockedTeams, ...planned.filter((team) => !lockedTeams.has(team))].slice(
      0,
      week.picks.length,
    );
    // The optimizer's path contains locked teams because they are constraints,
    // not because the coach chose them. Keep that path separate from the calls
    // displayed as advice.
    week.pathRecommendation = names.flatMap((team) => {
      const option = week.optionByTeam.get(team);
      return option ? [{ ...option, tier: confidenceTier(option.winProb, rules.tiers) }] : [];
    });
    // A playoff round nobody knows the games of has no team on the path, only
    // the team the coach would most likely take there, at the chance the round
    // holds once the run has got that far.
    if (week.bracketPending) {
      const projected = projectedPick(week, recommendation);
      week.pathRecommendation = projected ? [projected] : [];
    }
    // A week the ghost has called holds the call, whatever the plan says now:
    // it is what the coach said then, priced at what it said, with how it went.
    week.ghost = ghostWeek(week, board.ghost?.[week.week], rules.tiers);
    if (week.ghost) week.pathRecommendation = week.ghost.options;
    // Short of fixtures rather than short of plan, as the plan speaking for
    // the week reported it.
    const shortOfGames = advice
      ? (advice.value.shortfalls ?? []).includes(week.week)
      : shortWeeks.has(week.week);
    if (
      week.week >= currentWeek &&
      !shortOfGames &&
      week.pathRecommendation.length < week.picks.length
    ) {
      standInComplete = false;
    }
    const liveCalls = week.pathRecommendation.filter((option) => !lockedTeams.has(option.team));
    // What fills the open slots on screen. With nothing being weighed it is
    // the plan's own calls; with a pick pending it is the route re-planned
    // around every pick pending (routePreview, the chart's dashes), so a ghost
    // never names a team picked in any week and the path on screen is one
    // that could actually be locked.
    const heldTeams = new Set(week.picks.filter((pick) => pick.team).map((pick) => pick.team));
    const ghostNames =
      routePreview === recommendation
        ? planned
        : (routePreview.picks[week.week] ?? []).filter(
            (team) =>
              (spentTeams[team] === undefined || spentTeams[team] === week.week) &&
              !settledTeams.has(team),
          );
    const ghosts = ghostNames
      .filter((team) => !heldTeams.has(team))
      .map((team) => week.optionByTeam.get(team))
      .filter(Boolean)
      .map((option) => ({ ...option, tier: confidenceTier(option.winProb, rules.tiers) }));
    // The rehearsal's own week: its locks first and its plan behind them,
    // built the way the committed path is (pathRecommendation), so the number
    // it prices is the number the lock's plan will price. The week's share of
    // that route is kept on the week (rehearsalPath) for the coach's chart,
    // which draws it against the committed route; null when nothing is being
    // weighed and there is no rehearsal.
    week.rehearsalPath = null;
    const plannedFrom = (source) =>
      (source.picks[week.week] ?? []).filter(
        (team) =>
          (spentTeams[team] === undefined || spentTeams[team] === week.week) &&
          !settledTeams.has(team),
      );
    const pathOf = (held, source) =>
      week.week < currentWeek
        ? [...lockedTeams]
        : [...held, ...plannedFrom(source).filter((team) => !held.has(team))].slice(
            0,
            week.picks.length,
          );
    const priced = (team) => {
      const option = week.optionByTeam.get(team);
      if (!option) return null;
      const lock = week.picks.find((pick) => pick.status.locked && pick.team === team);
      return {
        option,
        entry: { week: week.week, winProb: option.winProb, result: lock?.status.result ?? null },
      };
    };
    // A round still to be set rehearses as its projection: the rehearsal's own
    // when it made one, the board's plan's when a preview did not.
    const projectedFrom = (source) => {
      const projected = projectedPick(week, source);
      return projected ? [projected] : [];
    };
    if (rehearsal && deadEndsOf(preview).has(week.week) && week.week >= currentWeek) {
      rehearsalPicks.push(deadEnd(week));
    } else if (rehearsal && week.bracketPending) {
      for (const projected of projectedFrom(preview)) {
        rehearsalPicks.push({ week: week.week, winProb: projected.winProb, result: null });
      }
    } else if (rehearsal) {
      for (const team of pathOf(lockedTeams, preview)) {
        const hit = priced(team);
        if (hit) rehearsalPicks.push(hit.entry);
      }
    }
    if (routeRehearsal && deadEndsOf(routePreview).has(week.week) && week.week >= currentWeek) {
      week.rehearsalPath = [];
      routePicks.push(deadEnd(week));
    } else if (routeRehearsal && week.bracketPending) {
      week.rehearsalPath = projectedFrom(routePreview);
      for (const projected of week.rehearsalPath) {
        routePicks.push({ week: week.week, winProb: projected.winProb, result: null });
      }
    } else if (routeRehearsal) {
      // The chart's route holds this week's pending picks too, as locks would.
      week.rehearsalPath = [];
      for (const team of pathOf(heldTeams, routePreview)) {
        const hit = priced(team);
        if (!hit) continue;
        week.rehearsalPath.push({
          ...hit.option,
          tier: confidenceTier(hit.option.winProb, rules.tiers),
        });
        routePicks.push(hit.entry);
      }
    }
    const weekPlan = planByWeek.get(week.week);
    let next = 0;

    for (const pick of week.picks) {
      if (pick.status.locked) {
        // Snapshot on lock keeps the coach's actual pre-lock call visible. The
        // authored call is a safe fallback for entries locked before snapshots
        // were introduced.
        const historicTeam = pick.status.coachTeam ?? weekPlan?.picks[pick.slot]?.team;
        pick.coachCall = week.optionByTeam.get(historicTeam) ?? null;
      } else {
        pick.coachCall = liveCalls[next] ?? null;
        next += 1;
      }
    }

    const liveCoachTeams = new Set(liveCalls.map((option) => option.team));
    const coachCalls = week.picks.map((pick) => pick.coachCall).filter(Boolean);
    const coachTeams = new Set(coachCalls.map((option) => option.team));
    week.recommended = coachCalls.filter(
      (option, index) =>
        coachCalls.findIndex((candidate) => candidate.team === option.team) === index,
    );

    // The coach's board for the week, best first: the calls above, then the
    // fallbacks behind them (see rankCalls in core/recommend.js). Filtered the
    // way the plan's own names are - a team locked into another week since, a
    // lock a stand-in obeyed, a game already played, the opponent of a lock -
    // because a fallback is still advice and cannot name a team the board will
    // not take.
    //
    // A week with its own advice plan (`advice`) ranks the whole week, locks
    // included, at the ranks the coach gave them: that plan never saw the
    // locks, so its board is the board the week had before you touched it. The
    // numbers there are counted over the plan's whole list, so a name the week
    // cannot take leaves the board without moving the ones around it - the
    // coach's second choice is its second whatever you have ruled out.
    //
    // Everywhere else a lock is ranked no call - the decision is taken - and
    // the board is numbered around the rank each lock was made at (rankTeams).
    // A lock does not take the coach's board off the wall: it keeps the rank it
    // was made at, and a week whose every slot is locked keeps the whole board
    // as it stood - the same history the call card's badge is (coachCall), so
    // the two never disagree about what the coach said.
    const rankByTeam = advice
      ? rankBoard(
          week,
          source.ranked?.[week.week] ?? [],
          // A lock stays on its week's board once its game has been played.
          // The result is the week's history now, and the board is the record
          // of what the coach made of it.
          (team) => lockedTeams.has(team) || callable(team),
        )
      : rankTeams(
          week,
          (source.ranked?.[week.week] ?? []).filter(
            (team) => callable(team) && !lockedTeams.has(team),
          ),
          coachCalls,
        );
    week.coachRanked = [...rankByTeam]
      .sort(([, a], [, b]) => a - b)
      .map(([team, rank]) => {
        const option = week.optionByTeam.get(team);
        return { ...option, tier: confidenceTier(option.winProb, rules.tiers), rank };
      });

    // What an open slot may show, best first: the week's calls, then the rest
    // of the coach's board, then the plan's ghosts. Never a team you hold in
    // this week, its opponent, or - while the run is alive - a game already
    // played. The calls are the gold line's (the committed plan, liveCalls)
    // until a pick is pending somewhere; then they are the route re-planned
    // around it (rehearsalPath), because a team pencilled into week 6 is not
    // one week 13 can still plan on. The gold line and the season number
    // still wait for the lock. The season-wide pass below hands them out
    // (suggestionPools).
    const heldOpponents = new Set(
      [...heldTeams].map((team) => week.optionByTeam.get(team)?.opponent).filter(Boolean),
    );
    const usable = (option, index, all) =>
      all.findIndex((candidate) => candidate.team === option.team) === index &&
      !heldTeams.has(option.team) &&
      !heldOpponents.has(option.team) &&
      (keepsPlayed || !option.result);
    const pencilled =
      week.rehearsalPath && week.week >= currentWeek ? week.rehearsalPath : liveCalls;
    const calls = pencilled.filter(usable);
    const callTeams = new Set(calls.map((option) => option.team));
    suggestionPools.set(week, {
      calls,
      rest: [...week.coachRanked, ...ghosts]
        .filter(usable)
        .filter((option) => !callTeams.has(option.team)),
    });

    for (const pick of week.picks) {
      pick.isRecommended =
        Boolean(pick.team) && !pick.status.locked && liveCoachTeams.has(pick.team);
      // Where the coach ranks the team in the slot, for the card's badge: any
      // name on the coach's board is one the coach put forward.
      pick.coachRank = pick.team ? (rankByTeam.get(pick.team) ?? null) : null;
      pick.suggestion = null;
      for (const option of pick.options) {
        option.isCoach = coachTeams.has(option.team);
        option.coachRank = rankByTeam.get(option.team) ?? null;
      }
    }
  }

  // The suggestions, handed out across the season. Every week's own calls go
  // out first, so an open slot always shows its plan's team for it; a slot
  // whose call you have taken in its own week falls back onto a name no other
  // week is showing, and failing that onto the best team the slot can still
  // take, so a week still to play never reads "No pick yet". A team you hold
  // in any week is shown already: a fallback off the coach's board, which does
  // not move for a pick, must not name it a second time.
  const shownTeams = new Set(
    board.weeks.flatMap((week) => week.picks.map((pick) => pick.team).filter(Boolean)),
  );
  // The ghost's calls stand in their weeks' open slots before anything else is
  // handed out: they are the slots' teams on the ghost's run, played or not.
  for (const week of board.weeks) {
    if (!week.ghost) continue;
    const open = week.picks.filter((pick) => !pick.team);
    week.ghost.options.forEach((option, index) => {
      if (!open[index]) return;
      open[index].suggestion = option;
      shownTeams.add(option.team);
    });
  }
  const handOut = (week, pool, fresh = true) => {
    for (const pick of week.picks) {
      if (pick.team || pick.suggestion) continue;
      const taken = week.picks.map((slot) => slot.suggestion ?? slot).filter((slot) => slot.team);
      const option = pool(pick).find(
        (candidate) =>
          (!fresh || !shownTeams.has(candidate.team)) &&
          !taken.some((slot) => slot.team === candidate.team || slot.opponent === candidate.team),
      );
      if (!option) return;
      pick.suggestion = option;
      shownTeams.add(option.team);
    }
  };
  for (const [week, pools] of suggestionPools) handOut(week, () => pools.calls);
  for (const [week, pools] of suggestionPools) handOut(week, () => pools.rest);
  for (const week of board.weeks) {
    if (week.week < currentWeek) continue;
    handOut(
      week,
      (pick) =>
        pick.options
          .filter((option) => !option.disabled && !option.result)
          .sort((a, b) => b.winProb - a.winProb)
          .map((option) => ({ ...option, tier: confidenceTier(option.winProb, rules.tiers) })),
      false,
    );
  }

  for (const week of board.weeks) {
    // What the slot holds on the season path: the users' team if there is one,
    // else the coach's suggestion. `kind` tells the UI how solid to draw it.
    for (const pick of week.picks) {
      pick.onPath = pick.team
        ? { ...lineOf(pick), kind: pick.status.locked ? "locked" : "picked" }
        : pick.suggestion
          ? { ...lineOf(pick.suggestion), kind: "coach" }
          : null;
    }
    const onPath = week.picks.map((pick) => pick.onPath).filter(Boolean);
    week.pathWinProb = onPath.length
      ? onPath.reduce((total, pick) => total * pick.winProb, 1)
      : null;
    week.pathTier =
      week.pathWinProb === null ? null : confidenceTier(week.pathWinProb, rules.tiers);
  }

  /** A stand-in plan is painted and covers every open week, so its numbers hold. */
  board.recommendationStale = standInComplete;

  // Cumulative chance of being alive after each week on the visible path.
  // Before the current week only committed history counts; from the current
  // week onward this follows picks being weighed plus the coach's open slots.
  // Running the shared survival model on each prefix keeps buy backs and known
  // results identical to the headline calculation.
  const cumulativePicks = [];
  let pathComplete = true;
  for (const week of board.weeks) {
    const weekPath = week.picks.filter((pick) =>
      week.week < board.currentWeek ? pick.status.locked && pick.onPath : pick.onPath,
    );
    if (
      week.week >= board.currentWeek &&
      !shortWeeks.has(week.week) &&
      weekPath.length !== week.picks.length
    ) {
      pathComplete = false;
    }
    cumulativePicks.push(
      ...weekPath.map((pick) => ({
        week: week.week,
        winProb: pick.onPath.winProb,
        result: pick.status.result ?? null,
      })),
    );
    if (week.noTeamLeft && weekPath.length === 0) cumulativePicks.push(deadEnd(week));
    week.seasonWinProb = pathComplete
      ? survival({
          picks: cumulativePicks,
          buyBackWeeks: rules.buyBackWeeks,
          buyBacks: rules.buyBacks,
        }).probability
      : null;
    week.seasonTier =
      week.seasonWinProb === null ? null : confidenceTier(week.seasonWinProb, rules.tiers);
  }

  // Price the path the lock would leave (rehearsalPicks, above). This is a
  // preview only: trying a team must not move the committed headline number.
  // With one pick pending it is the path on screen; with two, it is the path
  // the lock button in hand produces, which is the one thing the number is for.
  const previewOutcome = rehearsal
    ? survival({
        picks: rehearsalPicks,
        buyBackWeeks: rules.buyBackWeeks,
        buyBacks: rules.buyBacks,
      })
    : null;

  // The committed number follows locked history plus the coach's current
  // recommendation. Since that recommendation ignores unlocked picks, this
  // stays still while users compare teams and changes only when one is locked.
  const committedPicks = [];
  for (const week of board.weeks) {
    if (week.week < board.currentWeek) {
      for (const pick of week.picks) {
        if (!pick.status.locked) continue;
        committedPicks.push({
          week: week.week,
          winProb: pick.winProb,
          result: pick.status.result ?? null,
        });
      }
      continue;
    }

    for (const option of week.pathRecommendation) {
      const locked = week.picks.find((pick) => pick.status.locked && pick.team === option.team);
      committedPicks.push({
        week: week.week,
        winProb: option.winProb,
        result: locked?.status.result ?? null,
      });
    }
    if (week.noTeamLeft && week.pathRecommendation.length === 0) committedPicks.push(deadEnd(week));
  }

  const committedOutcome = survival({
    picks: committedPicks,
    buyBackWeeks: rules.buyBackWeeks,
    buyBacks: rules.buyBacks,
  });
  board.pathProbability = committedOutcome.probability;
  // The number is the slot in hand's. A slot in hand with nothing to lock - a
  // lock made a moment ago, an open slot with a pick pending elsewhere - has no
  // lock for it to price, and the readout shows a dash there (ui/pitch.js);
  // the rehearsal still ran, for the ghosts. With no slot in hand at all (the
  // scripts) every pick is held and that is the number, as it always was.
  board.previewPathProbability =
    previewOutcome && (target || !inHand) ? previewOutcome.probability : null;
  // And the route's own number whatever is in hand, for the coach's chart,
  // which draws the route with every pending pick held (rehearsalPath)
  // whichever week is looked at and ends it on this.
  board.rehearsalProbability = routeRehearsal
    ? survival({
        picks: routePicks,
        buyBackWeeks: rules.buyBackWeeks,
        buyBacks: rules.buyBacks,
      }).probability
    : null;

  // The depth chart carries all three truths: crossed-out teams are locked,
  // outlined teams are picked but not yet locked, and ghosted teams are only
  // in the coach's plan.
  board.pickedTeams = {};
  board.plannedTeams = {};
  for (const week of board.weeks) {
    if (week.week < board.currentWeek) continue;
    // On a fresh slate the bench is the part of the run the season is in.
    if (nowWeek && phaseOf(week) !== phaseOf(nowWeek)) continue;
    for (const pick of week.picks) {
      const candidate = pick.onPath;
      if (!candidate || pick.status.result) continue;
      if (candidate.kind === "picked") board.pickedTeams[candidate.team] ??= week.week;
      if (candidate.kind === "coach" && spentTeams[candidate.team] === undefined) {
        board.plannedTeams[candidate.team] ??= week.week;
      }
    }
  }
  board.pickedCount = Object.keys(board.pickedTeams).length;
  board.plannedCount = Object.keys(board.plannedTeams).length;

  // How the ghost has done, and how the coach's calls have done in this pool
  // all season - the weeks it was alive and the weeks after - for the review to
  // quote and for anyone deciding whether the coach has earned its numbers.
  board.ghostRecord = ghostRecordOf(board);
  board.coachRecord = coachRecordOf(board);

  return board;
}

/**
 * The plans the search has produced lately, most recent first, each keyed on
 * everything the search depends on.
 *
 * More than one is kept because a lock and its undo are the common pair: the
 * unlock returns the board to a key that was just seen, so it is answered from
 * here with no search at all. And when the key is new and the caller cannot
 * wait, the closest of these plans stands in (see standInFor). Painting an
 * empty plan there instead made every coach badge, the season number and the
 * gameplan's open rows vanish for the beat between the tap and the search that
 * follows it, then come back.
 */
const CACHE_SIZE = 8;
let recommendationCache = [];

/** No stand-in constraints: every name in the plan is the coach's own call. */
const NO_CONSTRAINTS = new Set();

/**
 * Locks rehearsed (memoisedPreview): the full search run around a board's
 * picks as if they were locked. Kept apart from the plans, so that weighing a
 * dozen teams cannot push the board's own plan out of its cache, and keyed as
 * the plan for the board those locks would make, which is where the lock finds
 * it when it comes (see rehearsed).
 */
let rehearsalCache = [];

/** The slots a search plans around: the locks... */
const isLocked = (pick) => Boolean(pick.status.locked);

/** ...or, rehearsing a lock, the picks with them - what holdPicks holds (core/recommend.js). */
const isHeld = (pick) => Boolean(pick.status.locked || pick.team);

/**
 * The slots a rehearsal holds: the locks, and the one pick a lock would take.
 *
 * The lock button locks the slot in hand and nothing else, so what "if locked"
 * has to price is that slot held with the locks - the other picks on the board
 * are still the coach's to plan around, exactly as the lock will leave them.
 * Holding every pick priced a board with two picks pending at 0.8% "if locked"
 * and 1.0% once the one in hand was locked. With no slot in hand (the scripts,
 * a week whose slot holds nothing to lock) every pick is held, as before: there
 * is no lock button on screen for the number to disagree with.
 *
 * @param {{week:number, slot:number}|null} target
 */
function heldFor(target) {
  if (!target) return isHeld;
  return (pick) =>
    Boolean(pick.status.locked) ||
    (Boolean(pick.team) && pick.week === target.week && pick.slot === target.slot);
}

/**
 * The picks pending on a board, and the one of them in hand - the pick a lock
 * would take - or null when the slot in hand holds none.
 *
 * @param {object} board Far enough along to carry weeks and picks.
 * @param {{week:number, slot:number}|null} inHand
 */
function targetOf(board, inHand) {
  const weighed = board.weeks.flatMap((week) =>
    week.picks.filter((pick) => pick.team && !pick.status.locked),
  );
  const target =
    weighed.find((pick) => pick.week === inHand?.week && pick.slot === inHand?.slot) ?? null;
  return { weighed, target };
}

/**
 * What "if locked" shows for a slot in hand, as one key: the pending pick in
 * that slot, or every pending pick held with no number shown when it holds
 * none (heldFor, and previewPathProbability in buildBoard). app.js compares
 * this across a move of the bracket to know whether the move changes the
 * readout - onto a pending pick, or off it onto a dash.
 *
 * @param {object} board Result of buildBoard().
 * @param {{week:number, slot:number}|null} inHand
 * @returns {string} Empty with nothing pending.
 */
export function previewHolds(board, inHand) {
  const { weighed, target } = targetOf(board, inHand);
  if (weighed.length === 0) return "";
  const held = (target ? [target] : weighed).map((pick) => slotKey(pick.week, pick.slot));
  return `${target ? "hand" : "none"}:${held.join(",")}`;
}

/**
 * The slots a search is constrained by, as the caches key them: which slot
 * holds which team, and how its game went, because a win or a loss changes the
 * path too. `holds` says which slots count.
 */
function locksOf(board, holds) {
  const locks = [];
  for (const week of board.weeks) {
    for (const pick of week.picks) {
      if (!holds(pick)) continue;
      locks.push({
        key: `${week.week}:${pick.slot}:${pick.team}`,
        week: week.week,
        team: pick.team,
        result: pick.status.result ?? "L",
      });
    }
  }
  return locks;
}

/** A plan's key: everything the search depends on but the locks, then the locks. */
function signatureOf(base, locks) {
  return `${base}|${locks.map((lock) => `${lock.key}:${lock.result}`).join(",")}`;
}

/**
 * The authored plan as one more finalist, so the coach never comes back with a
 * path worse than the one in plan.json. A held slot takes its own team instead:
 * the plan is only a proposal for the slots still open.
 */
function seedFor(board, planByWeek, holds) {
  const seed = {};
  for (const week of board.weeks) {
    if (week.week < board.currentWeek) continue;
    const weekPlan = planByWeek.get(week.week);
    seed[week.week] = week.picks.map((pick, slot) =>
      holds(pick) ? pick.team : (weekPlan?.picks[slot]?.team ?? null),
    );
  }
  return seed;
}

/**
 * The plans in hand, newest first, for whoever wants to keep them somewhere
 * this session cannot reach - localStorage, so a cold launch opens on a board
 * that is already planned (store/plans.js).
 *
 * Handed out whole: a plan is only ever reusable under the signature it was
 * made for, and the base and the locks beside it are what let it stand in for
 * a near neighbour (standInFor). The rehearsals are deliberately not here -
 * they are a beat of a tap, not a board.
 *
 * The advice plans are, though (memoisedAdvice): they are plans for this board
 * under a lock set of their own, and without them a cold launch on a week with
 * a lock in it opens on that week's board a name or two short and fills it in
 * a moment later - the very shuffle the advice plan exists to prevent.
 */
export function exportPlans() {
  // Interleaved, newest of each first, because whoever keeps these keeps only
  // the first few (store/plans.js): a board and the advice for the week it has
  // a lock in are one board's worth of plan, and neither is much use alone.
  const plans = [];
  const depth = Math.max(recommendationCache.length, adviceCache.length);
  for (let index = 0; index < depth; index += 1) {
    if (recommendationCache[index]) plans.push({ ...recommendationCache[index] });
    if (adviceCache[index]) plans.push({ ...adviceCache[index] });
  }
  return plans;
}

/**
 * Put plans back, behind whatever this session has worked out for itself.
 *
 * Behind, because a plan made here was made on the inputs in hand, and one
 * read off a disk is only a plan for the signature it names - if the two
 * collide, the live one is the one to keep. Anything malformed is dropped
 * rather than trusted: this is the one place a cached search comes from
 * somewhere that is not the search.
 *
 * @param {Array<{signature:string, base:string, locks:Array, value:object}>} entries
 * @returns {number} How many were taken.
 */
export function importPlans(entries) {
  if (!Array.isArray(entries)) return 0;
  const known = new Set(recommendationCache.map((entry) => entry.signature));
  const taken = [];
  for (const entry of entries) {
    if (typeof entry?.signature !== "string" || typeof entry?.base !== "string") continue;
    if (!Array.isArray(entry.locks) || !entry.value || typeof entry.value !== "object") continue;
    if (known.has(entry.signature)) continue;
    known.add(entry.signature);
    taken.push({
      signature: entry.signature,
      base: entry.base,
      locks: entry.locks,
      value: entry.value,
    });
  }
  recommendationCache = [...recommendationCache, ...taken].slice(0, CACHE_SIZE);
  return taken.length;
}

/** A plan to the front of its cache, the one it replaces (if any) taken out. */
function rememberPlan(entry) {
  recommendationCache = [
    entry,
    ...recommendationCache.filter((kept) => kept.signature !== entry.signature),
  ].slice(0, CACHE_SIZE);
}

function rememberRehearsal(entry) {
  rehearsalCache = [
    entry,
    ...rehearsalCache.filter((kept) => kept.signature !== entry.signature),
  ].slice(0, CACHE_SIZE);
}

/**
 * A week ranked as if its own slots were open (memoisedAdvice). Kept apart
 * from the plans for the same reason the rehearsals are: a board with a lock
 * in it asks for one of these on every build, and they must not push the
 * board's own plan out of its cache.
 *
 * One per week that holds a lock, so it is kept deep enough for a whole
 * season of them and then some. Anything shallower would thrash on a board
 * locked a long way ahead - each build evicting the week before it and
 * searching again for a plan it had a moment ago.
 */
const ADVICE_CACHE_SIZE = 24;
let adviceCache = [];

function rememberAdvice(entry) {
  adviceCache = [entry, ...adviceCache.filter((kept) => kept.signature !== entry.signature)].slice(
    0,
    ADVICE_CACHE_SIZE,
  );
}

/** The locks a week's own board is not planned around: every lock but its own. */
function locksOutside(week) {
  return (pick) => Boolean(pick.status.locked) && pick.week !== week;
}

/**
 * The rehearsal that answers a board, taken out of the rehearsals: its locks
 * are the board's now, and the plan is the board's own.
 */
function rehearsed(signature) {
  const hit = rehearsalCache.find((entry) => entry.signature === signature);
  if (hit) rehearsalCache = rehearsalCache.filter((entry) => entry !== hit);
  return hit ?? null;
}

/**
 * Everything a search depends on but the locks. Two plans with the same base
 * differ only in what is locked, which is what makes one a fair stand-in for
 * the other. The league is part of it: switching swaps every input at once,
 * and two boards must never share a cached path.
 */
function signatureBase(board, plan, odds, form, inputs) {
  return [
    // Which engine would produce this plan. Everything else here describes the
    // board; this describes the search, and without it a plan outlives the code
    // that made it - a deploy that changes the coach's mind is answered out of
    // the old engine's cache until the next odds pull moves the board on
    // (ENGINE_VERSION in core/recommend.js).
    ENGINE_VERSION,
    plan.league ?? "cfb",
    board.currentWeek,
    board.buyBack?.left ?? 0,
    // The rules the pool is running, because they are no longer a property of
    // the file: the settings sheet can change what a pick has to do, which
    // weeks it runs over, how many a week takes and what can be forgiven, and
    // every one of those is a different search. Without them here, flipping a
    // pool to picking losers was answered out of the cache with the plan it
    // had for picking winners - the same teams, at one minus their
    // probabilities.
    board.rules.objective,
    board.rules.startWeek,
    board.rules.endWeek,
    board.rules.picksPerWeek,
    board.rules.doubleWeeks ?? "all",
    board.rules.buyBacks,
    board.rules.buyBackWeeks.join("+"),
    // Who the regular season picks from, and whether January starts afresh:
    // both change what a team is worth spending.
    (board.rules.conferences ?? []).join("+"),
    board.rules.freshPlayoffs ? "fresh" : "season",
    odds.updatedAt,
    Object.keys(odds.lines ?? {}).length,
    // The fit prices every week the market has not posted, so a new one is a
    // different search. Without this a refit would be answered from the cache.
    form?.updatedAt ?? "",
    // So are a new calibration, a new availability report and a new read on
    // the pool: each changes what the search is scoring.
    inputs.calibration?.fittedAt ?? "",
    inputs.availability?.updatedAt ?? "",
    inputs.pool?.updatedAt ?? "",
    // The ghost's calls spend teams the way locks do (core/ghost.js), so a new
    // one is a new search for a pool that is out.
    Object.entries(board.ghost ?? {})
      .map(([week, call]) => `${week}:${call.teams.join("+")}`)
      .join(","),
  ].join("|");
}

/** The quick previews standing in while a rehearsal is out, keyed as the rehearsals are. */
let previewCache = [];

/**
 * The season re-solved around the picks being weighed as if they were locked.
 *
 * This used to be the exact assignment alone, and the lock the full search,
 * and the two could disagree: the assignment is exact on today's numbers, and
 * the full search's frontier judges the week on the clock across futures
 * instead, so a pick weighed a week or two out read 4.1% "if locked" and 3.9%
 * once locked. So the preview is the lock rehearsed: the request the lock will
 * make - the picks held as locks, the same seed, the whole search - handed to
 * the worker as a plan is and kept under the signature that board will have,
 * where memoisedRecommendation finds it. The number shown while weighing is
 * the number the lock produces, to the digit, and the lock itself is answered
 * from the rehearsal with no search owed.
 *
 * The exact assignment still answers in the millisecond a tap has (see
 * recommendPath's `quick`), standing in until the rehearsal lands; `pending`
 * says so, and app.js builds again when it does. Without a worker to hand the
 * rehearsal to - the scripts, a browser that could not start one - the
 * assignment is the whole of the preview, as it was: the full search run
 * inline on every tap would be felt as one.
 *
 * Null for an eliminated entry, which has nothing left to preview.
 *
 * @param {{week:number, slot:number}|null} target The slot the lock would
 *   take (see heldFor). Null holds every pick.
 * @returns {{value: object, pending: boolean}|null}
 */
function memoisedPreview(board, plan, odds, form, planByWeek, inputs, target = null) {
  if (board.eliminated) return null;
  const holds = heldFor(target);
  const base = signatureBase(board, plan, odds, form, inputs);
  const locks = locksOf(board, holds);
  const signature = signatureOf(base, locks);

  // Rehearsed already - or planned already: a pick undone and made again finds
  // the plan its lock made, which is the same answer.
  const made =
    recommendationCache.find((entry) => entry.signature === signature) ??
    rehearsalCache.find((entry) => entry.signature === signature);
  if (made) return { value: made.value, pending: false };

  const runner = searchRunner();
  if (runner) {
    handOff(runner, {
      signature,
      request: searchRequestFor(board, seedFor(board, planByWeek, holds), { holdPicks: holds }),
      keep: (value) => rememberRehearsal({ signature, base, locks, value }),
      rehearsal: true,
    });
  }

  const hit = previewCache.find((entry) => entry.signature === signature);
  const value = hit?.value ?? recommendForBoard(board, null, { holdPicks: holds, quick: true });
  if (!hit) previewCache = [{ signature, value }, ...previewCache].slice(0, CACHE_SIZE);
  return { value, pending: running.has(signature) };
}

/**
 * The coach's board for one week, planned as if that week's slots were open.
 *
 * A lock is a decision, and the coach works around the decisions you have
 * taken - in every week but the one you took them in. There, the lock would be
 * re-planning the very advice it was following: lock the coach's own first
 * call in a two-pick week and the week's second call kept its place while the
 * fallbacks behind it were re-ranked around a slot that was no longer open, so
 * the coach's third choice for the week changed the moment you agreed with its
 * first. Ranked from here instead, the week keeps its whole board - the locks
 * sitting at the ranks the coach gave them - and only the odds and the results
 * move it.
 *
 * The same search as a plan's, under its own key: every lock but this week's.
 * For the week on the clock with nothing locked ahead, that key is the plan
 * made before the lock, which the cache still has, so the common case searches
 * nothing. Otherwise it is handed off like any other search, with the closest
 * plan standing in until it lands (standInFor), and `fresh` says which.
 *
 * Null for an eliminated entry - the coach has stood down - and for a board
 * with no plan to stand in either, where the caller keeps what it had.
 *
 * @param {number} week The week to rank.
 * @returns {{value: object, fresh: boolean, running: boolean,
 *            constraints: Set<string>}|null}
 */
function memoisedAdvice(board, plan, odds, form, allowSearch, planByWeek, inputs, week) {
  if (board.eliminated) return null;
  const holds = locksOutside(week);
  const base = signatureBase(board, plan, odds, form, inputs);
  const locks = locksOf(board, holds);
  const signature = signatureOf(base, locks);

  const made =
    recommendationCache.find((entry) => entry.signature === signature) ??
    adviceCache.find((entry) => entry.signature === signature);
  if (made) {
    return { value: made.value, fresh: true, running: false, constraints: NO_CONSTRAINTS };
  }

  const standIn = () => {
    const { value, constraints } = standInFor(base, locks, [
      ...recommendationCache,
      ...adviceCache,
    ]);
    return value ? { value, fresh: false, running: running.has(signature), constraints } : null;
  };

  if (!allowSearch) return standIn();

  const runner = searchRunner();
  if (runner) {
    handOff(runner, {
      signature,
      request: searchRequestFor(board, seedFor(board, planByWeek, holds), { holdPicks: holds }),
      keep: (value) => rememberAdvice({ signature, base, locks, value }),
      // Not what startup waits for: the board's own plan is, and a week's
      // board stands in from the closest plan meanwhile, exactly as it does
      // while the plan itself is out.
      rehearsal: true,
    });
    return standIn();
  }

  const value = recommendForBoard(board, seedFor(board, planByWeek, holds), { holdPicks: holds });
  rememberAdvice({ signature, base, locks, value });
  return { value, fresh: true, running: false, constraints: NO_CONSTRAINTS };
}

/**
 * @returns {{value: object|null, fresh: boolean, constraints: Set<string>}}
 *   `fresh` is false when the plan is a stand-in, or there is none, and a
 *   search is still owed. `constraints` lists, as "week:team", the locks the
 *   stand-in was planned around that are no longer locked: the plan's name for
 *   that week is a lock it obeyed, not a call it made, and must not be shown
 *   as one.
 */
function memoisedRecommendation(board, plan, odds, form, allowSearch, planByWeek, inputs = {}) {
  // An eliminated entry is planned like any other. The coach used to stand
  // down here, and the board that was left said only what had happened - which
  // is half of what a review is for. The other half is the season the run did
  // not get to play: the weeks after the loss are the teams it would have
  // spent and what each of them was worth, and that is a plan, made the same
  // way, over the teams the run had not burned.
  //
  // Nothing about it is a pick. The entry is out either way - the loss is in
  // the history the number is taken over, so the season figure stays at nought
  // and the flag still reads Out (survival in core/survival.js) - and every
  // surface that shows these weeks draws them as the coach's, in the pencil
  // the board keeps for a suggestion, on weeks it labels "not played".

  // The locked slots are the search's constraints. The result rides along in
  // the key because a win or a loss changes the path too.
  const locks = locksOf(board, isLocked);
  const base = signatureBase(board, plan, odds, form, inputs);
  const signature = signatureOf(base, locks);

  // A plan made already - or a lock rehearsed while its pick was being weighed
  // (memoisedPreview): the same search under the same key, and the board's own
  // plan now, so the lock is answered from it and searches nothing.
  const hit =
    recommendationCache.find((entry) => entry.signature === signature) ?? rehearsed(signature);
  if (hit) {
    // To the front, so the two plans a toggle flips between outlive the rest.
    rememberPlan(hit);
    return { value: hit.value, fresh: true, constraints: NO_CONSTRAINTS };
  }

  if (!allowSearch) return standInFor(base, locks);

  // The authored plan competes as one more finalist, so the coach never comes
  // back with a path worse than the one in plan.json. A locked slot takes the
  // locked team instead: the plan is only a proposal for the slots still open.
  const seed = seedFor(board, planByWeek, isLocked);

  // Somewhere to run it that is not this thread (core/search.js). The board
  // comes back with whatever plan it has - a recent one standing in, or none -
  // exactly as it does when a caller cannot wait, and the answer arrives as a
  // second build once the search lands. `running` is what tells the caller not
  // to schedule its own retry: the search is already on its way.
  const runner = searchRunner();
  if (runner) {
    handOff(runner, {
      signature,
      request: searchRequestFor(board, seed),
      keep: (value) => rememberPlan({ signature, base, locks, value }),
    });
    return { ...standInFor(base, locks), running: true };
  }

  const value = recommendForBoard(board, seed);
  rememberPlan({ signature, base, locks, value });
  return { value, fresh: true, constraints: NO_CONSTRAINTS };
}

/**
 * Searches on the wire, by signature, so one board's renders ask once. A
 * rehearsal (memoisedPreview) is marked as one, so that startup can wait on
 * the plan without waiting on it.
 */
const running = new Map();

/**
 * Send a search off and keep what comes back, where `keep` says.
 *
 * A failure is not reported anywhere: whoever installed the runner takes it
 * back out on the way past (see worker-search.js), so the build that follows
 * this one finds no runner and searches inline. The board is never left without
 * an answer, only ever without one yet.
 */
function handOff(runner, { signature, request, keep, rehearsal = false }) {
  if (running.has(signature)) return;

  const pending = runner(request)
    .then((value) => {
      if (value) keep(value);
    })
    .catch(() => {
      /* inline next time round */
    })
    .finally(() => {
      running.delete(signature);
      announceSearchSettled();
    });

  running.set(signature, { pending, rehearsal });
}

/**
 * Every handed-off search that is still out, as one promise.
 *
 * For startup, which has a layer over the board and would rather hold it there
 * than reveal a board with no plan on it and fill it in a moment later. The
 * rehearsal behind a saved pick's "if locked" number is not waited on unless
 * asked for: the quick preview stands in for it there, as it does in play.
 */
export function searchesSettled({ rehearsals = false } = {}) {
  return Promise.allSettled(
    [...running.values()]
      .filter((search) => rehearsals || !search.rehearsal)
      .map((search) => search.pending),
  );
}

/**
 * The cached plan that stands in while the search for the current board waits.
 *
 * Preferred is a plan made under a subset of the current locks, the largest
 * such: every slot it planned freely is still free, so each of its calls is a
 * call the coach actually made. That is the plan from before a lock when the
 * lock is undone, or from before the latest lock when another is added. With no
 * subset to hand (the page opened with these locks already in place, say) the
 * most recent plan for the same base stands in, and its former locks come back
 * as constraints so those weeks show no call rather than the wrong one. A plan
 * for another base - another league, other odds - never stands in.
 *
 * @param {Array} [pool] The plans to choose from. The board's own by default;
 *   a week's advice adds the advice plans, which are plans for the same board
 *   under a lock set of their own (memoisedAdvice).
 */
function standInFor(base, locks, pool = recommendationCache) {
  const current = new Set(locks.map((lock) => lock.key));
  const candidates = pool.filter((entry) => entry.base === base);
  if (candidates.length === 0) return { value: null, fresh: false, constraints: NO_CONSTRAINTS };

  // Stable sort, so among equal sizes the more recent plan keeps its place.
  const subsets = candidates
    .filter((entry) => entry.locks.every((lock) => current.has(lock.key)))
    .sort((a, b) => b.locks.length - a.locks.length);
  const chosen = subsets[0] ?? candidates[0];
  const constraints = new Set(
    chosen.locks
      .filter((lock) => !current.has(lock.key))
      .map((lock) => `${lock.week}:${lock.team}`),
  );
  return { value: chosen.value, fresh: false, constraints };
}

/**
 * The coach's frontier for the board: each candidate's teams as the week's
 * list describes them. The pool's leverage is already on it - the engine lays
 * the field over the candidates before it names the call (core/recommend.js).
 * Null when there is nothing open to decide.
 */
function frontierOf(frontier, weekByNumber, rules) {
  if (!frontier) return null;
  const week = weekByNumber.get(frontier.week);
  if (!week) return null;

  return {
    ...frontier,
    candidates: frontier.candidates.map((candidate) => ({
      ...candidate,
      preferred: candidate.preferred ?? candidate.chosen,
      options: candidate.teams
        .map((team) => week.optionByTeam.get(team))
        .filter(Boolean)
        .map((option) => ({ ...option, tier: confidenceTier(option.winProb, rules.tiers) })),
    })),
  };
}

/**
 * The ghost's calls a board shows (core/ghost.js): a pool that is out, the
 * weeks of its run after the loss, each kept call that is a call. Null where
 * there are none.
 */
function ghostOf(entry, outcome, weekByNumber) {
  if (!outcome.eliminated || !Number.isFinite(outcome.eliminatedWeek)) return null;
  const calls = {};
  for (const [at, call] of Object.entries(entry?.ghost ?? {})) {
    const week = Number(at);
    if (week <= outcome.eliminatedWeek || !weekByNumber.has(week) || !validCall(call)) continue;
    calls[week] = call;
  }
  return Object.keys(calls).length ? calls : null;
}

/**
 * One week of the ghost's run, as the board draws it: the teams it called,
 * each as the week's list describes it but at the chance the coach put it at
 * when it called it, and how the week went. Null for a week it has no call in,
 * or one whose call names a team with no game that week.
 */
function ghostWeek(week, call, tiers) {
  if (!call) return null;
  const options = call.teams.flatMap((team, index) => {
    const option = week.optionByTeam.get(team);
    if (!option) return [];
    const said = Number.isFinite(call.probs?.[index]) ? call.probs[index] : option.winProb;
    return [
      {
        ...option,
        winProb: said,
        tier: confidenceTier(said, tiers),
        ghost: true,
        // Made after its game, from the lines it would have had (core/ghost.js).
        rebuilt: !call.live,
      },
    ];
  });
  if (options.length === 0) return null;
  const results = options.map((option) => option.result ?? null);
  return {
    options,
    rebuilt: !call.live,
    result: results.some((result) => result === "L")
      ? "L"
      : results.every((result) => result === "W")
        ? "W"
        : null,
  };
}

/**
 * The ghost's record: how many of its weeks it won and lost, the ones still
 * to be played, how many of its calls were rebuilt after the fact, and the
 * week it would itself have gone out - its first loss. Null with no ghost.
 */
function ghostRecordOf(board) {
  const weeks = board.weeks.filter((week) => week.ghost);
  if (weeks.length === 0) return null;
  const lost = weeks.filter((week) => week.ghost.result === "L");
  return {
    won: weeks.filter((week) => week.ghost.result === "W").length,
    lost: lost.length,
    pending: weeks.filter((week) => week.ghost.result === null).length,
    rebuilt: weeks.filter((week) => week.ghost.rebuilt).length,
    weeks: weeks.length,
    outWeek: lost[0]?.week ?? null,
  };
}

/**
 * The coach's own record in this pool: every week it made a call that has been
 * played, graded on that call rather than on what the pool locked. Alive, the
 * call is the one each lock saved (status.coachTeam), at the price its game
 * closed at; out, it is the ghost's, at the price the coach put it at. A pool
 * whose locks were made before calls were saved has fewer weeks to show.
 *
 * What it is for: whether the coach's numbers are earned. Calls it put at 80%
 * should come through about four times in five, and a coach that is reliably
 * worse than it says is one whose picks are leaning on teams it overrates.
 * Read it with its count - a season is a handful of calls, and a handful
 * proves little either way.
 *
 * @returns {{calls:number, won:number, lost:number, said:number,
 *   brier:number, weeks:Array<{week:number, teams:string[], said:number,
 *   result:"W"|"L", ghost:boolean}>}|null}
 */
function coachRecordOf(board) {
  const weeks = [];
  for (const week of board.weeks) {
    let options;
    let ghost = false;
    if (week.ghost) {
      options = week.ghost.options;
      ghost = true;
    } else {
      const called = week.picks
        .filter((pick) => pick.status.locked && pick.status.coachTeam)
        .map((pick) => week.optionByTeam.get(pick.status.coachTeam))
        .filter(Boolean);
      // A week counts only where every slot saved the coach's call: half a
      // week's call is not the call.
      if (called.length !== week.picks.length) continue;
      options = called;
    }
    const results = options.map((option) => option.result ?? null);
    if (results.some((result) => result === null)) continue;
    weeks.push({
      week: week.week,
      teams: options.map((option) => option.team),
      said: options.reduce((product, option) => product * option.winProb, 1),
      result: results.every((result) => result === "W") ? "W" : "L",
      ghost,
    });
  }
  if (weeks.length === 0) return null;
  const won = weeks.filter((entry) => entry.result === "W").length;
  return {
    calls: weeks.length,
    won,
    lost: weeks.length - won,
    said: weeks.reduce((total, entry) => total + entry.said, 0) / weeks.length,
    brier:
      weeks.reduce(
        (total, entry) => total + (entry.said - (entry.result === "W" ? 1 : 0)) ** 2,
        0,
      ) / weeks.length,
    weeks,
  };
}

/**
 * What ended the run: the week, and the locked loss (or losses, in a two-pick
 * league) in it. Null while the entry is alive.
 */
function eliminationOf(weekByNumber, outcome) {
  if (!outcome.eliminated) return null;
  const week = weekByNumber.get(outcome.eliminatedWeek);
  const losses = (week?.picks ?? [])
    .filter((pick) => pick.status.locked && pick.status.result === "L")
    .map((pick) => ({ team: pick.team, opponent: pick.opponent, site: pick.site }));
  return { week: outcome.eliminatedWeek, losses };
}

/**
 * Where the coach ranks each team this week, by name: the live board for the
 * open slots, with the locks holding the ranks they were locked at.
 *
 * app.js stores the week's ranking with a lock (status.coachRanked) the way it
 * stores the call (status.coachTeam), so a locked week reads back the board as
 * it stood when each lock was made. While a slot is still open the live names
 * are numbered around the ranks the locks hold: the coach's second choice
 * stays the second whoever took the first. A lock saved before snapshots were
 * kept falls back on the coach's calls, in slot order, the one rank the board
 * can still vouch for; a lock the coach never ranked wears none.
 *
 * Once every slot is locked the snapshots are MERGED rather than the latest
 * one taken whole. The latest is the most current reading, so it leads, and
 * the earlier ones extend it. They have to: the coach's live board is twice
 * what the week still has to call (rankCalls in core/recommend.js), so it
 * shrinks as the slots fill, and the last lock of a two-pick week therefore
 * saves a SHORTER board than the first. Taking the latest alone showed three
 * names for a fully locked two-pick week where the first lock had recorded all
 * four - the week read as though the coach had had less to say about it than
 * about every week still open.
 *
 * @param {object} week
 * @param {string[]} liveNames The coach's live ranking for the week's open
 *   slots, best first (rankCalls in core/recommend.js, filtered).
 * @param {object[]} coachCalls The coach's calls for the week's slots.
 * @returns {Map<string, number>} Team to 1-based rank, ranked teams only,
 *   every one of them in the week's list.
 */
/**
 * The week's board as one plan gave it, numbered from one.
 *
 * For a week with an advice plan of its own (memoisedAdvice), where the names
 * arrive already ranked and already carry the locks at the ranks the coach
 * gave them. Nothing is merged in: that is the whole point of the plan, and a
 * lock's saved snapshot has nothing to add to a board the lock did not move.
 *
 * A name the week cannot take is counted and then dropped rather than skipped,
 * so the ranks below it keep their numbers. Lock a team's opponent and the team
 * leaves the board, but the coach's second choice is still numbered second: no
 * rank on the board moves for anything the user does.
 *
 * @param {object} week
 * @param {string[]} names The coach's ranking for the week, best first.
 * @param {(team:string) => boolean} takeable Whether the week can still hold
 *   the team, and so whether it belongs on the board at all.
 * @returns {Map<string, number>} Team to 1-based rank, every one of them in
 *   the week's list.
 */
function rankBoard(week, names, takeable) {
  const ranks = new Map();
  const seen = new Set();
  let rank = 0;
  for (const team of names) {
    if (seen.has(team) || !week.optionByTeam.has(team)) continue;
    seen.add(team);
    rank += 1;
    if (takeable(team)) ranks.set(team, rank);
  }
  return ranks;
}

function rankTeams(week, liveNames, coachCalls) {
  const ranks = new Map();
  const listed = (team) => week.optionByTeam.has(team);
  const locked = week.picks.filter((pick) => pick.status.locked);
  const snapshotOf = (pick) =>
    Array.isArray(pick.status.coachRanked) ? pick.status.coachRanked : null;

  if (locked.length === week.picks.length) {
    const snapshots = locked
      .filter((pick) => snapshotOf(pick))
      .sort((a, b) => (b.status.at ?? 0) - (a.status.at ?? 0))
      .map(snapshotOf);
    const names = snapshots.length ? snapshots.flat() : coachCalls.map((option) => option.team);
    for (const team of names) {
      if (listed(team) && !ranks.has(team)) ranks.set(team, ranks.size + 1);
    }
    return ranks;
  }

  const taken = new Set();
  for (const pick of locked) {
    const at = snapshotOf(pick)?.indexOf(pick.team) ?? -1;
    if (at < 0 || taken.has(at + 1) || !listed(pick.team)) continue;
    ranks.set(pick.team, at + 1);
    taken.add(at + 1);
  }
  let next = 1;
  for (const team of liveNames) {
    if (!listed(team) || ranks.has(team)) continue;
    while (taken.has(next)) next += 1;
    ranks.set(team, next);
    taken.add(next);
  }
  return ranks;
}

function clampWeek(week, total) {
  return Math.min(Math.max(Math.round(week) || 1, 1), total);
}
