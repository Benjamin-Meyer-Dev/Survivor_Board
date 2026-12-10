#!/usr/bin/env node
/**
 * The pool rules a board can be given from the settings sheet.
 *
 * Two halves. First core/rules.js on its own: what it does with an override
 * that is missing, absurd, hand-edited or from an older version of the app.
 * The rules arrive from a shared document that anything may have written, and
 * the promise is that no value in it can produce a board that does not work -
 * so every clamp is checked here rather than trusted in the UI, which is only
 * one of the ways a rule can arrive.
 *
 * Then the same overrides through buildBoard, because a clamped rule that does
 * not reach the model is no rule at all: the objective has to re-price the
 * week, the picks-per-week has to change what a week holds, and the buy back
 * has to decide whether a loss ends the run.
 */

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

import { buildBoard, rulesOf, lineKey, slotKey } from "../src/js/core/plan.js";
import {
  mergeRules,
  sameRules,
  onlyEditable,
  coverWeeks,
  picksFor,
  EDITABLE_RULES,
  MAX_PICKS_PER_WEEK,
  MAX_BUY_BACKS,
} from "../src/js/core/rules.js";
import { CONFIG } from "../src/js/config.js";
import { atKickoff } from "./lib/feed.mjs";

// ---------------------------------------------------------------------------
// core/rules.js
// ---------------------------------------------------------------------------

const weeks18 = Array.from({ length: 18 }, (_, index) => index + 1);
const nflRules = {
  startWeek: 1,
  endWeek: 18,
  picksPerWeek: 1,
  buyBacks: 1,
  buyBackWeeks: [1, 2],
};

// Nothing saved: the plan's own rules, untouched.
assert.deepEqual(mergeRules(nflRules, null, weeks18), {
  objective: "win",
  startWeek: 1,
  endWeek: 18,
  picksPerWeek: 1,
  doubleWeeks: null,
  buyBacks: 1,
  buyBackWeeks: [1, 2],
  freshPlayoffs: false,
  conferences: null,
});

// Doubles for an opening stretch, then singles. A count of the run's weeks
// from its start, at least one and short of the whole run - the whole run is
// what null says - and nothing at all in a one-pick pool.
const twoPick = { ...nflRules, picksPerWeek: 2 };
assert.equal(mergeRules(twoPick, null, weeks18).doubleWeeks, null, "every week, by default");
assert.equal(mergeRules(twoPick, { doubleWeeks: 4 }, weeks18).doubleWeeks, 4);
assert.equal(mergeRules(twoPick, { doubleWeeks: "6" }, weeks18).doubleWeeks, 6);
assert.equal(mergeRules(twoPick, { doubleWeeks: 0 }, weeks18).doubleWeeks, 1);
assert.equal(mergeRules(twoPick, { doubleWeeks: 18 }, weeks18).doubleWeeks, null);
assert.equal(mergeRules(twoPick, { doubleWeeks: 99 }, weeks18).doubleWeeks, null);
assert.equal(mergeRules(twoPick, { doubleWeeks: "most" }, weeks18).doubleWeeks, null);
assert.equal(
  mergeRules({ ...twoPick, doubleWeeks: 5 }, { doubleWeeks: null }, weeks18).doubleWeeks,
  null,
  "a pool can take a plan's doubles back to the whole run",
);
assert.equal(
  mergeRules({ ...twoPick, doubleWeeks: 5 }, { doubleWeeks: "x" }, weeks18).doubleWeeks,
  5,
  "and junk falls back to the plan's",
);
assert.equal(mergeRules(nflRules, { doubleWeeks: 4 }, weeks18).doubleWeeks, null, "one a week");
assert.equal(
  mergeRules(twoPick, { startWeek: 10, endWeek: 13, doubleWeeks: 4 }, weeks18).doubleWeeks,
  null,
  "a count as long as the run is the whole run",
);
// And what a week takes, from them.
const opening = { picksPerWeek: 2, startWeek: 3, doubleWeeks: 2 };
assert.deepEqual(
  [3, 4, 5, 6].map((week) => picksFor(opening, week)),
  [2, 2, 1, 1],
);
assert.equal(picksFor({ picksPerWeek: 2, startWeek: 1, doubleWeeks: null }, 17), 2);
assert.equal(picksFor({ picksPerWeek: 1, startWeek: 1, doubleWeeks: 3 }, 2), 1);

// The playoffs on a fresh slate, only when said plainly.
assert.equal(mergeRules(nflRules, { freshPlayoffs: true }, weeks18).freshPlayoffs, true);
assert.equal(mergeRules(nflRules, { freshPlayoffs: "yes" }, weeks18).freshPlayoffs, false);
assert.equal(
  mergeRules({ ...nflRules, freshPlayoffs: true }, { freshPlayoffs: false }, weeks18).freshPlayoffs,
  false,
);

// The conferences a regular season picks from: the plan's, narrowed, in the
// plan's order, and never none.
const collegeRules = { ...nflRules, picksPerWeek: 2, conferences: ["SEC", "Big Ten", "Big 12"] };
assert.deepEqual(mergeRules(collegeRules, null, weeks18).conferences, ["SEC", "Big Ten", "Big 12"]);
assert.deepEqual(mergeRules(collegeRules, { conferences: ["SEC"] }, weeks18).conferences, ["SEC"]);
assert.deepEqual(
  mergeRules(collegeRules, { conferences: ["Big 12", "SEC"] }, weeks18).conferences,
  ["SEC", "Big 12"],
);
assert.deepEqual(
  mergeRules(collegeRules, { conferences: ["Pac-12"] }, weeks18).conferences,
  ["SEC", "Big Ten", "Big 12"],
  "a list of nothing the plan knows is all of them",
);
assert.deepEqual(mergeRules(collegeRules, { conferences: [] }, weeks18).conferences, [
  "SEC",
  "Big Ten",
  "Big 12",
]);
assert.deepEqual(mergeRules(collegeRules, { conferences: "SEC" }, weeks18).conferences, [
  "SEC",
  "Big Ten",
  "Big 12",
]);

// A plan that offers more conferences than it plays (the college plan offers
// every FBS one): any it offers can be chosen, in the order it offers them,
// and a pool that has said nothing - or nothing it knows - plays its own.
const offeringRules = {
  ...collegeRules,
  conferenceChoices: ["SEC", "Big Ten", "Big 12", "ACC", "Pac-12"],
};
assert.deepEqual(mergeRules(offeringRules, null, weeks18).conferences, [
  "SEC",
  "Big Ten",
  "Big 12",
]);
assert.deepEqual(
  mergeRules(offeringRules, { conferences: ["Pac-12", "SEC"] }, weeks18).conferences,
  ["SEC", "Pac-12"],
);
assert.deepEqual(
  mergeRules(offeringRules, { conferences: ["MAC"] }, weeks18).conferences,
  ["SEC", "Big Ten", "Big 12"],
  "a list of nothing the plan offers is the plan's own",
);
assert.deepEqual(mergeRules(offeringRules, { conferences: [] }, weeks18).conferences, [
  "SEC",
  "Big Ten",
  "Big 12",
]);

// An override wins, key by key, and says nothing about the keys it omits.
assert.equal(mergeRules(nflRules, { objective: "lose" }, weeks18).objective, "lose");
assert.equal(mergeRules(nflRules, { objective: "lose" }, weeks18).picksPerWeek, 1);
assert.equal(mergeRules(nflRules, { picksPerWeek: 2 }, weeks18).picksPerWeek, 2);
assert.equal(mergeRules(nflRules, { objective: "sideways" }, weeks18).objective, "win");
assert.equal(mergeRules({}, {}, weeks18).picksPerWeek, 2, "the default pool takes two a week");

// Picks a week has a floor of one - a week that holds nothing is not a pool -
// and a ceiling the sheet also offers.
assert.equal(mergeRules(nflRules, { picksPerWeek: 0 }, weeks18).picksPerWeek, 1);
assert.equal(mergeRules(nflRules, { picksPerWeek: -4 }, weeks18).picksPerWeek, 1);
assert.equal(mergeRules(nflRules, { picksPerWeek: 99 }, weeks18).picksPerWeek, MAX_PICKS_PER_WEEK);
assert.equal(mergeRules(nflRules, { picksPerWeek: 2.7 }, weeks18).picksPerWeek, 2);
assert.equal(mergeRules(nflRules, { picksPerWeek: "2" }, weeks18).picksPerWeek, 2);
assert.equal(mergeRules(nflRules, { picksPerWeek: "many" }, weeks18).picksPerWeek, 1);
assert.equal(mergeRules(nflRules, { picksPerWeek: null }, weeks18).picksPerWeek, 1);

// The run of weeks the pool plays. Inside the season, and never back to
// front: an end before the start collapses onto the start, because a pool
// always plays at least the week it begins in.
assert.equal(mergeRules(nflRules, { startWeek: 5 }, weeks18).startWeek, 5);
assert.equal(mergeRules(nflRules, { endWeek: 12 }, weeks18).endWeek, 12);
assert.equal(mergeRules(nflRules, { startWeek: 0 }, weeks18).startWeek, 1);
assert.equal(mergeRules(nflRules, { startWeek: 99 }, weeks18).startWeek, 18);
assert.equal(mergeRules(nflRules, { endWeek: 99 }, weeks18).endWeek, 18);
assert.equal(mergeRules(nflRules, { endWeek: 0 }, weeks18).endWeek, 1);
assert.equal(mergeRules(nflRules, { startWeek: 10, endWeek: 4 }, weeks18).endWeek, 10);
assert.equal(mergeRules(nflRules, { startWeek: "6" }, weeks18).startWeek, 6);
assert.equal(mergeRules(nflRules, { startWeek: "opening day" }, weeks18).startWeek, 1);
assert.equal(
  mergeRules({ picksPerWeek: 2, weeks: 13 }, null, []).endWeek,
  13,
  "with no calendar, a plan's own count of its weeks is the end of the run",
);

// The run is the calendar as far as every other rule is concerned: a buy back
// on a week the pool does not play is a buy back on a week that does not exist.
assert.deepEqual(
  mergeRules(nflRules, { startWeek: 3, buyBackWeeks: [1, 2, 4] }, weeks18).buyBackWeeks,
  [4],
);
assert.equal(
  mergeRules(nflRules, { startWeek: 3 }, weeks18).buyBacks,
  0,
  "and a cushion with nowhere left to spend itself is no cushion",
);

// Buy back weeks: only weeks the season has, each once, in order.
assert.deepEqual(mergeRules(nflRules, { buyBackWeeks: [3, 1, 3] }, weeks18).buyBackWeeks, [1, 3]);
assert.deepEqual(mergeRules(nflRules, { buyBackWeeks: [19, 0, -2] }, weeks18).buyBackWeeks, []);
assert.deepEqual(
  mergeRules(nflRules, { buyBackWeeks: "week one" }, weeks18).buyBackWeeks,
  [1, 2],
  "an override that is not a list at all is no override: the plan's weeks stand",
);
assert.deepEqual(
  mergeRules(nflRules, { buyBackWeeks: [2, 1] }, []).buyBackWeeks,
  [1, 2],
  "with no calendar to check against, the plan's own run stands in for one",
);

// A buy back needs a week to spend itself in, so the weeks are its ceiling.
// This is the one rule the two fields can contradict, and it can only resolve
// one way: a cushion that could never apply is not a cushion.
assert.equal(mergeRules(nflRules, { buyBacks: 3, buyBackWeeks: [] }, weeks18).buyBacks, 0);
assert.equal(mergeRules(nflRules, { buyBacks: 3, buyBackWeeks: [1] }, weeks18).buyBacks, 1);
assert.equal(mergeRules(nflRules, { buyBacks: -1 }, weeks18).buyBacks, 0);
assert.equal(
  mergeRules(nflRules, { buyBacks: 99, buyBackWeeks: weeks18 }, weeks18).buyBacks,
  MAX_BUY_BACKS,
);
// And the other way round: a pool that grants no buy back covers no week, so
// weeks left lit under a zero are dropped rather than carried as a rule nobody
// can see - the sheet shows the weeks only once there is a count.
assert.deepEqual(mergeRules(nflRules, { buyBacks: 0 }, weeks18).buyBackWeeks, []);
assert.deepEqual(
  mergeRules(nflRules, { buyBacks: 0, buyBackWeeks: [1, 2] }, weeks18).buyBackWeeks,
  [],
);
assert.equal(MAX_PICKS_PER_WEEK, 2, "two picks a week is the most any pool here takes");

// The sheet's own direction. It asks for the count first and shows the weeks
// only once there is one, so a count stepped past the weeks chosen has to
// light weeks to hold it - the earliest open weeks of the run - or the clamp
// above would put every step straight back to zero.
const run13 = { startWeek: 1, endWeek: 13 };
assert.deepEqual(coverWeeks({ ...run13, buyBacks: 1, buyBackWeeks: [] }, weeks18), [1]);
assert.deepEqual(coverWeeks({ ...run13, buyBacks: 2, buyBackWeeks: [] }, weeks18), [1, 2]);
assert.deepEqual(
  coverWeeks({ startWeek: 4, endWeek: 13, buyBacks: 2, buyBackWeeks: [] }, weeks18),
  [4, 5],
  "from the start of the run, not of the season",
);
assert.deepEqual(
  coverWeeks({ ...run13, buyBacks: 2, buyBackWeeks: [5] }, weeks18),
  [1, 5],
  "a week already chosen stays, and the count fills in around it",
);
assert.deepEqual(
  coverWeeks({ ...run13, buyBacks: 1, buyBackWeeks: [1, 2] }, weeks18),
  [1, 2],
  "a count that already fits lights nothing",
);
assert.deepEqual(
  coverWeeks({ startWeek: 3, endWeek: 3, buyBacks: 2, buyBackWeeks: [] }, weeks18),
  [3],
  "a run too short to hold the count lights what it has, and the clamp takes the rest",
);
assert.deepEqual(coverWeeks({ ...run13, buyBacks: "two", buyBackWeeks: [] }, weeks18), []);
// The pair agree: what the sheet lights is what the model keeps, so a count
// stepped up from none survives the trip back through the clamp.
const stepped = { ...run13, picksPerWeek: 2, buyBacks: 1, buyBackWeeks: [] };
const lit = { ...stepped, buyBackWeeks: coverWeeks(stepped, weeks18) };
assert.equal(mergeRules(lit, lit, weeks18).buyBacks, 1);
assert.deepEqual(mergeRules(lit, lit, weeks18).buyBackWeeks, [1]);

// Anything else in the document is not a rule and is ignored, so a future key
// or a stray edit cannot arrive as one.
assert.deepEqual(
  Object.keys(mergeRules(nflRules, { nonsense: true }, weeks18)).sort(),
  [...EDITABLE_RULES].sort(),
);
assert.deepEqual(
  Object.keys(onlyEditable(mergeRules(nflRules, null, weeks18))).sort(),
  [...EDITABLE_RULES].sort(),
);

// Same rules, said two ways.
const base = mergeRules(nflRules, null, weeks18);
assert.equal(sameRules(base, mergeRules(nflRules, { buyBackWeeks: [2, 1] }, weeks18)), true);
assert.equal(sameRules(base, mergeRules(nflRules, { buyBackWeeks: [1] }, weeks18)), false);
assert.equal(sameRules(base, mergeRules(nflRules, { objective: "lose" }, weeks18)), false);
assert.equal(sameRules(base, mergeRules(nflRules, { startWeek: 2 }, weeks18)), false);
assert.equal(sameRules(base, mergeRules(nflRules, { endWeek: 17 }, weeks18)), false);
assert.equal(sameRules(base, { ...base, tiers: { safe: 0.9 } }), true, "tiers are not a rule");
assert.equal(
  sameRules(mergeRules(twoPick, null, weeks18), mergeRules(twoPick, { doubleWeeks: 5 }, weeks18)),
  false,
);
assert.equal(sameRules(base, mergeRules(nflRules, { freshPlayoffs: true }, weeks18)), false);
assert.equal(
  sameRules(base, { ...base, doubleWeeks: undefined, freshPlayoffs: undefined }),
  true,
  "an older save that never named the new rules says their defaults",
);
assert.equal(
  sameRules(
    mergeRules(collegeRules, null, weeks18),
    mergeRules(collegeRules, { conferences: ["SEC", "Big 12"] }, weeks18),
  ),
  false,
);

// ---------------------------------------------------------------------------
// Through the board.
// ---------------------------------------------------------------------------

const read = async (league, name) =>
  JSON.parse(await readFile(new URL(`../data/${league}/${name}`, import.meta.url), "utf8"));

const load = async (league) => {
  const [plan, odds, teams, schedule, ratings] = await Promise.all(
    ["plan.json", "odds.json", "teams.json", "schedule.json", "ratings.json"].map((name) =>
      read(league, name),
    ),
  );
  // The open week whole: the checks below read the coach's calls off it, and
  // the committed feed has it half played for half of every week.
  return { plan, odds: atKickoff(odds), teams, schedule, ratings };
};

const nfl = await load("nfl");
const cfb = await load("cfb");

const boardFor = (league, entry, odds = league.odds) =>
  buildBoard({ ...league, odds, entry, refreshSchedule: CONFIG.refresh });

const nothing = () => ({ picks: {}, swaps: {} });
const withRules = (rules) => ({ ...nothing(), rules });

// A pool with nothing saved runs its plan's rules and says so.
const plain = boardFor(nfl, nothing());
assert.deepEqual(onlyEditable(plain.rules), onlyEditable(plain.ruleDefaults));
assert.equal(plain.rulesCustom, false, "an untouched pool is not running its own rules");
assert.deepEqual(onlyEditable(plain.ruleDefaults), onlyEditable(rulesOf(nfl.plan)));

// The objective, changed from the board: the same turn the losers pool gets
// from its plan file (see core/objective.js), from a saved rule instead.
const flipped = boardFor(nfl, withRules({ objective: "lose" }));
assert.equal(flipped.rules.objective, "lose");
assert.equal(flipped.rulesCustom, true, "and the board knows the pool has its own rules");

const openWeek = (board) => board.weeks.find((week) => week.week === board.currentWeek);
const plainWeek = openWeek(plain);
const flippedWeek = openWeek(flipped);
const plainProb = new Map(plainWeek.options.map((option) => [option.team, option.winProb]));
for (const option of flippedWeek.options) {
  assert.ok(
    Math.abs(option.winProb - (1 - plainProb.get(option.team))) < 1e-12,
    `${option.team}: a flipped board prices the other side of the same number`,
  );
}
assert.ok(
  flippedWeek.options[0].spread > 0 && plainWeek.options[0].spread < 0,
  "and its list opens on the biggest underdog",
);
// The coach follows the rule it was given rather than the one its plan ships.
// Without the buy back, because a forgiving week is meant to take a pick that
// probably fails - in a losers pool that is a favourite, and it would read
// here as the objective not having landed.
const flippedHard = boardFor(nfl, withRules({ objective: "lose", buyBacks: 0, buyBackWeeks: [] }));
for (const week of flippedHard.weeks) {
  for (const call of week.pathRecommendation) {
    assert.ok(call.spread > 0, `week ${week.week}: ${call.team} is an underdog on the path`);
  }
}
assert.ok(flippedHard.recommendation.pathProbability > 0, "and the season it plans is a real one");

// A rule change is a different search, and the memo has to know it. The
// signature used to carry the buy backs and the week but not the objective,
// so flipping a pool to picking losers came back out of the cache with the
// plan it had made for picking winners: the same teams, at one minus their
// probabilities, which is exactly the plan those rules should never produce.
const winnersAgain = boardFor(nfl, nothing());
const callsOf = (board) =>
  board.weeks.flatMap((week) => week.pathRecommendation.map((call) => call.team));
assert.deepEqual(
  callsOf(winnersAgain),
  callsOf(plain),
  "the same rules do come back out of the cache",
);
assert.notDeepEqual(callsOf(flippedHard), callsOf(plain), "and different rules never do");
for (const week of winnersAgain.weeks) {
  for (const call of week.pathRecommendation) {
    assert.ok(
      call.spread < 0 || week.isBuyBack,
      `week ${week.week}: back on the plan's rules, ${call.team} is a favourite again`,
    );
  }
}

// Picks a week, raised on a one-pick pool: the week holds two slots, both of
// them pickable, and the coach fills both.
const doubled = boardFor(nfl, withRules({ picksPerWeek: 2 }));
assert.equal(doubled.rules.picksPerWeek, 2);
for (const week of doubled.weeks) {
  assert.equal(week.picks.length, 2, `week ${week.week} holds two slots`);
}
const doubledWeek = openWeek(doubled);
assert.equal(doubledWeek.pathRecommendation.length, 2, "the coach calls both slots");
assert.notEqual(
  doubledWeek.pathRecommendation[0].team,
  doubledWeek.pathRecommendation[1].team,
  "and never the same team twice in one week",
);

// Picks a week, lowered on a two-pick pool. A pick saved in the slot that goes
// away is kept, not deleted: the entry is keyed by week and slot, so the rule
// changes what the board shows rather than what it holds.
const cfbWeek = openWeek(boardFor(cfb, nothing()));
const [firstTeam, secondTeam] = cfbWeek.options.slice(0, 2).map((option) => option.team);
const bothSlots = {
  picks: {
    [slotKey(cfbWeek.week, 0)]: { locked: true },
    [slotKey(cfbWeek.week, 1)]: { locked: true },
  },
  swaps: {
    [slotKey(cfbWeek.week, 0)]: firstTeam,
    [slotKey(cfbWeek.week, 1)]: secondTeam,
  },
};

const twoOfTwo = boardFor(cfb, bothSlots);
assert.equal(twoOfTwo.spentCount, 2, "two locks spend two teams");

const oneOfTwo = boardFor(cfb, { ...bothSlots, rules: { picksPerWeek: 1 } });
const narrowed = oneOfTwo.weeks.find((week) => week.week === cfbWeek.week);
assert.equal(narrowed.picks.length, 1, "the week shows one slot");
assert.equal(narrowed.picks[0].team, firstTeam, "and it is the first one");
assert.equal(oneOfTwo.spentCount, 1, "a slot the rules do not hold spends nothing");
assert.equal(oneOfTwo.spentTeams[secondTeam], undefined, "so the team it held is available again");
assert.ok(
  narrowed.picks[0].options.some((option) => option.team === secondTeam && !option.disabled),
  "and pickable",
);

// Raised back: the pick that was hidden is exactly where it was.
const restored = boardFor(cfb, { ...bothSlots, rules: { picksPerWeek: 2 } });
const restoredWeek = restored.weeks.find((week) => week.week === cfbWeek.week);
assert.equal(restoredWeek.picks[1].team, secondTeam, "the hidden pick comes back with the slot");
assert.equal(restoredWeek.picks[1].status.locked, true, "still locked");
assert.equal(restored.spentCount, 2);

// Buy backs, through the survival maths. One loss in a covered week, read by
// three rule sets: the plan's, one that stops covering that week, and one that
// grants no buy back at all.
const lossWeek = openWeek(plain).week;
const losingTeam = openWeek(plain).options[0].team;
const lostOdds = {
  ...nfl.odds,
  updatedAt: `${nfl.odds.updatedAt}-settings`,
  results: { ...nfl.odds.results, [lineKey(lossWeek, losingTeam)]: "L" },
};
const lostEntry = {
  picks: { [slotKey(lossWeek, 0)]: { locked: true } },
  swaps: { [slotKey(lossWeek, 0)]: losingTeam },
};

const covered = boardFor(
  nfl,
  { ...lostEntry, rules: { buyBacks: 1, buyBackWeeks: [lossWeek] } },
  lostOdds,
);
assert.equal(covered.eliminated, false, "a covered loss does not end the run");
assert.equal(covered.buyBack.used, 1, "it spends the buy back");
assert.equal(covered.buyBack.left, 0);

const elsewhere = boardFor(
  nfl,
  { ...lostEntry, rules: { buyBacks: 1, buyBackWeeks: [lossWeek === 18 ? 17 : lossWeek + 1] } },
  lostOdds,
);
assert.equal(elsewhere.eliminated, true, "a buy back on another week covers nothing");

const none = boardFor(nfl, { ...lostEntry, rules: { buyBacks: 0, buyBackWeeks: [] } }, lostOdds);
assert.equal(none.eliminated, true, "and a pool with none is out on the first loss");
assert.equal(none.buyBack, null, "with no cushion to show on the strip");
assert.equal(none.eliminatedWeek, lossWeek);

// The weeks marked forgiving are the ones the deck badges, whatever the plan
// said.
const movedWeeks = boardFor(nfl, withRules({ buyBacks: 1, buyBackWeeks: [4, 5] }));
assert.deepEqual(
  movedWeeks.weeks.filter((week) => week.isBuyBack).map((week) => week.week),
  [4, 5],
);

// The run of weeks, through the board: the weeks outside it are not on the
// board at all, so nothing is picked in them and nothing is spent in them.
const short = boardFor(nfl, withRules({ startWeek: 4, endWeek: 9 }));
assert.deepEqual(
  short.weeks.map((week) => week.week),
  [4, 5, 6, 7, 8, 9],
);
assert.deepEqual(
  short.seasonWeeks,
  [...weeks18, 19, 20, 21, 22],
  "and the whole calendar is still there for the sheet to offer a range from - " +
    "the four playoff rounds included",
);

// The playoffs are on the calendar but off the run until a pool takes them:
// the plan ends at week 18, so a pool that has saved nothing still does.
assert.equal(plain.rules.endWeek, 18, "a pool nobody has extended stops at the regular season");
assert.equal(plain.weeks.at(-1).week, 18);
assert.equal(plain.postseason, null, "and has no playoffs for the search to plan towards");
// The sheet names a round rather than numbering it.
assert.deepEqual(
  [19, 20, 21, 22].map((week) => short.weekNames[week].short),
  ["WC", "DIV", "CONF", "SB"],
);
assert.equal(short.weekNames[12].short, "12");
// And a pool can stop at any of them.
for (const endWeek of [19, 20, 21, 22]) {
  const extended = boardFor(nfl, withRules({ startWeek: 16, endWeek }));
  assert.equal(extended.rules.endWeek, endWeek, `a run can end at week ${endWeek}`);
  assert.equal(extended.weeks.at(-1).week, endWeek);
  assert.ok(extended.postseason, "and plans towards the rounds it takes");
  assert.deepEqual(
    extended.postseason.rounds.filter((round) => round.inRun).map((round) => round.week),
    Array.from({ length: endWeek - 18 }, (_, index) => 19 + index),
  );
}
assert.equal(short.rules.startWeek, 4);
assert.equal(short.rules.endWeek, 9);
assert.deepEqual(short.rules.buyBackWeeks, [], "the plan's opening-week buy backs are outside it");
assert.equal(short.buyBack, null);
assert.ok(
  short.recommendation.pathProbability > boardFor(nfl, nothing()).recommendation.pathProbability,
  "six weeks are easier to survive than eighteen",
);

// A pick locked in a week the run does not reach is held but not spent: the
// entry is keyed by week and slot, so narrowing the run changes what the board
// shows rather than what it holds - the same promise picks-a-week makes.
const outsideWeek = 15;
const outsideTeam = plain.weeks.find((week) => week.week === outsideWeek).options[0].team;
const outsideEntry = {
  picks: { [slotKey(outsideWeek, 0)]: { locked: true } },
  swaps: { [slotKey(outsideWeek, 0)]: outsideTeam },
};
assert.equal(boardFor(nfl, outsideEntry).spentTeams[outsideTeam], outsideWeek);
const narrowedRun = boardFor(nfl, { ...outsideEntry, rules: { endWeek: 10 } });
assert.equal(narrowedRun.spentTeams[outsideTeam], undefined, "the lock is outside the run");
assert.equal(
  boardFor(nfl, { ...outsideEntry, rules: { endWeek: 18 } }).spentTeams[outsideTeam],
  outsideWeek,
  "and comes back with the week",
);

// A different run is a different search, and the memo has to know it: the
// signature carries the range for the same reason it carries the objective.
// Both runs end at the regular season's end and one starts a week later, so
// the two differ in a week still to be played whenever this runs.
const nowWeek = Math.min(plain.currentWeek, 17);
assert.notDeepEqual(
  callsOf(boardFor(nfl, withRules({ startWeek: nowWeek, endWeek: 18 }))),
  callsOf(boardFor(nfl, withRules({ startWeek: nowWeek + 1, endWeek: 18 }))),
  "two runs of different length never share a plan",
);

// Doubles for the opening weeks, then singles: the week holds as many slots
// as it takes, and the coach fills every one of them. An NFL season has room
// for doubles only in part of it, which is the case the rule exists for.
const opener = Math.min(plain.currentWeek, 15);
const doublesFirst = boardFor(
  nfl,
  withRules({ picksPerWeek: 2, doubleWeeks: 2, startWeek: opener, endWeek: 18 }),
);
assert.equal(doublesFirst.rules.doubleWeeks, 2);
for (const week of doublesFirst.weeks) {
  const takes = week.week < opener + 2 ? 2 : 1;
  assert.equal(week.picks.length, takes, `week ${week.week} holds ${takes}`);
  if (week.week >= doublesFirst.currentWeek) {
    assert.equal(
      week.pathRecommendation.length,
      takes,
      `week ${week.week}: the coach calls every slot it has`,
    );
  }
}
assert.notEqual(
  doublesFirst.rulesCustom,
  false,
  "and the board knows the pool is running its own rules",
);

// A college pool narrowed to one conference picks from it alone in the
// regular season, and the bench and the count of teams follow.
const cfbPlain = boardFor(cfb, nothing());
assert.deepEqual(
  cfbPlain.conferenceChoices,
  cfb.plan.rules.conferenceChoices,
  "college offers every conference its plan lists",
);
assert.deepEqual(
  [...cfbPlain.conferenceChoices].sort(),
  Object.keys(cfb.teams.conferences).sort(),
  "which is every conference teams.json groups its teams by",
);
assert.deepEqual(cfbPlain.rules.conferences, ["SEC", "Big Ten", "Big 12"], "and plays three");
assert.ok(
  cfbPlain.roster.every((entry) => ["SEC", "Big Ten", "Big 12"].includes(entry.conference)),
  "the bench holds only the three a pool plays by default",
);
assert.equal(nfl.plan && plain.conferenceChoices, null, "the NFL offers no such choice");

// One of the conferences a pool has to tick to play: its teams, and only its,
// are what the regular season offers, and every week has some.
const accOnly = boardFor(cfb, withRules({ conferences: ["ACC"] }));
assert.deepEqual(accOnly.rules.conferences, ["ACC"]);
assert.equal(accOnly.totalTeams, Object.keys(cfb.teams.conferences.ACC).length);
for (const week of accOnly.weeks.filter((week) => !week.round)) {
  assert.ok(week.options.length > 0, `week ${week.week} has ACC teams to pick`);
  assert.ok(
    week.options.every((option) => option.conference === "ACC"),
    `week ${week.week} offers ACC teams only`,
  );
}
const secOnly = boardFor(cfb, withRules({ conferences: ["SEC"] }));
assert.deepEqual(secOnly.rules.conferences, ["SEC"]);
assert.equal(secOnly.totalTeams, Object.keys(cfb.teams.conferences.SEC).length);
assert.ok(secOnly.roster.every((entry) => entry.conference === "SEC"));
for (const week of secOnly.weeks.filter((week) => !week.round)) {
  assert.ok(
    week.options.every((option) => option.conference === "SEC"),
    `week ${week.week} offers SEC teams only`,
  );
}
assert.equal(secOnly.rulesCustom, true);

// A shorter run leaves teams for more picks a week. Eighteen NFL weeks at two
// a week needs thirty-six teams and the league has thirty-two, which is what
// the sheet's step stops at; sixteen weeks has room for both.
assert.equal(boardFor(nfl, withRules({ picksPerWeek: 2, endWeek: 16 })).spentCount, 0);
const twoAWeek = boardFor(nfl, withRules({ picksPerWeek: 2, endWeek: 16 }));
// The weeks still to play: the coach plans nothing for a week the feed has
// already run, so a season under way has weeks with no calls in them by right.
for (const week of twoAWeek.weeks.filter((week) => week.week >= twoAWeek.currentWeek)) {
  assert.equal(week.pathRecommendation.length, 2, `week ${week.week} is fully planned`);
}

// A document nobody sane wrote. Every value is refused and the board still
// builds, plans and prices.
const junk = boardFor(
  nfl,
  withRules({
    objective: 42,
    startWeek: "opening night",
    endWeek: [],
    picksPerWeek: "lots",
    buyBacks: "one",
    buyBackWeeks: [99, "three", null],
    somethingElse: { deeply: "wrong" },
  }),
);
assert.equal(junk.rules.objective, "win");
assert.equal(junk.rules.startWeek, 1);
assert.equal(junk.rules.endWeek, 18);
assert.equal(junk.rules.picksPerWeek, 1);
assert.equal(junk.rules.buyBacks, 0);
assert.deepEqual(junk.rules.buyBackWeeks, []);
// And nothing survived to be its own rule: every value was refused back to the
// plan's, so the pool is running the plan. That a changed rule does flag the
// pool is what `flipped` above is for.
assert.equal(junk.rulesCustom, false, "junk refused back to the plan is the plan's rules");
assert.ok(openWeek(junk).picks[0].suggestion?.team, "and the coach still has a call");

console.log(
  "Settings OK: pool rules merge over the plan and clamp to a coherent set, a pool's run " +
    "of weeks is the only season the board has, a buy back cannot outnumber the weeks it " +
    "covers and a pool granting none covers no week, the sheet lights weeks to hold a count " +
    "stepped past them, two picks a week is the ceiling, " +
    "junk in the shared entry cannot break a board, and the objective, the range, " +
    "the slots and the buy backs all reach the model.",
);
