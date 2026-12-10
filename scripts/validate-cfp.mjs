#!/usr/bin/env node
/**
 * A college pool that plays on into the College Football Playoff, and the two
 * rules that came with it: doubles for an opening stretch then singles, and a
 * playoffs that can start on a fresh slate (core/playoffs.js, core/rules.js).
 *
 * Four layers, each checked on its own and then through the board:
 *
 *   1. The bracket. It is drawn once on Selection Day and never re-seeded: the
 *      pairs each round allows, and on a field of coin flips small enough to
 *      work out by hand, the semifinals pair the one and four lines and the two
 *      and three lines.
 *   2. The field. Before the committee has spoken, fields are drawn from the
 *      ratings; after it has, its twelve are the field.
 *   3. The feed. Bowl games are played on the playoff's days, so a college
 *      round's game is only ever one the bracket allows - and none is found
 *      with no bracket written in.
 *   4. The board. Two picks a week for the regular season and one a round
 *      after it; anyone in the round can be picked whatever conferences the
 *      regular season is narrowed to; and a team spent in November is spent in
 *      January only where the pool says the playoffs carry its picks over.
 */

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

import { buildBoard, slotKey, lineKey } from "../src/js/core/plan.js";
import {
  postseasonFor,
  cfpCanMeet,
  simulateCfpFields,
  validCfpSeeds,
  cfpFieldSpread,
  isNeutralRound,
  formatOf,
} from "../src/js/core/playoffs.js";
import { resolveModel } from "../src/js/core/probability.js";
import { CONFIG } from "../src/js/config.js";
import { findPlayoffGames } from "./lib/playoffs.mjs";
import { teamResolver } from "./lib/odds-api.mjs";

const close = (a, b, message, tolerance = 1e-9) =>
  assert.ok(Math.abs(a - b) <= tolerance, `${message}: ${a} against ${b}`);

// ---------------------------------------------------------------------------
// 1. The bracket.
// ---------------------------------------------------------------------------

assert.equal(formatOf("cfpquarter")?.id, "cfp");
assert.equal(formatOf("divisional")?.id, "nfl");
assert.equal(isNeutralRound("cfpfirst"), false, "the first round is played on campus");
assert.ok(["cfpquarter", "cfpsemi", "cfpfinal", "superbowl"].every(isNeutralRound));

// By position, seed less one. The first round: five plays twelve, six eleven,
// seven ten, eight nine - and nobody else.
assert.ok(cfpCanMeet(0, 4, 11) && cfpCanMeet(0, 11, 4) && cfpCanMeet(0, 7, 8));
assert.ok(!cfpCanMeet(0, 4, 10) && !cfpCanMeet(0, 0, 8), "the top four sit it out");
// The quarterfinals: one meets the eight/nine winner, four the five/twelve,
// two the seven/ten, three the six/eleven.
assert.ok(cfpCanMeet(1, 0, 7) && cfpCanMeet(1, 0, 8) && cfpCanMeet(1, 3, 11));
assert.ok(cfpCanMeet(1, 1, 9) && cfpCanMeet(1, 2, 5));
assert.ok(!cfpCanMeet(1, 0, 4) && !cfpCanMeet(1, 0, 1), "fixed, never re-seeded");
// The semifinals and the final.
assert.ok(cfpCanMeet(2, 0, 3) && cfpCanMeet(2, 8, 11) && cfpCanMeet(2, 1, 2));
assert.ok(!cfpCanMeet(2, 0, 1) && !cfpCanMeet(2, 3, 2));
assert.ok(cfpCanMeet(3, 0, 1) && !cfpCanMeet(3, 0, 3));

// Twelve teams rated the same: every game a coin flip. The first round and
// the quarterfinals played, the better seed through each time, so the
// semifinals are seeds 1 v 4 and 2 v 3 as the bracket draws them.
const toyTeams = Array.from({ length: 12 }, (_, at) => `T${at + 1}`);
const pairOf = (home, away, winner = home) => ({ home, away, winner, pHome: 0.5 });
const toyGames = {
  14: [pairOf("T5", "T12"), pairOf("T6", "T11"), pairOf("T7", "T10"), pairOf("T8", "T9")],
  15: [pairOf("T1", "T8"), pairOf("T4", "T5"), pairOf("T2", "T7"), pairOf("T3", "T6")],
};
const toySpec = (inRun, games = toyGames) => ({
  format: "cfp",
  rounds: [
    { week: 14, round: "cfpfirst", inRun: inRun.includes(14), picks: 1 },
    { week: 15, round: "cfpquarter", inRun: inRun.includes(15), picks: 1 },
    { week: 16, round: "cfpsemi", inRun: inRun.includes(16), picks: 1 },
    { week: 17, round: "cfpfinal", inRun: inRun.includes(17), picks: 1 },
  ],
  teams: {},
  regular: [],
  games,
  seeds: toyTeams,
  rating: Object.fromEntries(toyTeams.map((team) => [team, 10])),
  homeField: 0,
  currentWeek: 16,
  weeksLeft: 0,
});
assert.ok(validCfpSeeds(toyTeams, toySpec([]).rating));
assert.ok(!validCfpSeeds(toyTeams.slice(1), toySpec([]).rating), "eleven is not a bracket");
assert.ok(!validCfpSeeds([...toyTeams.slice(1), "T2"], toySpec([]).rating), "nor a repeat");

const model = resolveModel(null);
const lastTwo = postseasonFor(toySpec([16, 17]), { model, picksPerWeek: 1, from: 16 });
close(lastTwo.value(new Set()), 0.25, "a semifinal pick, then the other finalist");
// Seeds one and four meet in a semifinal: with both spent, whoever is taken in
// the other one meets a spent team in the final.
close(lastTwo.value(new Set(["T1", "T4"])), 0, "one semifinal spent whole");
// One from each: take the other side of either semifinal, then hope the final
// brings the one team left.
close(lastTwo.value(new Set(["T1", "T2"])), 0.125, "one spent in each semifinal");
const rounds = lastTwo.project(new Set());
close(
  rounds.reduce((product, round) => product * round.winProb, 1),
  lastTwo.value(new Set()),
  "the rounds' chances multiply to the bracket's value",
);

// Two picks a round where the pool takes two: a semifinal round with both
// games picked survives only if both picks win.
const twoInSemis = postseasonFor(
  {
    ...toySpec([16]),
    rounds: toySpec([16]).rounds.map((round) => ({ ...round, picks: round.week === 16 ? 2 : 1 })),
  },
  { model, picksPerWeek: 1, from: 16 },
);
close(twoInSemis.value(new Set()), 0.25, "two coin flips in one round");

// ---------------------------------------------------------------------------
// 2. The field.
// ---------------------------------------------------------------------------

const read = async (name) =>
  JSON.parse(await readFile(new URL(`../data/cfb/${name}`, import.meta.url), "utf8"));
const [plan, odds, teams, schedule, ratings, calibration, form] = await Promise.all(
  [
    "plan.json",
    "odds.json",
    "teams.json",
    "schedule.json",
    "ratings.json",
    "calibration.json",
    "form.json",
  ].map((name) => read(name).catch(() => null)),
);

const drawn = simulateCfpFields({ rating: ratings.ratings, spread: cfpFieldSpread(10), count: 40 });
assert.ok(drawn.length > 1, "a September field is anyone's guess");
close(
  drawn.reduce((total, field) => total + field.weight, 0),
  1,
  "the fields' weights",
);
assert.ok(drawn.every((field) => validCfpSeeds(field.seeds, ratings.ratings)));
const settled = simulateCfpFields({ rating: ratings.ratings, spread: 0, count: 5 });
assert.equal(settled.length, 1, "with nothing left to move them, the ratings are the field");
assert.ok(cfpFieldSpread(0) < cfpFieldSpread(6), "the field narrows as the season is played");
assert.ok(
  validCfpSeeds(odds.playoffs.seeds, ratings.ratings),
  "the committee's twelve, written in",
);

// ---------------------------------------------------------------------------
// 3. The feed.
// ---------------------------------------------------------------------------

const seeds = odds.playoffs.seeds;
const resolve = teamResolver(Object.keys(ratings.ratings));
const isEligible = (team) => Object.values(teams.conferences).some((roster) => team in roster);
const event = (home, away, date) => ({
  home_team: home,
  away_team: away,
  commence_time: `${date}T20:00:00Z`,
});
const firstRound = [
  event("BYU", "Indiana", "2026-12-18"),
  event("Tennessee", "Iowa", "2026-12-19"),
  event("Texas", "Boise State", "2026-12-19"),
  event("Miami", "Texas Tech", "2026-12-19"),
];
const bowls = [
  // A bowl the same day, between teams the bracket does not hold.
  event("Ole Miss", "Oklahoma", "2026-12-19"),
  // Two playoff teams the first round does not pair.
  event("Texas", "BYU", "2026-12-20"),
];
const found = findPlayoffGames({
  plan,
  events: [...bowls, ...firstRound],
  resolve,
  isEligible,
  seeds,
});
assert.equal(found.found.length, 4, "the four first-round games, and no bowl");
assert.deepEqual(
  found.games["14"].map((game) => game.home).sort(),
  ["BYU", "Miami", "Tennessee", "Texas"],
  "hosted by the better seeds",
);
assert.ok(
  found.games["14"].every((game) => !game.neutral),
  "on campus",
);
assert.equal(
  findPlayoffGames({ plan, events: firstRound, resolve, isEligible }).found.length,
  0,
  "with no bracket written in, no college game is a playoff game",
);
// The books post lookahead lines on the quarterfinals - one per side of each
// first-round game - before the first round is played. None of them is a
// game yet.
const lookahead = [
  event("Georgia", "BYU", "2026-12-31"),
  event("Georgia", "Indiana", "2026-12-31"),
  event("Wake Forest", "Boise State", "2026-12-31"),
  event("Wake Forest", "Texas", "2026-12-31"),
];
const early = findPlayoffGames({
  plan,
  events: lookahead,
  resolve,
  isEligible,
  seeds,
  known: found.games,
});
assert.equal(early.found.length, 0, "no quarterfinal before the first round is played out");
assert.equal(early.games["15"], undefined);
// One kept that way by an older run is let go again.
const healed = findPlayoffGames({
  plan,
  events: [],
  resolve,
  isEligible,
  seeds,
  known: { ...found.games, 15: [{ home: "Georgia", away: "BYU", neutral: true }] },
});
assert.equal(healed.games["15"], undefined, "a kept lookahead game is dropped");
assert.equal(healed.dropped.length, 1);

// The first round played: Indiana, Tennessee, Texas and Miami through.
const firstResults = {
  "14|BYU": "L",
  "14|Indiana": "W",
  "14|Tennessee": "W",
  "14|Iowa": "L",
  "14|Texas": "W",
  "14|Boise State": "L",
  "14|Miami": "W",
  "14|Texas Tech": "L",
};
const quarter = findPlayoffGames({
  plan,
  events: [
    ...lookahead,
    // Georgia's quarterfinal is against the eight/nine winner only.
    event("Georgia", "Texas Tech", "2026-12-31"),
  ],
  resolve,
  isEligible,
  seeds,
  known: found.games,
  results: firstResults,
});
assert.deepEqual(quarter.games["15"], [
  { home: "Georgia", away: "Indiana", neutral: true },
  { home: "Wake Forest", away: "Texas", neutral: true },
]);
assert.equal(quarter.games["14"].length, 4, "and what was found before is kept");
// Three of the four first-round games final is not a round played out.
const partial = { ...firstResults };
delete partial["14|Miami"];
delete partial["14|Texas Tech"];
assert.equal(
  findPlayoffGames({
    plan,
    events: lookahead,
    resolve,
    isEligible,
    seeds,
    known: found.games,
    results: partial,
  }).found.length,
  0,
  "every game of the round before has to be decided",
);

// ---------------------------------------------------------------------------
// 4. The board.
// ---------------------------------------------------------------------------

const league = { plan, teams, schedule, ratings, calibration, form };
const boardFor = (rules, picks = {}, feed = odds) => {
  const entry = { picks: {}, swaps: {}, ...(rules ? { rules } : {}) };
  for (const [key, team] of Object.entries(picks)) {
    const [week, slot = 0] = String(key).split(".").map(Number);
    entry.picks[slotKey(week, slot)] = { locked: true };
    entry.swaps[slotKey(week, slot)] = team;
  }
  return buildBoard({ ...league, odds: feed, entry, refreshSchedule: CONFIG.refresh });
};

// A pool nobody has extended stops at the regular season.
const plain = boardFor(null);
assert.equal(plain.rules.endWeek, 13);
assert.equal(plain.postseason, null);
assert.deepEqual(plain.playoffWeeks, [14, 15, 16, 17]);
assert.deepEqual(
  [14, 15, 16, 17].map((week) => plain.weekNames[week].short),
  ["R1", "QF", "SF", "NC"],
);

// Doubles through the regular season, then one a round.
const started = performance.now();
const toTitle = boardFor({ endWeek: 17, doubleWeeks: 13 });
const took = performance.now() - started;
assert.equal(toTitle.rules.doubleWeeks, 13);
for (const week of toTitle.weeks) {
  assert.equal(week.picks.length, week.week <= 13 ? 2 : 1, `week ${week.week}'s slots`);
}
assert.equal(toTitle.postseason.format, "cfp");
assert.deepEqual(
  toTitle.postseason.rounds.map((round) => round.picks),
  [1, 1, 1, 1],
  "the bracket is planned one pick a round",
);
assert.deepEqual(toTitle.postseason.seeds, seeds, "on the committee's bracket");
assert.ok(toTitle.pathProbability > 0 && toTitle.pathProbability < 1);

// The first round: its eight teams, whatever conference they play in.
const r1 = toTitle.weeks.find((week) => week.week === 14);
assert.deepEqual(r1.options.map((option) => option.team).sort(), [
  "BYU",
  "Boise State",
  "Indiana",
  "Iowa",
  "Miami",
  "Tennessee",
  "Texas",
  "Texas Tech",
]);
assert.ok(r1.pathRecommendation[0] && r1.optionByTeam.has(r1.pathRecommendation[0].team));
const secOnly = boardFor({ endWeek: 17, doubleWeeks: 13, conferences: ["SEC"] });
assert.ok(
  secOnly.weeks
    .filter((week) => !week.round)
    .every((week) => week.options.every((option) => option.conference === "SEC")),
  "the regular season picks from the pool's conferences",
);
assert.equal(
  secOnly.weeks.find((week) => week.week === 14).options.length,
  8,
  "and the playoff from everyone in it",
);

// The quarterfinals posted after a first round the better seeds won - and
// Georgia spent on Thanksgiving weekend.
const r1Results = {};
for (const game of odds.playoffs.games["14"]) {
  r1Results[lineKey(14, game.home)] = "W";
  r1Results[lineKey(14, game.away)] = "L";
}
const atQuarters = {
  ...odds,
  currentWeek: 15,
  updatedAt: `${odds.updatedAt}-quarters`,
  results: { ...odds.results, ...r1Results },
  playoffs: {
    ...odds.playoffs,
    games: {
      ...odds.playoffs.games,
      15: [
        { home: "Georgia", away: "BYU" },
        { home: "Wake Forest", away: "Texas" },
        { home: "Utah", away: "Miami" },
        { home: "Notre Dame", away: "Tennessee" },
      ],
    },
  },
};
const spentGeorgia = { 13: "Georgia" };
const carried = boardFor({ endWeek: 17, doubleWeeks: 13 }, spentGeorgia, atQuarters);
const fresh = boardFor(
  { endWeek: 17, doubleWeeks: 13, freshPlayoffs: true },
  spentGeorgia,
  atQuarters,
);
const quarterOf = (board) => board.weeks.find((week) => week.week === 15);
assert.equal(quarterOf(carried).options.length, 8, "eight teams left");
assert.ok(
  quarterOf(carried).picks[0].options.find((option) => option.team === "Georgia").disabled,
  "no repeats all season: November's pick is spent in January",
);
assert.notEqual(quarterOf(carried).pathRecommendation[0]?.team, "Georgia");
assert.ok(
  !quarterOf(fresh).picks[0].options.find((option) => option.team === "Georgia").disabled,
  "a fresh slate: the playoffs spend only their own",
);
assert.equal(fresh.spentTeams.Georgia, undefined, "and the bench, in January, says so");
assert.equal(carried.spentTeams.Georgia, 13);
assert.ok(
  fresh.pathProbability >= carried.pathProbability,
  "more teams to pick from is never a worse run",
);
// A playoff pick is spent for the rest of the playoffs on either slate.
const freshTwice = boardFor(
  { endWeek: 17, doubleWeeks: 13, freshPlayoffs: true },
  { ...spentGeorgia, 15: "Georgia" },
  atQuarters,
);
assert.equal(freshTwice.spentTeams.Georgia, 15);

console.log(
  `CFP OK: the bracket is fixed and pairs as drawn, fields are drawn until the committee's ` +
    `twelve are written in, bowls are never playoff games, a pool doubles then singles into ` +
    `the playoff and picks anyone in it, and a fresh slate frees November's picks ` +
    `(${(toTitle.pathProbability * 100).toFixed(2)}% from week ${toTitle.currentWeek}, ` +
    `built in ${took.toFixed(0)}ms).`,
);
