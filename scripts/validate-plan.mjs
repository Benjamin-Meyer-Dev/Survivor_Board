#!/usr/bin/env node
/**
 * Plan invariants. Runs in CI so a bad edit to a plan.json cannot ship.
 *
 * Every league is checked, against the rules its own plan declares:
 *   1. the declared number of picks per week, over the declared number of weeks
 *   2. no team used twice across the season
 *   3. every pick is from an eligible conference
 *   4. every pick is a real game that week, at the site the plan claims
 *   5. every backup is a real, eligible team not already spent that week
 *   6. buy back weeks are weeks the season actually has
 *   7. playoff weeks come after every regular week, one per round, in order,
 *      and author no pick: nobody knows who plays in a round until the round
 *      before is over, so there is nothing to author and no schedule to check
 */

import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

import { CONFIG } from "../src/js/config.js";
import { buildBoard, conferenceChoices, rulesOf } from "../src/js/core/plan.js";
import { SPORTS, SPORT_IDS } from "../src/js/sports.js";
import { objectiveOf } from "../src/js/core/objective.js";
import { formatOf } from "../src/js/core/playoffs.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

let failed = false;

for (const league of SPORT_IDS) {
  const failures = await validate(league);

  if (failures.length) {
    failed = true;
    console.error(`\n${SPORTS[league].label} plan validation failed:\n`);
    for (const failure of failures) console.error(`  - ${failure}`);
  }
}

if (failed) process.exit(1);

async function validate(league) {
  // A season's plan, beside the schedule and ratings it is checked against.
  const read = async (name) => JSON.parse(await readFile(join(ROOT, "data", league, name), "utf8"));

  const [plan, teams, odds, schedule, ratings] = await Promise.all([
    read("plan.json"),
    read("teams.json"),
    read("odds.json"),
    read("schedule.json"),
    read("ratings.json"),
  ]);

  // Every team the season lists, and the ones the plan's own pool picks from:
  // the college file carries every FBS conference and the plan plays three of
  // them (rules.conferences); the NFL's is grouped by division, offers no
  // choice (conferenceChoices) and plays all of it.
  const listed = Object.entries(teams.conferences);
  const playing = conferenceChoices(plan.rules, teams) ? rulesOf(plan).conferences : null;
  const roster = new Set(listed.flatMap(([, members]) => Object.keys(members)));
  const eligible = new Set(
    listed
      .filter(([conference]) => !playing || playing.includes(conference))
      .flatMap(([, members]) => Object.keys(members)),
  );
  const scale = teams.ratingSource ?? "power";
  const objective = objectiveOf(plan.rules);
  const failures = [];

  if (plan.weeks.length !== plan.rules.weeks) {
    failures.push(`expected ${plan.rules.weeks} weeks, found ${plan.weeks.length}`);
  }

  // A buy back on a week the season does not have would silently never apply.
  const weekNumbers = new Set(plan.weeks.map((week) => week.week));
  for (const week of plan.rules.buyBackWeeks ?? []) {
    if (!weekNumbers.has(week))
      failures.push(`buy back names week ${week}, which is not in the plan`);
  }
  if ((plan.rules.buyBacks ?? 0) > (plan.rules.buyBackWeeks ?? []).length) {
    failures.push(
      `${plan.rules.buyBacks} buy backs over only ${(plan.rules.buyBackWeeks ?? []).length} forgiving weeks`,
    );
  }

  // The playoff rounds: after the regular season, once each, in the order
  // they are played, with nothing authored in them. Only the regular season
  // is checked as a path below.
  const rounds = plan.weeks.filter((week) => week.round !== undefined);
  const regular = plan.weeks.filter((week) => week.round === undefined);
  const lastRegular = Math.max(0, ...regular.map((week) => week.week));
  // Every round is one bracket's - the NFL's or the college playoff's - and
  // the same bracket as the first one.
  const format = formatOf(rounds[0]?.round);
  const order = format?.rounds ?? [];
  rounds.forEach((week, index) => {
    if (!order.includes(week.round)) {
      failures.push(`week ${week.week}: "${week.round}" is not a playoff round`);
    } else if (index > 0 && order.indexOf(week.round) <= order.indexOf(rounds[index - 1].round)) {
      failures.push(`week ${week.week}: ${week.round} is out of order`);
    }
    if (week.week <= lastRegular) {
      failures.push(`week ${week.week}: a playoff round before the regular season is over`);
    }
    if ((week.picks ?? []).length || (week.backups ?? []).length) {
      failures.push(`week ${week.week}: a playoff round authors no pick`);
    }
  });
  if ((plan.rules.endWeek ?? lastRegular) > lastRegular) {
    failures.push(
      `the plan ends at week ${plan.rules.endWeek}: pools stop at the regular season ` +
        `unless they choose the playoffs`,
    );
  }

  const spent = new Map();

  for (const week of regular) {
    if (week.picks.length !== plan.rules.picksPerWeek) {
      failures.push(
        `week ${week.week}: expected ${plan.rules.picksPerWeek} picks, found ${week.picks.length}`,
      );
    }

    for (const pick of week.picks) {
      if (!eligible.has(pick.team)) {
        failures.push(`week ${week.week}: "${pick.team}" is not in an eligible conference`);
      }
      if (spent.has(pick.team)) {
        failures.push(
          `week ${week.week}: "${pick.team}" already used in week ${spent.get(pick.team)}`,
        );
      }
      spent.set(pick.team, week.week);

      // A winners plan may only name favourites, a losers plan only
      // underdogs. Either way a pick'em is not a pick: it is the one spread
      // that says nothing about which way the game goes.
      if (objective === "lose" ? pick.spread <= 0 : pick.spread >= 0) {
        failures.push(
          objective === "lose"
            ? `week ${week.week}: "${pick.team}" is not an underdog (${pick.spread})`
            : `week ${week.week}: "${pick.team}" is not favoured (${pick.spread})`,
        );
      }
    }

    for (const backup of week.backups ?? []) {
      if (!eligible.has(backup.team)) {
        failures.push(
          `week ${week.week}: backup "${backup.team}" is not in an eligible conference`,
        );
      }
      if (week.picks.some((pick) => pick.team === backup.team)) {
        failures.push(
          `week ${week.week}: backup "${backup.team}" duplicates a pick in the same week`,
        );
      }
    }
  }

  // Every plan pick must be a game that actually exists that week, against a
  // rated opponent. This is the check that would catch a hand-edited plan
  // naming a matchup that is not on the schedule.
  for (const week of regular) {
    const games = schedule.weeks[String(week.week)] ?? [];
    if (games.length === 0) {
      failures.push(`week ${week.week}: no games in schedule.json`);
      continue;
    }

    for (const pick of week.picks) {
      const game = games.find(
        (g) =>
          (g.home === pick.team && g.away === pick.opponent) ||
          (g.away === pick.team && g.home === pick.opponent),
      );
      if (!game) {
        failures.push(
          `week ${week.week}: "${pick.team} vs ${pick.opponent}" is not in schedule.json`,
        );
        continue;
      }
      if (!(pick.opponent in ratings.ratings)) {
        failures.push(`week ${week.week}: "${pick.opponent}" has no rating - not a legal opponent`);
      }
      const expected = game.neutral ? "Neutral" : game.home === pick.team ? "Home" : "Away";
      if (pick.site !== expected) {
        failures.push(
          `week ${week.week}: "${pick.team}" is listed ${pick.site} but the schedule says ${expected}`,
        );
      }
    }
  }

  // Every team the season lists must have a rating - any of them can be
  // picked once a pool ticks its conference - or its projected spread would
  // silently fall back to nothing.
  const rated = new Set(Object.keys(ratings.ratings));
  for (const team of roster) {
    if (!rated.has(team)) failures.push(`"${team}" is eligible but has no ${scale} rating`);
  }

  // A matchup between two eligible teams creates two legal choices: either
  // side can be selected. Check the derived list the UI receives, not merely
  // the source schedule, so dropping one direction cannot pass validation.
  const board = buildBoard({
    plan,
    odds,
    teams,
    schedule,
    ratings,
    entry: { picks: {}, swaps: {} },
    refreshSchedule: CONFIG.refresh,
  });
  for (const week of board.weeks) {
    const choices = new Set(
      (week.picks[0]?.options ?? []).map((option) => `${option.team}\u0000${option.opponent}`),
    );
    for (const game of schedule.weeks[String(week.week)] ?? []) {
      if (!eligible.has(game.home) || !eligible.has(game.away)) continue;
      if (!choices.has(`${game.home}\u0000${game.away}`)) {
        failures.push(`week ${week.week}: selectable list is missing ${game.home} vs ${game.away}`);
      }
      if (!choices.has(`${game.away}\u0000${game.home}`)) {
        failures.push(`week ${week.week}: selectable list is missing ${game.away} vs ${game.home}`);
      }
    }
  }

  const totalPicks = plan.weeks.reduce((sum, week) => sum + week.picks.length, 0);
  if (spent.size !== totalPicks) {
    failures.push(`${totalPicks} picks resolve to only ${spent.size} distinct teams`);
  }

  if (failures.length === 0) {
    console.log(
      `${SPORTS[league].label} plan OK: ${regular.length} weeks` +
        `${rounds.length ? ` and ${rounds.length} playoff rounds` : ""}, ` +
        `${spent.size} distinct teams, no repeats.`,
    );
  }

  return failures;
}
