/**
 * Sport registry.
 *
 * What a league is made of that nobody chooses: the schedule, the teams, the
 * lines, the ratings and the calibrated model. There are two, they live in
 * data/<id>/, and the daily job pulls them.
 *
 * This file used to be the pool registry, back when the three pools were the
 * app. Pools are leagues now - created from the home page, stored by code, and
 * carrying their own rules (see store/directory.js and core/rules.js) - so what
 * is left here is the half of a league that comes out of the repo rather than
 * out of a person. A league runs one or more pools - a season played for
 * winners or for losers, see POOL_KINDS below - each with a board of its own
 * under the one code, and everything below reads the sport for its games and
 * the league for its rules.
 *
 * `theme` names a palette in src/css/leagues.css, stamped on the root element
 * as data-league so the whole app changes colour with the sport. A league
 * picking losers takes the same palette turned warm, off data-objective.
 *
 * Adding a sport is a folder under data/ and an entry here.
 */

/* Every conference data/cfb/teams.json groups its teams by, power first, the
   way the college plan lists them (plan.json rules.conferenceChoices). */
const CFB_CONFERENCES = Object.freeze([
  "SEC",
  "Big Ten",
  "Big 12",
  "ACC",
  "American",
  "C-USA",
  "MAC",
  "Mountain West",
  "Pac-12",
  "Sun Belt",
  "Independents",
]);

export const SPORTS = Object.freeze({
  nfl: {
    id: "nfl",
    label: "NFL",
    short: "NFL",
    /* Primetime: cool navy under stadium lights. */
    theme: "primetime",
    season: 2026,
    firstKickoff: "2026-09-13",
    /* A line that has moved this far since the week was first priced is
       flagged by the refresh job. A field goal is a lot in the NFL. */
    lineMoveFlag: 2.5,
    ratingLabel: "Power",
    /* The conferences a league on this sport can pick from. */
    conferences: ["AFC", "NFC"],
    /* What a new league on this sport starts with, before anyone changes it
       when making the league or in the settings sheet: one pick a week over
       the regular season's eighteen weeks. The calendar runs on through the
       four playoff rounds (`calendarWeeks`, 22), so a pool can be made to end
       at any of them. No buy back, like college. Plenty of NFL pools do forgive an
       opening loss, but
       a cushion nobody asked for is the one default that cannot be noticed and
       undone later - it reads as real on the strip, the coach spends week 1 as
       though a loss there were covered, and the first anyone knows of it is a
       loss that was not. A pool that grants one turns it on in the sheet, and
       the weeks to cover appear with it. */
    calendarWeeks: 22,
    defaultRules: {
      startWeek: 1,
      endWeek: 18,
      picksPerWeek: 1,
      doubleWeeks: null,
      objective: "win",
      buyBackWeeks: [],
      buyBacks: 0,
      freshPlayoffs: false,
      conferences: ["AFC", "NFC"],
    },
  },

  cfb: {
    id: "cfb",
    label: "College",
    short: "NCAA",
    /* Night turf: near-black green surfaces under a home-field green accent. */
    theme: "turf",
    season: 2026,
    firstKickoff: "2026-09-05",
    /* College lines swing further, so the flag waits for a bigger move. */
    lineMoveFlag: 4,
    ratingLabel: "SP+",
    /* Every FBS conference, with the independents as one more: the
       conferences sheet's list, in the order it shows them. */
    conferences: CFB_CONFERENCES,
    /* Two picks a week and no forgiveness, which is how the college pools
       these boards were built for run. Thirteen weeks of regular season, the
       schedule's, and then the College Football Playoff's four rounds as
       weeks 14 to 17 (`calendarWeeks`), so a pool can be made to run on into
       them - usually on single picks once the doubles stop (`doubleWeeks`). A
       new pool still ends at week 13, as every college pool did. */
    calendarWeeks: 17,
    defaultRules: {
      startWeek: 1,
      endWeek: 13,
      picksPerWeek: 2,
      doubleWeeks: null,
      objective: "win",
      buyBackWeeks: [],
      buyBacks: 0,
      freshPlayoffs: false,
      /* The three the college pools these boards were built for play, which
         is what a new pool picks from until someone changes it in the sheet;
         any of the season's (`conferenceChoices`) can be ticked there
         (mergeRules). */
      conferences: ["SEC", "Big Ten", "Big 12"],
      conferenceChoices: CFB_CONFERENCES,
    },
  },
});

/** Ids in the order a new league offers them. The first is the default. */
export const SPORT_IDS = Object.keys(SPORTS);

/** The sport to fall back on for anything that names one that is gone. */
export function resolveSport(id) {
  return id && id in SPORTS ? id : SPORT_IDS[0];
}

/** What a pick has to do, as the two ways a season can be played. */
const OBJECTIVES = Object.freeze({
  win: { id: "win", label: "winners", hint: "Your pick has to win its game." },
  lose: { id: "lose", label: "losers", hint: "Your pick has to lose its game." },
});

/**
 * Every kind of pool a league can run: each season, played for winners or for
 * losers. The id is what a row, a link and a storage key carry and what a
 * league lists. Whether a kind's picks win or lose is part of what it is, fixed
 * when the league is made, and not a rule anyone changes afterwards - so a
 * league can run an NFL winners pool and an NFL losers pool side by side.
 */
export const POOL_KINDS = Object.freeze(
  Object.fromEntries(
    SPORT_IDS.flatMap((sport) =>
      Object.keys(OBJECTIVES).map((objective) => {
        const id = `${sport}-${objective}`;
        return [
          id,
          Object.freeze({
            id,
            sport,
            objective,
            /* "NFL winners", "College losers": the name a league lists it by. */
            label: `${SPORTS[sport].label} ${OBJECTIVES[objective].label}`,
            /* The two halves of that name, for a readout with one word to a
               line: the topline's pool cell, "College pool" over "Winners". */
            seasonLabel: SPORTS[sport].label,
            objectiveLabel: OBJECTIVES[objective].label,
            /* The chip: the season's short name, marked when the pick has to lose. */
            short: objective === "lose" ? `${SPORTS[sport].short} losers` : SPORTS[sport].short,
            hint: OBJECTIVES[objective].hint,
            /* What a new pool of this kind starts with: its season's rules, played
               this way - and how far its calendar runs (`weeks`), which is no
               rule a pool stores but is the bound a rule given without the
               calendar to hand is held to (mergeRules in core/rules.js): a
               pool made to end at the Super Bowl ends there. */
            rules: Object.freeze({
              ...SPORTS[sport].defaultRules,
              weeks: SPORTS[sport].calendarWeeks,
              objective,
            }),
          }),
        ];
      }),
    ),
  ),
);

/** Kind ids in the order a new league offers them. */
export const KIND_IDS = Object.keys(POOL_KINDS);

/**
 * The kind id for a season played a given way. An unknown season falls back
 * to the first, and anything that is not "lose" is played for winners.
 */
export function kindId(sport, objective) {
  return `${resolveSport(sport)}-${objective === "lose" ? "lose" : "win"}`;
}

/**
 * The kinds a league holds, as a clean list: known ids only, each once, in the
 * registry's order. Empty when nothing usable was given, and the caller decides
 * what that means - an error for a league being made, a fallback for a cached
 * row from before a league could hold more than one pool.
 *
 * @param {string|string[]|undefined} ids
 * @returns {string[]}
 */
export function normaliseKinds(ids) {
  const given = Array.isArray(ids) ? ids : [ids];
  const wanted = new Set(given.filter((id) => typeof id === "string" && id in POOL_KINDS));
  return KIND_IDS.filter((id) => wanted.has(id));
}

/** The kinds a league holds, named: "NFL winners", or "NFL winners & College losers". */
export function kindsLabel(ids) {
  return normaliseKinds(ids)
    .map((id) => POOL_KINDS[id].label)
    .join(" & ");
}
