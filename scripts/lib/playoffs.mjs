/**
 * Playoff games, read off the market feed as they are announced.
 *
 * A regular season is on schedule.json from the spring. A playoff round cannot
 * be: who plays in it is decided by the round before, so its games are known
 * a few days ahead at most. The books post them within hours of the bracket
 * being set, though, and the feed this job already reads every day is where
 * they appear. So each run looks through the feed's events for games between
 * two of the league's teams kicking off in a playoff week's window, and keeps
 * what it finds in odds.json under `playoffs.games`, by week - where the board
 * and this job's own pricing, results and refit read them back as schedule
 * (withPlayoffGames in core/plan.js).
 *
 * Found once, kept: a game already found stays found, so a round whose games
 * have kicked off and dropped out of the feed is still on the schedule its
 * results are placed against. A week's list is never reordered, and never
 * grows past the number of games the round has.
 *
 * But only once the rounds before it are played out. The books post lookahead
 * lines on a later round before the round that decides it - Georgia against
 * BYU while BYU still had Indiana to beat - and a round kept off those was a
 * guess: one of each pair the feed offered, and once kept it shut the real
 * game out (a team plays once a round). What is kept is held to the same rule
 * on every run, so a game kept off a lookahead line is dropped again. Results
 * are only ever added to, so a game found by the rule stays found; one typed
 * in by hand needs the results of the rounds before it typed in as well.
 */

import { teamKey } from "./odds-api.mjs";
import { FORMATS, formatOf, isNeutralRound, cfpCanMeet } from "../../src/js/core/playoffs.js";
import { lineKey } from "../../src/js/core/plan.js";

const DAY_MS = 24 * 3600 * 1000;

/**
 * How far from a playoff week's listed date a game may kick off and still be
 * that week's - the window finalsPlacer places results with. A Saturday and a
 * Monday on either side of the Sunday the date names.
 */
const WINDOW_MS = 4 * DAY_MS;

/** How many games a round has, whichever bracket it is a round of (FORMATS). */
const gamesIn = (round) => formatOf(round)?.games[round] ?? 0;

/**
 * The playoff games the feed has announced, merged into the ones already kept.
 *
 * @param {object} args
 * @param {object} args.plan The calendar: playoff weeks carry `round`.
 * @param {Array<object>} args.events Feed events, odds or scores: each with
 *   `home_team`, `away_team` and `commence_time`.
 * @param {(name:string) => string|null} args.resolve The league's spelling of
 *   a feed name (teamResolver).
 * @param {(team:string) => boolean} args.isEligible Whether a team can be in
 *   the NFL's bracket: its own teams, all of them.
 * @param {string[]|null} [args.seeds] The college playoff's twelve, seed order
 *   (odds.json `playoffs.seeds`). Bowl games are played on the same days as the
 *   playoff's, often between the same programmes' neighbours, so a college
 *   round's game is only ever one the bracket allows for that round - and with
 *   no bracket written in yet, no college game is found at all.
 * @param {Object<string,Array<{home:string, away:string}>>} [args.known] What
 *   earlier runs found, by week.
 * @param {Object<string,string>} [args.results] "week|team" -> "W" or "L", as
 *   odds.json keeps them: which earlier rounds are played out, and who lost.
 * @returns {{games:Object<string,Array<{home:string, away:string, neutral?:boolean}>>,
 *            found:Array<{week:number, home:string, away:string}>,
 *            dropped:Array<{week:number, home:string, away:string}>}} Every game
 *   by week, the ones this call added, and the kept ones it let go.
 */
export function findPlayoffGames({
  plan,
  events,
  resolve,
  isEligible,
  seeds = null,
  known = {},
  results = {},
}) {
  const rounds = (plan.weeks ?? []).filter((week) => gamesIn(week.round) > 0);
  const seedOf = new Map((Array.isArray(seeds) ? seeds : []).map((team, at) => [team, at]));
  // Whether a game could be this round's in the bracket it belongs to.
  const belongs = (round, home, away) => {
    if (formatOf(round)?.id !== "cfp") return isEligible(home) && isEligible(away);
    const a = seedOf.get(home);
    const b = seedOf.get(away);
    if (a === undefined || b === undefined) return false;
    return cfpCanMeet(FORMATS.cfp.rounds.indexOf(round), a, b);
  };
  const games = Object.fromEntries(
    Object.entries(known ?? {}).map(([week, list]) => [week, [...(list ?? [])]]),
  );
  const found = [];
  const dropped = [];
  if (rounds.length === 0) return { games, found, dropped };

  // Whether both teams are through to the week's round: every round before it
  // is played out - each of its games found and decided, or none found at all,
  // which leaves nothing known to wait for - and neither team lost in one.
  const decided = (week, game) => Boolean(results?.[lineKey(week, game.home)]);
  const through = (week, home, away) => {
    const earlier = rounds.slice(0, Math.max(0, rounds.findIndex((r) => r.week === week)));
    return earlier.every((round) => {
      const list = games[String(round.week)] ?? [];
      const playedOut =
        list.length === 0 ||
        (list.length >= gamesIn(round.round) && list.every((game) => decided(round.week, game)));
      return playedOut && [home, away].every((team) => results?.[lineKey(round.week, team)] !== "L");
    });
  };
  // Round by round, so a later round is judged against the earlier ones as
  // they stand once their own lookahead games are gone.
  for (const round of rounds) {
    const key = String(round.week);
    if (!games[key]) continue;
    const kept = games[key].filter((game) => through(round.week, game.home, game.away));
    for (const game of games[key]) {
      if (!kept.includes(game)) dropped.push({ week: round.week, home: game.home, away: game.away });
    }
    if (kept.length) games[key] = kept;
    else delete games[key];
  }

  // Nothing the regular season could still be playing counts: a game after
  // the last regular week's window is a playoff game or nothing.
  const lastRegular = Math.max(
    ...(plan.weeks ?? [])
      .filter((week) => !week.round)
      .map((week) => Date.parse(`${week.kickoff}T00:00:00Z`)),
  );
  const listed = rounds.map((week) => ({
    week: week.week,
    round: week.round,
    at: Date.parse(`${week.kickoff}T00:00:00Z`),
  }));

  for (const event of events ?? []) {
    const kickoff = Date.parse(event?.commence_time ?? "");
    if (!Number.isFinite(kickoff) || kickoff <= lastRegular + WINDOW_MS / 2) continue;
    const home = resolve(event.home_team);
    const away = resolve(event.away_team);
    if (!home || !away || home === away) continue;

    // The round whose date is nearest, if it is near enough.
    let round = null;
    for (const entry of listed) {
      const gap = Math.abs(kickoff - entry.at);
      if (gap <= WINDOW_MS && (!round || gap < round.gap)) round = { ...entry, gap };
    }
    if (!round || !belongs(round.round, home, away)) continue;
    if (!through(round.week, home, away)) continue;

    const key = String(round.week);
    const list = games[key] ?? [];
    const pair = [teamKey(home), teamKey(away)].sort().join("|");
    if (list.some((game) => [teamKey(game.home), teamKey(game.away)].sort().join("|") === pair)) {
      continue;
    }
    // A team plays once a round, and a round has only so many games. Anything
    // past either is not this round's game, whatever its date says.
    if (
      list.some((game) => [game.home, game.away].some((team) => team === home || team === away))
    ) {
      continue;
    }
    if (list.length >= gamesIn(round.round)) continue;

    list.push({ home, away, ...(isNeutralRound(round.round) ? { neutral: true } : {}) });
    games[key] = list;
    found.push({ week: round.week, home, away });
  }
  return { games, found, dropped };
}
