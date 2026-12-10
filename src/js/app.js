/**
 * Entry point. Loads data, wires the store, and owns the render loop.
 *
 * Two screens. The home page lists the leagues this device is in and is where
 * they are made, joined and shared; a board is one league, opened by code.
 * Which one is showing is `app.view`, and the hash carries it so a league can
 * be linked to (#/l/CODE, or #/l/CODE/KIND for one of a league's pools) and
 * joined from a message (#/join/CODE).
 *
 * Data flow is one-directional either way:
 *   JSON + store -> buildBoard() -> ui modules
 *   ui action    -> mutate entry -> store.save() -> re-render
 */

import { APP_NAME, CONFIG } from "./config.js";
import { POOL_KINDS, KIND_IDS, SPORTS, SPORT_IDS, resolveSport, normaliseKinds } from "./sports.js";
import {
  buildBoard,
  exportPlans,
  importPlans,
  previewHolds,
  slotKey,
  sameEntry,
  searchesSettled,
  seasonFacts,
  weekNamesOf,
} from "./core/plan.js";
import { poolStanding } from "./core/standing.js";
import { ghostCallFrom, ghostInputs, ghostOwed } from "./core/ghost.js";
import { amendable, amendEntry, amendImpact, fixableWeek } from "./core/amend.js";
import { chooseRepair, confirmAmend, dismissAmend } from "./ui/amend.js";
import { readPlans, writePlans } from "./store/plans.js";
import { onSearchSettled, searchRunner } from "./core/search.js";
import { useWorkerForSearch } from "./worker-search.js";
import { createStore, knownEntry } from "./store/index.js";
import {
  accessGranted,
  addPool,
  adoptOldStorage,
  claimId,
  createLeague,
  deleteLeague,
  grantAccess,
  inMyOrder,
  joinLeague,
  knownRow,
  leaveLeague,
  leagueByCode,
  myLeagues,
  myName,
  myId,
  refreshMyLeagues,
  removePool,
  renameMe,
  reorderMyLeagues,
  renameLeague,
  setMyName,
  sharingAvailable,
} from "./store/directory.js";
import { derivePasscodeDigest } from "./core/passcode.js";
import { codeFromHash, leagueHash, normaliseCode } from "./core/code.js";
import { renderLeagueBar, markPoolLoading, markRefreshing } from "./ui/league-bar.js";
import { renderSettings } from "./ui/settings.js";
import { watchDrags } from "./ui/swipe.js";
import { afterMotion, playOnce, prefersReducedMotion, twoFrames } from "./ui/motion.js";
import { renderHome, closeHomePanels, playLeagueExit } from "./ui/home.js";
import { renderPitch, markViewing } from "./ui/pitch.js";
import { renderCall } from "./ui/call.js";
import { renderCoach, leavingChain, stepChain } from "./ui/coach.js";
import { renderSideline } from "./ui/sideline.js";
import { renderBench } from "./ui/bench.js";
import { renderNotices, renderReview } from "./ui/notices.js";
import { renderTabs, initialTab, knownTab } from "./ui/tabs.js";
import { liftDrawer, renderGrab, watchRaise } from "./ui/drawer.js";
import { requireName } from "./ui/name.js";
import { requirePasscode } from "./ui/passcode.js";
import { holdBack, releaseBack } from "./ui/back.js";
import { holdTheZoom } from "./ui/zoom.js";
import { watchRosters } from "./ui/roster.js";
import { formatDuration } from "./core/refresh.js";

const el = {
  start: document.getElementById("start"),
  home: document.getElementById("home"),
  /** The home page's create and join sheets, kept out of the redrawn list. */
  homeSheets: document.getElementById("home-sheets"),
  board: document.getElementById("board"),
  startup: document.getElementById("startup"),
  startupStatus: document.getElementById("startup-status"),
  notices: document.getElementById("notices"),
  /** The readout: the field and drive line, then the week's call. */
  pitch: document.getElementById("pitch"),
  /** The coach's case: the openings it weighed for the week being looked at. */
  coach: document.getElementById("coach"),
  call: document.getElementById("call"),
  /** The drawer's three panels, and the two of them a week turns. */
  sideline: document.getElementById("sideline"),
  bench: document.getElementById("bench"),
  weekPanel: document.getElementById("view-week"),
  burnPanel: document.getElementById("view-burn"),
  benchLegend: document.getElementById("bench-legend"),
  /** The box the three panels stand in. Put away whole once a run is over. */
  panels: document.getElementById("views"),
  tabs: document.getElementById("tabs"),
  /** Where how the run ended goes, once it has: the foot of the drawer. */
  review: document.getElementById("review"),
  /** The handle that raises the drawer over the field (ui/drawer.js). */
  grab: document.getElementById("grab"),
  league: document.getElementById("league"),
  settings: document.getElementById("settings"),
  /** The league bar: the way back, the name, the pool picker and the gear. A board's, so hidden on the home page. */
  leagueBar: document.getElementById("league-bar"),
  shell: document.querySelector(".shell"),
};

const app = {
  /**
   * "home" or "board": the page that is up. Null until the launch has put one
   * up - the board a link opens is built behind the startup layer, and the home
   * page is drawn only once no link has opened one - so that a launch is never
   * mistaken for leaving a page that was never there.
   */
  view: null,
  /**
   * Whether the startup layer is still over the app. The page ships with
   * `is-starting` on the body and finishStartup takes both down together; the
   * class is for the stylesheet, this is for the script.
   */
  starting: true,
  /** The open league: {code, name, kinds}. Null on the home page. */
  league: null,
  /** Which of the open league's pools the board is showing: a kind id (see sports.js). */
  kind: null,
  /** This device's leagues, as the home page knows them. */
  leagues: [],
  /** Whether the shared copy of that list is still on its way. */
  leaguesLoading: true,
  /** This person's name, which rides along on every lock. */
  name: "",
  /** A line for the home page: a code that did not open, a create that failed. */
  homeMessage: "",
  /** The league being opened from the home page's list, whose card says so; null otherwise. */
  opening: null,
  /** Each season's calendar for the new-league sheet, by sport, and its read (ensureSeasons). */
  seasons: null,
  seasonsLoad: null,
  plan: null,
  teams: null,
  odds: null,
  schedule: null,
  ratings: null,
  /** Ratings fitted to this season's pulls. Null when the file is not there. */
  form: null,
  /** The league's fitted probability model. Null falls back to the defaults. */
  calibration: null,
  /** Player availability, kept by hand. Null means nothing reported. */
  availability: null,
  /** The pool's size and pick popularity, kept by hand. Null, and the field is implied. */
  pool: null,
  entry: { picks: {}, swaps: {} },
  store: null,
  /** The week being looked at: the call, the case and the sideline follow it. */
  viewWeek: 1,
  /** Which of that week's slots the sideline is filling. */
  activeSlot: 0,
  activeTab: initialTab(),
  /**
   * Whether the drawer is open over the field. A phone thing: shut, the drawer
   * is its grab and its tab bar on the bottom edge and the readout has the
   * screen; open, the field folds away and the list has it (see ui/drawer.js).
   * Every board opens with it shut, the way every visit opens on the sideline.
   */
  raised: false,
  /**
   * The played slot whose lock is being corrected (core/amend.js), as its
   * slot key, or null. Set by the card's pencil; the list opens to every team
   * the slot could have been while it is.
   */
  amend: null,
  /**
   * Later slots a correction emptied, still to be picked again: the sheet that
   * lists them comes back after each lock until none are left.
   */
  repair: [],
  effect: null,
  /**
   * One line for the notices area, and what put it there: null, or
   * {from, text}. `from` names the action ("sync", "refresh", "rename",
   * "delete", "remove", "switch") so that action going through later takes
   * back its own failure and nobody else's (say / unsay).
   */
  message: null,
  tickTimer: null,
  unsubscribe: null,
  switching: false,
  /**
   * Whether the board on screen has been faded out for the one replacing it
   * (fadeBoardOut). Inside a switch, not the whole of one: the board stays
   * solid while the next is got ready, and goes only once there is one.
   */
  faded: false,
  recommendTimer: null,
  /** A rebuild owed to the bracket moving onto, or off, a pick pending (see followTheBracket). */
  previewTimer: null,
  /**
   * The motion an action is playing on the board, as a promise of its end
   * (playEffect). Null while nothing is. What a search landing and an inline
   * search wait on (stillness), so neither cuts a keyframe short.
   */
  motion: null,
  /** A repaint owed to a search that landed while that motion ran (repaintAfterMotion). */
  repaintOwed: false,
  /**
   * Whether the board on screen is still arriving: opened, but painted before
   * its season plan landed. Until the plan is in, a render is the rest of the
   * board turning up rather than the board changing, and must not be settled
   * in a second time on top of the entrance (see playDataUpdates).
   */
  arriving: false,
};

/**
 * Which keyframe an action should play on the slot it changed.
 *
 * A lock strikes a bright line round every box on the card whose border it has
 * just closed up (ink-strike in motion.css, the state itself in field.css). It
 * is on the slot rather than on the card because that is what this knows how
 * to find; the card's own rectangle is reached from it with :has().
 */
const EFFECT_FOR = { lock: "fx-lock", pick: "fx-swap" };

/**
 * What turns when the week does: a box that clips the slide, and the thing
 * inside it that moves across.
 *
 * The field is deliberately not here. Its yard lines stay put, while the one
 * bracket tracking the selected week follows the drag through trackFieldTurn;
 * a board where the whole field slid too would have nothing standing still to
 * read the movement from. Nor is the bench, which says the same thing whatever
 * week is open.
 */
const SLIDING = [
  { key: "call", clip: "#call", moves: ".call" },
  { key: "coach", clip: "#coach", moves: ".coach__page" },
  { key: "week", clip: "#view-week", moves: "#sideline" },
];

/**
 * Feedback has to be applied AFTER the render that produced the new markup -
 * innerHTML replaces the node, so anything set beforehand is thrown away.
 *
 * How long any of it lasts is not written here. Every duration in the app
 * lives in the stylesheet that draws it, and ui/motion.js asks the browser
 * when a move is over - a keyframe shortened in motion.css used to leave a
 * class hanging on for a beat, and a keyframe lengthened had its class
 * stripped mid-flight, with nothing in the repo able to catch either.
 *
 * @returns {{className:string, nodes:HTMLElement[]}|null} What was decorated,
 *   so the render can keep other motion off the same nodes.
 */
function playEffect() {
  const effect = app.effect;
  app.effect = null;
  if (!effect) return null;

  // The call shows the week being looked at, which is the week that was tapped.
  const slots =
    effect.slot === null
      ? [...el.call.querySelectorAll(`.call__slot[data-week="${effect.week}"]`)]
      : [
          el.call.querySelector(
            `.call__slot[data-week="${effect.week}"][data-slot="${effect.slot}"]`,
          ),
        ].filter(Boolean);
  if (slots.length === 0) return null;

  const plays = slots.map((slot) => {
    slot.classList.add(effect.className);
    const play = afterMotion(slot);
    play.then(() => slot.classList.remove(effect.className));
    return play;
  });
  // The board's motion, for whatever has to wait on it (stillness). Cleared
  // when it ends, unless a later action has put its own in its place.
  const motion = Promise.all(plays).then(() => {
    if (app.motion === motion) app.motion = null;
  });
  app.motion = motion;
  return { className: effect.className, nodes: slots };
}

/**
 * Resolves once nothing an action started is still moving on the board.
 *
 * A render replaces the nodes whose markup changed, and a search on this
 * thread stalls whatever is moving, so both wait here: the repaint for a
 * search that landed (repaintAfterMotion) and the inline search itself
 * (scheduleRecommendation). An action begun during the wait is waited on too.
 * Read off the animations themselves (afterMotion in ui/motion.js), not off a
 * clock beside them.
 */
async function stillness() {
  let motion;
  while ((motion = app.motion)) await motion;
}

/**
 * A search has landed (onSearchSettled in main): paint it in, once the board
 * is still.
 *
 * The result is in the cache the moment it lands; only the paint waits. The
 * search behind a lock's "if locked" number used to land inside the lock's
 * own keyframes and paint at once, and the paint replaced the slot the
 * keyframes were on - which is what a stall on the first lock of a session
 * was. Landings while the wait is on are one repaint, and a tap in the
 * meantime takes it: the render the tap makes reads the same cache.
 */
function repaintAfterMotion() {
  if (app.view !== "board") return;
  if (!lastBoard?.recommendationPending && !lastBoard?.previewPending && !lastBoard?.routePending)
    return;
  if (app.repaintOwed) return;
  app.repaintOwed = true;
  stillness().then(() => {
    if (!app.repaintOwed) return;
    app.repaintOwed = false;
    if (app.view !== "board") return;
    if (!lastBoard?.recommendationPending && !lastBoard?.previewPending && !lastBoard?.routePending)
      return;
    render({ search: false });
  });
}

/**
 * Repaint for the sport, and for what its picks have to do. Every colour in
 * the app hangs off these two attributes (see src/css/leagues.css), so a
 * change of league is two writes rather than a class on each component. The
 * browser chrome is told too, or the status bar keeps the last league's
 * colour.
 *
 * A league picking losers takes its sport's surfaces under a warm accent: two
 * leagues on the same schedule wanting opposite results should not look
 * identical.
 */
function applyTheme(sport, objective = "win") {
  document.documentElement.dataset.league = resolveSport(sport);
  document.documentElement.dataset.objective = objective === "lose" ? "lose" : "win";
  // Not while the startup layer is up: the bar keeps the launch screen's
  // colour (index.html) until the layer leaves, and finishStartup tints it.
  if (!app.starting) tintStatusBar();
}

/** The status bar, in the colour of the ground the app is standing on. */
function tintStatusBar() {
  const meta = document.querySelector('meta[name="theme-color"]');
  if (!meta) return;
  const styles = getComputedStyle(document.documentElement);
  const ground = styles.getPropertyValue("--ground").trim();
  if (ground) meta.setAttribute("content", ground);
}

/**
 * One-shot entrance for the new league's board. Applied after the render that
 * built it, for the same reason playEffect is: innerHTML has just replaced the
 * nodes an earlier class would have been sitting on.
 */
function playSwitch() {
  playOnce(el.shell, ["is-switching"]);
}

/**
 * Resolve once the board on screen has finished leaving.
 *
 * `is-swapping` fades the notices, the readout and the drawer together (see
 * motion.css); the readout is the one in the middle of it, so its transition
 * is the board's. Asked of the browser rather than counted off a timer here -
 * the wait used to be a hundred and fifty milliseconds written beside a
 * hundred-and-sixty-millisecond transition, and it ran in full even with
 * motion switched off.
 */
function boardFaded() {
  return afterMotion(document.querySelector(".readout"), { subtree: false });
}

/**
 * Take the board on screen away for the one replacing it, and resolve once it
 * has gone. The two frames are what get the fade painted at all: a search that
 * falls back to this thread would otherwise block it before the browser drew
 * the first of them.
 */
async function fadeBoardOut() {
  app.faded = true;
  el.shell?.classList.add("is-swapping");
  await twoFrames();
  await boardFaded();
}

/**
 * And put it back, whichever way the switch went.
 *
 * @returns {boolean} Whether it had been faded, so the caller knows whether an
 *   entrance is owed: one over a board that never left is a board flinching.
 */
function unfadeBoard() {
  const was = app.faded;
  app.faded = false;
  el.shell?.classList.remove("is-swapping");
  return was;
}

/**
 * The classes a page change puts on a page, in two halves.
 *
 * Kept apart because the halves are cleared at different moments: a page has
 * finished leaving as soon as the next one is up, but the one arriving is
 * still arriving then, and stripping its classes there is exactly what stopped
 * a board from ever animating in - so those come off when the keyframes they
 * name are over (playOnce in ui/motion.js). Both together is settlePages,
 * where the change is not an animation at all.
 */
const PAGE_LEAVE_CLASSES = ["is-page-leaving", "is-page-leaving--in", "is-page-leaving--out"];
const PAGE_ENTER_CLASSES = ["is-page-entering", "is-page-entering--in", "is-page-entering--out"];
const PAGE_CLASSES = [...PAGE_LEAVE_CLASSES, ...PAGE_ENTER_CLASSES];

/**
 * Send a page away: it goes the way you are travelling and stops taking taps.
 *
 * @param {HTMLElement|null} page
 * @param {"in"|"out"} way "in" for stepping into a league, "out" for stepping
 *   back to the list of them. The two scale opposite ways, which is what makes
 *   the step read as forward or back rather than as a swap.
 * @returns {Promise<void>} Resolves when the page has gone, so a caller can
 *   sequence the halves without knowing the timing. Already resolved with
 *   motion reduced, or for a page that was not on screen to begin with, and
 *   then the change is a straight swap.
 */
function leavePage(page, way) {
  if (!page || page.hidden || prefersReducedMotion()) return Promise.resolve();
  page.classList.add("is-page-leaving", `is-page-leaving--${way}`);
  // The page's own fade, not its children's: subtree off, or this would wait
  // for whatever the page it is replacing still has running inside it.
  return afterMotion(page, { subtree: false });
}

/**
 * And bring one on: it comes from the other side of the same move, in bands a
 * beat apart (see motion.css).
 *
 * One-shot, applied after the render that built the page, for the same reason
 * playEffect and playSwitch are - innerHTML has just replaced the nodes an
 * earlier class would have been sitting on.
 */
function enterPage(page, way) {
  if (!page) return;
  page.classList.remove(...PAGE_LEAVE_CLASSES);
  playOnce(page, ["is-page-entering", `is-page-entering--${way}`]);
}

/** Whatever a page change left on either page, off. */
function settlePages() {
  for (const page of [el.home, el.board]) {
    page?.classList.remove(...PAGE_CLASSES);
  }
}

/**
 * Local identity, saved as `by` on every lock and result: this person's id
 * (store/directory.js myId) and the name they gave on first run. The board
 * does not show it, but a league with several people in it records who did
 * what and when. A `let`, because a phone can become somebody the app already
 * knows by taking their id off another phone (claimId), and every lock after
 * that is theirs.
 */
let ME = myId();

/**
 * Every file a board reads, in the order loadLeague unpacks them, and how many
 * of them it cannot open without. The first five are the season itself; the
 * rest each have a default (see loadLeague), and two of them do not exist for
 * most pools.
 *
 * One list, because the home page warms the same files it will need a tap
 * later (warmBoardData) and a second copy of it would drift.
 */
const BOARD_FILES = [
  "plan.json",
  "teams.json",
  "odds.json",
  "schedule.json",
  "ratings.json",
  "form.json",
  "calibration.json",
  "availability.json",
  "pool.json",
];

/** How many of BOARD_FILES a board cannot open without. */
const BOARD_FILES_REQUIRED = 5;

/**
 * The files a season is described by, which do not change while the app is
 * open: the calendar, the roster, the fixtures, the ratings it shipped with and
 * the fitted model. Read once per sport and held for the session.
 */
const SETTLED_FILES = new Set([
  "plan.json",
  "teams.json",
  "schedule.json",
  "ratings.json",
  "calibration.json",
]);

/**
 * And how long the rest are trusted for: the lines, the fit to them, the
 * availability reports and the pool's numbers, all of which the refresh job
 * rewrites. Long enough that switching between a league's pools is free, short
 * enough that a board left open all evening is not reading this morning's
 * lines the next time it is opened.
 */
const FRESH_FOR_MS = 5 * 60 * 1000;

/** Per sport and file: the request that answered, when it went out, and when it goes stale. */
const files = new Map();

/**
 * Read a data file. The artifact build has no sibling files to fetch, so the
 * bundler inlines the JSON blobs on `globalThis.SUDDEN_DEATH_DATA` and this
 * short-circuits. On Pages it fetches, once.
 *
 * Every caller gets its own copy, because loadLeague writes the pool's
 * objective into the plan's rules and two pools of one league would otherwise
 * be reading each other's.
 */
/**
 * A new league's pools start in the week their season is in now. A league
 * made in week 8 never played weeks 1-7, so they are no part of its field, its
 * chart or its picks - and the plan's own startWeek (week 1) would put them
 * there. Before the season it is week 1 anyway. A sport whose odds will not
 * load keeps the plan's start; the settings sheet can still move it.
 *
 * @param {string[]} kinds
 * @returns {Promise<Object<string,{startWeek:number}>>} Overrides by kind.
 */
async function startingNow(kinds) {
  const rules = {};
  for (const id of normaliseKinds(kinds)) {
    const { sport } = POOL_KINDS[id];
    const [plan, odds] = await Promise.all([
      loadJson("plan.json", sport).catch(() => null),
      loadJson("odds.json", sport).catch(() => null),
    ]);
    const week = openWeek(plan, odds);
    if (week > 1) rules[id] = { startWeek: week };
    // Made once the regular season is over, a pool plays what is left of the
    // season - the playoffs, to the final - rather than the one round it was
    // made in. And one pick a round: two a round with no repeats asks for
    // both sides of the final, which no run survives.
    const { endWeek, weeks } = POOL_KINDS[id].rules;
    if (rules[id] && week > endWeek) {
      if (weeks > week) rules[id].endWeek = weeks;
      rules[id].picksPerWeek = 1;
    }
  }
  return rules;
}

/** How long after a week's first kickoff its slate is certainly played. */
const WEEK_PLAYED_MS = 7 * 24 * 3600 * 1000;

/**
 * The first week a pool made now can still play: the week the odds feed is on,
 * or the next one once that week's slate is a week behind us.
 *
 * The feed stays on a week until the next is five days off (scripts/lib/
 * weeks.mjs), which in a gap between rounds leaves it on a week that is over:
 * college's last regular week is three weeks before its playoff's first round,
 * and a pool made in between started - and, since that was the regular
 * season's last week, ended - on a week nobody could pick any more.
 *
 * @param {object|null} plan
 * @param {object|null} odds
 * @param {number} [now]
 * @returns {number} 1 before the season, or when the feed says nothing.
 */
function openWeek(plan, odds, now = Date.now()) {
  const week = Number(odds?.currentWeek);
  if (!Number.isInteger(week) || week <= 1) return 1;
  const weeks = plan?.weeks ?? [];
  const at = weeks.findIndex((entry) => entry.week === week);
  const kickoff = Date.parse(`${weeks[at]?.kickoff}T00:00:00Z`);
  const next = at >= 0 ? weeks[at + 1] : null;
  return next && now >= kickoff + WEEK_PLAYED_MS ? next.week : week;
}

/**
 * What the new-league sheet needs to set a pool's rules before there is a
 * board: each season's calendar and what its weeks are called, the week it is
 * in now - which a new pool starts on, as startingNow says - and how many teams
 * it has, which caps the picks a week. Read once, off the files a board reads
 * anyway, and the home page painted again when they are in.
 *
 * A season whose files will not load is left out, and the sheet offers no rules
 * for its pools: they are made on their defaults, as every league used to be,
 * and the gear inside the board can still change them.
 */
function ensureSeasons() {
  app.seasonsLoad ??= Promise.all(
    SPORT_IDS.map(async (sport) => {
      try {
        const [plan, teams, odds] = await Promise.all([
          loadJson("plan.json", sport),
          loadJson("teams.json", sport),
          loadJson("odds.json", sport).catch(() => null),
        ]);
        const names = weekNamesOf(plan);
        return [
          sport,
          {
            weeks: plan.weeks.map((entry) => entry.week),
            names: Object.fromEntries(Object.entries(names).map(([at, name]) => [at, name.short])),
            currentWeek: openWeek(plan, odds),
            // How many teams it has and in which conferences, and which of its
            // weeks are playoff rounds: what bounds the picks a week, and
            // whether the sheet asks about conferences and the playoffs.
            ...seasonFacts(plan, teams),
          },
        ];
      } catch {
        return null;
      }
    }),
  ).then((entries) => {
    app.seasons = Object.fromEntries(entries.filter(Boolean));
    if (!el.home.hidden) paintHome();
  });
  return app.seasonsLoad;
}

async function loadJson(name, sport = POOL_KINDS[app.kind]?.sport) {
  // Per sport, not per league: every league on the NFL schedule is priced off
  // the one data/nfl pull, however many of them there are.
  const folder = resolveSport(sport);
  const preloaded = globalThis.SUDDEN_DEATH_DATA?.[folder]?.[name];
  if (preloaded) return structuredClone(preloaded);
  return structuredClone(await fetchJson(folder, name));
}

/**
 * The request for one file, shared by everything that asks for it while it is
 * still fresh. A league switch used to re-fetch all nine files even between two
 * pools on the same season, where seven of them are the same bytes.
 *
 * No cache-busting query. The fetch is `no-store`, which is what actually keeps
 * the browser out of it, and the service worker goes to the network for data
 * files first anyway (sw.js) - the query string only ever made every launch
 * store the same file under a new key.
 */
function fetchJson(folder, name) {
  const key = `${folder}/${name}`;
  const held = files.get(key);
  if (held && held.until > Date.now()) return held.request;

  const request = fetch(`${CONFIG.dataPath}/${folder}/${name}`, { cache: "no-store" }).then(
    (response) => {
      if (!response.ok) {
        const error = new Error(`Could not load ${folder}/${name} (${response.status})`);
        error.status = response.status;
        throw error;
      }
      return response.json();
    },
  );
  // A file the season does not have is known to be missing for as long as a
  // fresh one is trusted: the optional ones are missing on most boards, and
  // asking again on every open was two round trips for two 404s that the home
  // page had already paid for. Not for good, so a form.json written mid-season
  // is still picked up. Any other failure - the network, a bad answer - is not
  // an answer to hold on to at all, and the open asks again.
  const at = Date.now();
  request.catch((error) => {
    if (error?.status === 404) files.set(key, { request, at, until: at + FRESH_FOR_MS });
    else files.delete(key);
  });
  files.set(key, {
    request,
    at,
    until: SETTLED_FILES.has(name) ? Infinity : at + FRESH_FOR_MS,
  });
  return request;
}

/**
 * When a pool's board last went to the network for what can change under it -
 * the lines, the fit to them, the reports and the pool's numbers - taken as
 * the oldest of those reads, since that is how far behind the board can be.
 * The picks are not in it: they come over realtime and are never stale.
 *
 * What the topline's Checked cell counts from (ui/league-bar.js). Null when
 * nothing has been read yet, and always in the artifact build, whose data is
 * inlined rather than fetched.
 *
 * @param {string|null} kind
 * @returns {number|null}
 */
function checkedAt(kind) {
  if (!POOL_KINDS[kind]) return null;
  const folder = resolveSport(POOL_KINDS[kind].sport);
  let oldest = null;
  for (const name of BOARD_FILES) {
    if (SETTLED_FILES.has(name)) continue;
    const at = files.get(`${folder}/${name}`)?.at;
    if (Number.isFinite(at) && (oldest === null || at < oldest)) oldest = at;
  }
  return oldest;
}

/**
 * Drop what a pool is allowed to have changed, so the next read goes out to
 * the network for it.
 *
 * For the refresh button, which is somebody saying the five minutes are not
 * the point - they want to know now. The season's own files are left where
 * they are: the calendar, the roster, the fixtures and the model do not move
 * while the app is open (SETTLED_FILES), and throwing them away would turn a
 * check for a new line into a reload of the whole season.
 *
 * @param {string} kind
 */
function forgetPoolFiles(kind) {
  const folder = resolveSport(POOL_KINDS[kind]?.sport);
  for (const name of BOARD_FILES) {
    if (!SETTLED_FILES.has(name)) files.delete(`${folder}/${name}`);
  }
}

/**
 * Start reading the season files for the sports this device's leagues play,
 * as soon as the device's list of them is read (reloadLeagues).
 *
 * Opening a league used to be the first moment any of them was asked for, so
 * the tap on Open paid for nine round trips before a board could be built -
 * and the step from the list to the league was that wait with nothing in it.
 * The list on the device already says which seasons its leagues are on, so
 * the fetches go out with it and the tap finds them answered - and so does a
 * launch straight into a league from a link, whose files are on their way
 * while the directory is still being asked about the list.
 *
 * Deliberately quiet: this is a head start, not a load. Every failure is the
 * open's to report, and a file that would not come is asked for again there
 * (fetchJson drops it from the cache).
 */
function warmBoardData() {
  const sports = new Set(
    app.leagues.flatMap((league) =>
      normaliseKinds(league.kinds).map((kind) => POOL_KINDS[kind]?.sport),
    ),
  );
  for (const sport of sports) {
    if (!sport) continue;
    for (const name of BOARD_FILES) loadJson(name, sport).catch(() => {});
  }
}

/**
 * How many pools to plan ahead. The plan cache holds eight (CACHE_SIZE in
 * core/plan.js) and the board in use wants room in it for the plans a lock and
 * its undo flip between, so this stops short of filling it: a device in more
 * leagues than this plans the first few and opens the rest the old way.
 */
const WARM_POOL_LIMIT = 6;

/** Whether a pool is being planned ahead, so two triggers do not both start. */
let warming = false;

/**
 * The board each pool was last planned for, as the entry it was planned on.
 *
 * Warming is triggered from several places - the list refreshing, a board
 * arriving, the launch settling - and without this every one of them rebuilt
 * every pool from scratch to ask for a plan that was already in the cache.
 * That build is the same work a render is, and on a phone it landed in the
 * middle of the next thing the person did.
 *
 * The entry is the fingerprint because it is the only input that moves while
 * the app is open: a lock on another device, a pool's rules changed. The
 * season's files behind it are fixed for the session (BOARD_FILES), and a new
 * odds pull arrives as a new file and a new signature, which the plan cache
 * sorts out for itself.
 */
const warmed = new Map();

/**
 * Whether now is a moment to spend on a board nobody has asked for.
 *
 * The search is the worker's, so this is not about the main thread being free
 * - it is about the queue. The worker answers one search at a time, and a
 * search queued in front of a lock is that lock waiting. So: never while a
 * screen is changing, never while the board on screen is itself waiting on a
 * plan, and never behind the startup layer, where settleBeforeReveal is
 * holding the launch open until every search in flight has landed and a warm
 * one would be counted among them.
 *
 * Without a worker there is nowhere to run a search that is not this thread,
 * and freezing the home page to plan a board nobody is looking at is not a
 * trade worth making: the cold board plans itself when it is opened, as it
 * always did.
 */
function canWarm() {
  if (!searchRunner() || app.switching) return false;
  if (app.starting) return false;
  if (
    app.view === "board" &&
    (lastBoard?.recommendationPending || lastBoard?.previewPending || lastBoard?.routePending)
  ) {
    return false;
  }
  return true;
}

/**
 * Plan every pool this device can open, before anybody opens one.
 *
 * The season's files have been warmed since the list was read (warmBoardData),
 * but a board is not its files: the expensive part is the beam search over the
 * remaining season, and that was only ever run the first time a pool was
 * actually looked at. So the first NFL board of a session waited for one and
 * the first college board waited for another - each pool awkward once and
 * smooth forever after, which is exactly what a cache with nothing in it looks
 * like from the outside.
 *
 * This fills it. Each pool is built here exactly as opening it would build it
 * - the same files, the same entry, the same week and slot in hand (poolFiles
 * and boardInputs) - because a plan is only ever found again under the
 * signature it was filed with, and a single input out of step is a search run
 * for nobody. The build is thrown away; the plan it asked for is the point.
 *
 * One pool at a time, each behind an idle callback, and the whole thing gives
 * up the moment the app has something better to do.
 */
async function warmPools() {
  if (warming || !canWarm()) return;
  warming = true;
  try {
    for (const { league, kind } of poolsToWarm()) {
      await whenIdle();
      if (!canWarm()) break;
      await warmPool(league, kind);
    }
  } finally {
    warming = false;
  }
}

/** Every pool on the device's list, bar the one already on the board. */
function poolsToWarm() {
  const pools = [];
  for (const league of app.leagues) {
    for (const kind of normaliseKinds(league.kinds)) {
      if (!POOL_KINDS[kind]) continue;
      if (league.code === app.league?.code && kind === app.kind) continue;
      pools.push({ league, kind });
    }
  }
  return pools.slice(0, WARM_POOL_LIMIT);
}

/**
 * One pool, planned and forgotten.
 *
 * The entry is the row this session has already read, or this device's own
 * copy (knownEntry in store/index.js) - no store, because opening one is a
 * round trip and a live subscription for a board nobody has asked to see. A
 * copy that turns out to be a version behind is not wrong, only wasted: the
 * open reads the real row, gets a different signature and searches for itself.
 *
 * Quiet about everything. This is a head start, not a load, and every failure
 * in it is the open's to report.
 */
async function warmPool(league, kind) {
  try {
    const key = `${league.code}/${kind}`;
    const entry = knownEntry(league.code, kind);
    // Cheap next to the build below: an entry is the picks and the rules, not
    // the season.
    const fingerprint = JSON.stringify(entry);
    if (warmed.get(key) === fingerprint) return;

    const files = await poolFiles(kind);
    if (!canWarm()) return;
    warmed.set(key, fingerprint);
    buildBoard({
      ...boardInputs({ ...files, entry }),
      allowSearch: Boolean(searchRunner()),
    });
    await searchesSettled({ rehearsals: true });
  } catch {
    /* a head start, not a load */
  }
}

/**
 * Whether each pool of the open league is still in it, for the picker to mark
 * the ones that are out. Keyed by league code and kind, like the rows
 * (store/rows.js), so a league switch never shows one league's standings
 * against another's pools.
 */
const standings = new Map();

/** The entry each standing was worked out from, so it is worked out once. */
const stood = new Map();

/** Whether a read is already running, so a run of renders starts only one. */
let reading = false;

/**
 * Work out where the open league's other pools stand.
 *
 * A pool being out is the one thing about it worth knowing before you switch
 * to it: the picker names two pools and, on the board, they look exactly alike
 * whether one of them ended in week 3 or is still alive in week 11. The board
 * itself answers this for the pool you are on, and for the others it is
 * core/standing.js - the rules, the locks and the finals, and none of the
 * pricing or the search a whole board would cost.
 *
 * Behind a fingerprint of the entry, like warmPool: this is called from every
 * render, and the answer only moves when somebody locks a pick or a final
 * lands. The plan and the odds come from the same per-sport cache the board
 * reads, so a league whose pools share a season pays for neither twice.
 *
 * Quiet, and off to the side: a standing that cannot be worked out is a mark
 * the picker does not draw, not a board that fails to open.
 */
async function readStandings() {
  const league = app.league;
  // Every render calls this and the first answer is a file read away, so
  // without the guard a tap and the search landing behind it would both start
  // the same work. Whatever the one in flight misses, the next render asks for.
  if (!league || reading) return;

  reading = true;
  try {
    await eachStanding(league);
  } finally {
    reading = false;
  }
}

/** The work itself: one pool at a time, and the bar once if any of them moved. */
async function eachStanding(league) {
  let changed = false;
  for (const kind of normaliseKinds(league.kinds)) {
    const key = `${league.code}/${kind}`;
    // The pool on the board has already been priced in full; its own board is
    // the answer, and render() files it. This is for the ones nobody is
    // looking at.
    if (kind === app.kind) continue;

    const entry = knownEntry(league.code, kind);
    const fingerprint = JSON.stringify(entry ?? null);
    if (stood.get(key) === fingerprint) continue;

    try {
      const sport = POOL_KINDS[kind].sport;
      const [plan, odds] = await Promise.all([
        loadJson("plan.json", sport),
        loadJson("odds.json", sport),
      ]);
      // The league moved on while the files were coming; this answer is for a
      // board nobody is on.
      if (app.league?.code !== league.code) return;
      const standing = poolStanding({
        plan,
        odds,
        entry,
        objective: POOL_KINDS[kind].objective,
      });
      stood.set(key, fingerprint);
      if (standings.get(key)?.eliminated !== standing.eliminated) changed = true;
      standings.set(key, standing);
    } catch {
      /* a mark on a menu row, not a board */
    }
  }

  // Only the bar, and only when a row's mark actually changed: this runs after
  // a render that has already drawn everything else.
  if (changed && app.view === "board") {
    renderLeagueBar(el.league, barState(app.kind), BAR_HANDLERS);
  }
}

/** What the picker is drawn from: the open league, the pool showing, and where each pool stands. */
function barState(kind) {
  return {
    league: app.league,
    kind,
    me: ME,
    standings: standingsFor(app.league),
    checkedAt: checkedAt(kind),
  };
}

/** The standings of one league's pools, as the picker wants them: kind -> standing. */
function standingsFor(league) {
  const found = {};
  for (const kind of normaliseKinds(league?.kinds)) {
    const standing = standings.get(`${league.code}/${kind}`);
    if (standing) found[kind] = standing;
  }
  return found;
}

/**
 * Resolve when the browser has a moment to spare, or soon enough anyway.
 *
 * The search itself is the worker's, but building the board to ask for it is
 * this thread's, and it is the same work a render does - not free on a phone.
 * The timeout is what stops a device that never goes idle from never warming.
 */
function whenIdle(timeout = 1500) {
  return new Promise((resolve) => {
    if (typeof globalThis.requestIdleCallback === "function") {
      globalThis.requestIdleCallback(() => resolve(), { timeout });
    } else {
      setTimeout(resolve, 150);
    }
  });
}

/**
 * Keep the plans this session has worked out, so the next launch opens on a
 * board that is already planned (store/plans.js).
 *
 * Behind a wait, and behind an idle callback after it: a plan is tens of
 * kilobytes of JSON and serialising the lot of them on every search that lands
 * would be a stall in the middle of exactly the moments this app spends its
 * time protecting.
 */
let savingPlans = null;

function rememberPlans() {
  clearTimeout(savingPlans);
  savingPlans = setTimeout(async () => {
    savingPlans = null;
    await whenIdle();
    writePlans(exportPlans());
  }, 3000);
}

let lastBoard = null;

/**
 * Everything buildBoard needs from a loaded league, minus the search flag.
 *
 * @param {object} [source] The board's state: `app` for the one on screen, or
 *   a league prepared off-screen (prepareLeague). One function either way, so
 *   a board built ahead of the tap is built from exactly what the tap will
 *   build from - which is the whole point of building it early, since a
 *   different input is a different signature and a wasted search.
 */
function boardInputs(source = app) {
  return {
    plan: source.plan,
    odds: source.odds,
    teams: source.teams,
    schedule: source.schedule,
    ratings: source.ratings,
    form: source.form,
    calibration: source.calibration,
    availability: source.availability,
    pool: source.pool,
    entry: source.entry,
    refreshSchedule: CONFIG.refresh,
    // The slot the lock button would lock, so "if locked" prices that lock and
    // not every pick pending on the board (heldFor in core/plan.js).
    inHand: { week: source.viewWeek, slot: source.activeSlot },
  };
}

/**
 * How long the field takes to slide its bracket to a week, with room to spare:
 * the smooth scroll the browser runs for it (markViewing in ui/pitch.js) and
 * the week sliding in behind a drag (week-slide-in in motion.css, 280 ms).
 * A rebuild inside that window replaces the field under its own scroll, and
 * the bracket jumps the rest of the way.
 */
const BRACKET_SETTLE_MS = 400;

/**
 * The bracket has moved: rebuild the board if the move gives "if locked" a
 * different lock to rehearse.
 *
 * The number prices the lock the slot in hand would make (boardInputs), so the
 * bracket moving onto a pending pick, or off one onto a slot with nothing to
 * lock (where the readout shows a dash), changes what the readout says. A move
 * between two slots with nothing pending in either costs nothing here.
 * `before` is what the readout was for before the move (previewHolds).
 *
 * @param {string} before
 * @param {{settle?:boolean}} [options] `settle` waits for the field to finish
 *   sliding first; a slot changing hands within a week has nothing to wait for.
 */
function followTheBracket(before, { settle = false } = {}) {
  if (!lastBoard || previewHolds(lastBoard, boardInputs().inHand) === before) return;
  clearTimeout(app.previewTimer);
  if (!settle) {
    app.previewTimer = null;
    render({ search: false });
    return;
  }
  app.previewTimer = setTimeout(() => {
    app.previewTimer = null;
    if (app.view === "board" && !app.switching) render({ search: false });
  }, BRACKET_SETTLE_MS);
}

/**
 * Capture stable UI nodes before a render so changed replacements can settle
 * in.
 *
 * What counts as a change is each module's own business: a node that wants the
 * settle carries `data-motion-key` to say which node it is across renders and
 * `data-motion-signature` to say what it is showing. This used to read the
 * node's classes and serialise its innerHTML instead, which meant every update
 * built a string of the whole board twice - once before and once after - and
 * threw both away. It also read as a change when nothing anyone could see had
 * changed, since any attribute a render happened to write differently was in
 * the string.
 */
function captureMotionState() {
  const state = new Map();
  for (const node of el.shell?.querySelectorAll("[data-motion-key]") ?? []) {
    state.set(node.dataset.motionKey, node.dataset.motionSignature ?? "");
  }
  return state;
}

/**
 * Animate only nodes whose content or state styling changed during the render.
 *
 * The slot a tap just changed is left out: its own effect is the feedback, and
 * this settle on top of it read as the card dipping and rising again. A pick's
 * rise moves the same rows this would; a lock's ring and wash are the whole of
 * what a lock should do. The settle is for changes that arrive without a tap -
 * another device's edit, the optimiser filling in behind a stand-in, a refresh.
 *
 * @param {Map<string,string>} previous Signatures from before the render.
 * @param {{className:string, nodes:HTMLElement[]}|null} effect What playEffect
 *   just decorated.
 */
function playDataUpdates(previous, effect = null) {
  // Nothing to settle while the board is still arriving: behind the startup
  // layer, mid-swap, or opened and waiting on the season plan that finishes
  // it. In all three the search filling in is the board turning up, not the
  // board changing - and settled a second time it read as the whole page
  // playing its entrance twice, a beat after it had finished.
  if (previous.size === 0 || app.starting || app.switching || app.arriving) return;

  const skip = new Set(effect?.nodes ?? []);
  const changed = [];
  for (const node of el.shell?.querySelectorAll("[data-motion-key]") ?? []) {
    if (skip.has(node)) continue;
    const before = previous.get(node.dataset.motionKey);
    if (before !== undefined && before !== (node.dataset.motionSignature ?? "")) {
      node.classList.add("is-data-updated");
      changed.push(node);
    }
  }

  if (changed.length) {
    setTimeout(() => changed.forEach((node) => node.classList.remove("is-data-updated")), 650);
  }
}

/**
 * @param {{search?:boolean, settle?:number, board?:object}} options Pass
 *   search:false to paint without a search on this thread. Used when the board
 *   is new to this session (first load, a league switch) and after a lock or
 *   unlock, when the search would otherwise hold up the frame the user is
 *   waiting to see. Where a worker runs the search it goes out regardless -
 *   it costs this thread nothing - and lands as a repaint of its own once the
 *   board is still (repaintAfterMotion); without one, a follow-up render runs
 *   it here once `settle` milliseconds have passed and the board is still.
 *   Pass `board` to paint one that has already been built, so opening a league
 *   builds it once.
 * @returns {object|null} The board that was painted, or null on the home page.
 */
function render({ search = true, settle = RECOMMEND_DELAY_MS, board: prepared = null } = {}) {
  if (app.view !== "board") {
    // Nothing is drawn before the launch has put a page up (app.view null).
    if (app.view === "home") renderHomeView();
    return null;
  }

  const started = performance.now();
  // A full render is not a drag: the markup a half-finished turn is moving is
  // about to be replaced, so put the board flat first.
  settleTurn();
  // And it is the rebuild a bracket move was waiting for, if one was - and the
  // repaint a landed search was waiting for, since it reads the same cache.
  clearTimeout(app.previewTimer);
  app.previewTimer = null;
  app.repaintOwed = false;

  const previousMotion = captureMotionState();
  const board =
    prepared ?? buildBoard({ ...boardInputs(), allowSearch: search || Boolean(searchRunner()) });
  // The week being looked at has to be one the pool plays, and no later than
  // the week a run that is over ended on. Which weeks the pool plays is a rule
  // now (core/rules.js), so a range narrowed here or on another device can take
  // the open week out from under the drawer.
  app.viewWeek = weekOnBoard(board, app.viewWeek);

  lastBoard = board;
  // A pool that is out keeps the coach's ghost run going (keepGhost), once the
  // board this render put up has had its moment on screen.
  if (board.eliminated) setTimeout(keepGhost, RECOMMEND_DELAY_MS);
  // This pool's own standing, from the board that knows it, so the picker's
  // mark on the row showing is never a beat behind the field's own "Out".
  if (app.league) {
    standings.set(`${app.league.code}/${app.kind}`, {
      eliminated: Boolean(board.eliminated),
      eliminatedWeek: board.eliminatedWeek ?? null,
      record: board.record,
    });
  }
  renderLeagueBar(el.league, barState(app.kind), BAR_HANDLERS);
  renderSettings(el.settings, board, {
    // The rules are the league's, so changing them is a write like any other.
    // Unlike the deck, an eliminated run does not close them: the rules are
    // how a season is set up, and a review is exactly when someone fixes the
    // ones that were wrong.
    canWrite: app.store.canWrite,
    onSave: applyRules,
    league: app.league,
    kind: app.kind,
    onRename: applyRename,
    onAddPools: addCurrentPools,
    onRemovePool: removeCurrentPool,
    onDeleteLeague: deleteCurrentLeague,
  });
  renderNotices(el.notices, {
    store: app.store,
    board,
    message: app.message?.text,
    // Written rather than moved while something bigger is moving the board:
    // the startup layer over it, the fade of a switch, the board arriving.
    still: app.starting || app.faded || app.arriving,
  });
  renderReview(el.review, board);
  renderPitch(el.pitch, board, app.viewWeek, {
    onWeekChange: lookAt,
    // A lock is the one render where "if locked" has just been answered: the
    // readout hands the figure it was quoting to the flag instead of blinking
    // to a dash (ui/pitch.js). Read before playEffect below takes the effect.
    locking: app.effect?.className === EFFECT_FOR.lock,
    pool: openScope(),
  });
  renderSelection(board);
  // A run that is over empties the drawer: the lists go, the bar above them
  // goes, and how it ended is the whole of what the drawer holds (renderReview
  // above). Nothing in there could be used - the sideline is a list you cannot
  // pick from, and the bench a list of teams you will not need. The ending
  // takes the room the two of them were spending.
  //
  // The box is put away whole rather than a panel at a time, so the tab the
  // person had is left exactly as it was: it is what the next live board opens
  // on, and a pool switch out of a dead pool should not land them somewhere
  // they never chose.
  showLists(board);
  renderBench(el.bench, el.benchLegend, board);
  // The action's own feedback first, so the settle knows which slot to leave
  // to it.
  const effect = playEffect();
  playDataUpdates(previousMotion, effect);
  // This render is the plan the board opened without: the arrival is complete,
  // and everything after it is the board changing again.
  if (!board.recommendationPending) app.arriving = false;

  // A search that is already running somewhere else will say when it lands
  // (onSearchSettled in main), so there is nothing to schedule for it.
  if (board.recommendationPending && !board.recommendationRunning) scheduleRecommendation(settle);
  // Where the league's other pools stand, for the picker. Off to the side of
  // the render and quiet about everything: it answers in its own time and
  // marks the bar itself if anything changed.
  readStandings();
  measure("sudden-death:render", started);
  return board;
}

/**
 * The lists, the tabs and the grab: put away whole on a finished pool, and
 * back for as long as one of its played weeks is being corrected - the list is
 * where the team is chosen (core/amend.js).
 */
function showLists(board) {
  const review = Boolean(board.eliminated) && !app.amend;
  // The raise buys the lists height over the field. With no lists it would
  // fold the field away for nothing, so a board that dies while it is up is
  // put back down before the handle goes.
  if (review) setRaised(false, { lift: false });
  if (el.panels) el.panels.hidden = review;
  renderTabs(el.tabs, app.activeTab, selectTab, { hidden: review });
  renderGrab(el.grab, el.pitch, app.raised, toggleRaised, { hidden: review });
}

/**
 * A span on the performance timeline, so a trace taken on a phone can tell a
 * render from a search from a layout. Named `sudden-death:*`, alongside the
 * worker's own (worker-search.js) and the store's (store/supabase.js).
 */
function measure(name, started) {
  try {
    performance.measure(name, { start: started, end: performance.now() });
  } catch {
    /* an old browser without measures loses nothing but the measure */
  }
}

/**
 * The nearest week the board actually holds: the week itself where the pool
 * plays it, and otherwise the end of the run it fell off. The board's weeks
 * are the run between the pool's start and end week, so this is a clamp
 * rather than a search.
 */
function weekOnBoard(board, week) {
  const first = board.weeks[0]?.week ?? 1;
  return Math.min(Math.max(week, first), lastWeekInPlay(board));
}

/**
 * The last week the board will look at: the pool's end week, run alive or not.
 *
 * A board in review used to stop at the week the run ended on, because there
 * was nothing past it to read - an empty card with no game in it and a coach
 * that had stood down. There is now: the coach plans the rest of a finished
 * season too (memoisedRecommendation in core/plan.js), so those weeks carry
 * the teams it would have spent and what each was worth, and a review that
 * would not let you look at them would be keeping back the half of itself
 * that answers "what were we going to do". They stay greyed and nothing on
 * them can be picked - the run is over - but the board goes there.
 *
 * One function for every way a week is turned to - the field's yard lines and
 * arrow keys, a drag across the board, and a week carried over from the pool
 * that was open before.
 */
function lastWeekInPlay(board) {
  return board.weeks.at(-1)?.week ?? board.weeks[0]?.week ?? 1;
}

/**
 * The parts of the board that follow the week being looked at and the slot in
 * hand: the call under the field, the coach's case for it, and the sideline in
 * the drawer. Cheap enough to run on every step of a scrub along the field.
 */
function renderSelection(board) {
  // Once the run is over the board is a review, and a review is read-only:
  // nothing more can be picked or locked, whatever the store allows.
  const canWrite = app.store.canWrite && !board.eliminated;
  // The slot in hand is the board's, not the week's, and a week can hold fewer
  // picks than the one before it. The card is paged now, so its "1 of 2" is a
  // claim about the list and the case as well: all three are handed the same
  // settled index rather than each settling it for itself.
  app.activeSlot = slotInWeek(board, app.viewWeek, app.activeSlot);
  // Putting a played week right is not a pick, so a finished pool can still do
  // it up to the week its run ended (core/amend.js, fixableWeek).
  const canFix = Boolean(app.store.canWrite);
  renderCall(el.call, board, app.viewWeek, app.activeSlot, {
    canWrite,
    canFix,
    amend: app.amend,
    onAction: handleAction,
    onSlot: (slot) => {
      if (slot === app.activeSlot) return;
      const before = previewHolds(board, boardInputs().inHand);
      const direction = Math.sign(slot - app.activeSlot);
      const leaving = leavingSlot();
      const chain = leavingChain(el.coach);
      app.activeSlot = slot;
      if (lastBoard) renderSelection(lastBoard);
      // Every render this step asks for, before any of it moves: a rebuild
      // after the swap had started would take the leaving slot down with it.
      followTheBracket(before);
      playSlotSwap(direction, leaving);
      stepChain(el.coach, direction, chain);
    },
  });
  renderSideline(el.sideline, board, app.viewWeek, app.activeSlot, {
    canWrite,
    canFix,
    amending: app.amend === slotKey(app.viewWeek, app.activeSlot),
    onAction: handleAction,
  });
  // Read-only. It prices the team on the card, so it follows the week and the
  // slot the card has active, the same two things the card itself follows.
  // The chart's row of week numbers turns the board too, on the same handler
  // the field's yard lines use (ui/coach.js): one week, tapped wherever it is
  // written.
  renderCoach(el.coach, board, app.viewWeek, app.activeSlot, { onWeekChange: lookAt });
}

/** The slot in hand, held inside what the week being looked at actually has. */
function slotInWeek(board, viewWeek, slot) {
  const week = board.weeks.find((entry) => entry.week === viewWeek) ?? board.weeks[0];
  return Math.min(Math.max(slot, 0), (week?.picks.length ?? 1) - 1);
}

/**
 * The slot on the card before a step of the pager, read while the page is
 * still the one that was tapped.
 *
 * One that was itself still arriving - a second step taken inside the first -
 * leaves from wherever it had got to rather than from fully in place, so it is
 * read here, before the render dirties the layout and makes the read cost a
 * reflow.
 */
function leavingSlot() {
  const node = el.call?.querySelector(".call__slot:not(.is-slot-leaving)");
  if (!node || prefersReducedMotion()) return null;
  const caught = node.classList.contains("is-slot-arriving") ? getComputedStyle(node) : null;
  return {
    node,
    opacity: caught?.opacity ?? null,
    transform: caught && caught.transform !== "none" ? caught.transform : null,
  };
}

/**
 * Handing the card and the list to the other pick, as one movement.
 *
 * The card hands over from one pick to the other: the slot that was showing
 * stays on the card just long enough to slide out the way the step went and
 * fade, and the new one follows it in from the other side. The slot used to be
 * replaced in a single frame and only the new one moved - from a quarter
 * opacity, ten pixels over, most of the way home in the first eighty
 * milliseconds - so what a person saw was the card blink rather than turn.
 *
 * The list under it - which is every row replaced, because it is the other
 * slot's list - comes in from the same side. It is a hundred rows, so it has
 * no copy to leave with; it arrives on the slot's own curve instead.
 *
 * Nothing here reads the layout. The render has just rewritten the card, the
 * list and the chart, and every read in this task was another pass over the
 * whole board before the first frame could go out: that pause, then the jump,
 * was the other half of the step not feeling smooth.
 *
 * @param {number} direction -1 for the pick before, +1 for the next.
 * @param {{node:HTMLElement, opacity:string|null, transform:string|null}|null} leaving
 *   What leavingSlot() read before the render.
 */
function playSlotSwap(direction, leaving) {
  if (prefersReducedMotion()) return;
  const slots = el.call?.querySelector(".call__slots");
  const arriving = slots?.querySelector(":scope > .call__slot:not(.is-slot-leaving)");

  // The pick that was showing, put back over the one replacing it to leave
  // from. Not if the render kept it - a week of one pick has nowhere to page.
  const ghost = leaving?.node;
  if (slots && arriving && ghost && ghost !== arriving && !ghost.isConnected) {
    // Whatever it was still playing was about the pick, and the pick is going.
    ghost.classList.remove("is-slot-arriving", "is-data-updated", ...Object.values(EFFECT_FOR));
    ghost.removeAttribute("data-key");
    ghost.removeAttribute("data-motion-key");
    ghost.setAttribute("aria-hidden", "true");
    ghost.inert = true;
    if (leaving.opacity !== null) ghost.style.setProperty("--slot-from-opacity", leaving.opacity);
    if (leaving.transform) ghost.style.setProperty("--slot-from-transform", leaving.transform);
    slots.append(ghost);
    swapOnce(ghost, "is-slot-leaving", direction).then(() => ghost.remove());
  }

  if (arriving) swapOnce(arriving, "is-slot-arriving", direction);
  const list = el.sideline?.querySelector(".sideline");
  if (list) swapOnce(list, "is-slot-swap", direction);
}

/**
 * One play of a swap class, without a reflow to start it.
 *
 * playOnce reads the layout to restart a class that is already on, and waits
 * by asking for the node's animations at once, which is another full style and
 * layout pass. Neither is needed for a node that is new to the page or between
 * plays, and both landed in the same task as the render. So the reflow is only
 * taken for a list caught mid-swap by a second step, and the wait starts on
 * the next frame, when the browser has the layout for its own paint anyway.
 */
function swapOnce(node, className, direction) {
  const play = {};
  swaps.set(node, play);
  if (node.classList.contains(className)) {
    node.classList.remove(className);
    void node.offsetWidth;
  }
  node.style.setProperty("--slide", String(direction));
  node.classList.add(className);
  return new Promise((resolve) => requestAnimationFrame(resolve))
    .then(() => afterMotion(node, { subtree: false }))
    .then(() => {
      // A later step has started this node's next play, and it is that
      // play's to clear.
      if (swaps.get(node) !== play) return;
      node.classList.remove(className);
      node.style.removeProperty("--slide");
    });
}

/** The latest play on each node swapOnce has moved. */
const swaps = new WeakMap();

/**
 * The week a turn in this direction would land on, or null at the ends of the
 * run. They hold rather than wrap: week 18 is the end of the season, and a
 * drag that landed back on week 1 would read as the board having lost its
 * place. Which is also what the field does when the arrow keys run out of yard
 * lines.
 */
function weekAlong(direction) {
  if (!lastBoard) return null;
  const at = lastBoard.weeks.findIndex((week) => week.week === app.viewWeek);
  if (at === -1) return null;
  const next = lastBoard.weeks[at + direction] ?? null;
  // Past the week the run ended on there is nothing to turn to, so the drag
  // pulls against the edge exactly as it does at the end of the season
  // (lastWeekInPlay).
  if (next && next.week > lastWeekInPlay(lastBoard)) return null;
  return next;
}

/** Whether there is a week that way, for the drag to pull against if not. */
function canTurn(direction) {
  return weekAlong(direction) !== null;
}

/**
 * Turn the board a week, once a drag has carried the week on screen off its
 * own edge (ui/swipe.js).
 *
 * Normally the adjacent week has travelled in alongside the outgoing one. It
 * covers the frame while `lookAt` adopts the same week in the real interactive
 * nodes, so even the route graph is continuously present. `alreadyVisible` is
 * false only as a fallback when staging was unavailable or interrupted; that
 * path keeps the old entrance keyframe.
 *
 * Looked up again after the render, because the call's card is a new element by
 * then, where the drawer's panels are the ones the markup ships and stay put.
 * The clip goes off after the arrival, so nothing that overflows its box on
 * purpose - a focus ring, a shadow - is clipped for the rest of the time.
 */
function turnWeek(direction, { alreadyVisible = false } = {}) {
  const next = weekAlong(direction);
  if (!next) {
    settleTurn();
    return;
  }

  adoptTrackedWeek(next.week);
  if (alreadyVisible) return;
  for (const { clip, moves } of slidingParts()) {
    const gap = Number.parseFloat(getComputedStyle(moves).getPropertyValue("--week-swipe-gap"));
    moves.style.setProperty("--slide", String(direction));
    moves.style.setProperty("--slide-gap", `${direction * (gap || 0)}px`);
    moves.classList.add("is-slide-in");
    afterMotion(moves, { subtree: false }).then(() => {
      clip.classList.remove("is-dragging");
      moves.classList.remove("is-slide-in");
      moves.style.removeProperty("--slide");
      moves.style.removeProperty("--slide-gap");
    });
  }
}

/**
 * Exchange a swipe mark's temporary one-week offset for the new week's real
 * position without exposing the intermediate styles.
 *
 * At the end of a committed swipe the pitch bracket and route band already sit
 * on the incoming week through `--week-turn`. A normal render would first move
 * their base to that week and only later clear the temporary offset, briefly
 * placing each mark one week too far along. Keep transitions off, clear the
 * offset, adopt the week, and restore motion in one task so the browser only
 * ever paints the shared endpoint.
 */
function adoptTrackedWeek(week) {
  const before = weekTrackingMarks();
  for (const mark of before) {
    mark.classList.add("is-week-tracking");
    mark.classList.remove("is-week-settling");
    mark.style.removeProperty("--week-turn");
  }

  try {
    lookAt(week);
  } finally {
    const marks = new Set([...before, ...weekTrackingMarks()]);
    for (const mark of marks) {
      mark.classList.remove("is-week-tracking", "is-week-settling");
      mark.style.removeProperty("--week-turn");
    }
  }
}

/** The two one-week-wide marks that follow a horizontal turn. */
function weekTrackingMarks() {
  return [
    el.pitch?.querySelector(".pitch__bracket"),
    el.coach?.querySelector(".route__band"),
  ].filter(Boolean);
}

/**
 * Carry the field's selected-week bracket through the same turn as the pages.
 *
 * The pitch is a navigator, not a week page, so it stays still. Its bracket is
 * exactly one yard wide, though, which makes a normalized page turn an exact
 * fraction of the trip to the adjacent yard. While the finger is down the
 * transition is off; the release gives it the same settle as the pages. Once
 * lookAt has adopted the week, `--yard` owns the endpoint and this temporary
 * fraction can be removed without moving anything.
 *
 * @param {number} progress -1 for the previous week, +1 for the next.
 * @param {"drag"|"settle"|"done"} phase
 */
function trackFieldTurn(progress, phase) {
  // The chart's band is the same mark on the same row of weeks (ui/coach.js),
  // and it is exactly one week wide too, so it takes the same fraction. The
  // chart does not travel with the card - it is the season, not the week - so
  // without this the band would be the one thing on the board that jumped to
  // the new week instead of arriving at it.
  const marks = weekTrackingMarks();

  for (const mark of marks) {
    if (phase === "done") {
      mark.classList.remove("is-week-tracking", "is-week-settling");
      mark.style.removeProperty("--week-turn");
      continue;
    }

    mark.classList.toggle("is-week-tracking", phase === "drag");
    mark.classList.toggle("is-week-settling", phase === "settle");
    mark.style.setProperty("--week-turn", String(progress));
  }
}

/** The regions to turn, as element pairs, skipping any that is not on screen. */
function slidingParts() {
  const parts = [];
  for (const { key, clip, moves } of SLIDING) {
    const box = document.querySelector(clip);
    const inner = box?.querySelector(moves);
    // A panel behind another tab has nothing to show for a turn.
    if (inner && box.offsetParent !== null) parts.push({ key, clip: box, moves: inner });
  }
  return parts;
}

/**
 * Render the week beside the one under the finger.
 *
 * These roots are deliberately detached: the renderers can build the exact
 * card, graph or list without disturbing the live nodes. Swipe makes the
 * result inert and positions it over the approached edge; `turnWeek` still
 * performs the real render at the end, which keeps the app state, delegated
 * handlers and patch caches on their usual long-lived roots.
 */
function stageWeek(direction, parts) {
  const next = weekAlong(direction);
  if (!next || !lastBoard) return [];

  const canWrite = app.store.canWrite && !lastBoard.eliminated;
  return parts.map(({ key, moves }) => {
    const root = document.createElement("div");
    switch (key) {
      case "call":
        renderCall(root, lastBoard, next.week, 0, {
          canWrite,
          canFix: Boolean(app.store.canWrite),
          onAction: () => {},
          onSlot: () => {},
        });
        return root.firstElementChild;
      case "coach":
        renderCoach(root, lastBoard, next.week, 0);
        return root.querySelector(".coach__page");
      case "week":
        renderSideline(root, lastBoard, next.week, 0, {
          canWrite,
          canFix: Boolean(app.store.canWrite),
          onAction: () => {},
        });
        return stagedRoot(moves, root);
      default:
        return null;
    }
  });
}

/** Keep a stable panel root's box while filling it with detached rendered content. */
function stagedRoot(current, rendered) {
  const root = current.cloneNode(false);
  root.removeAttribute("id");
  root.removeAttribute("style");
  root.classList.remove("is-swipe-current", "is-drag-settling", "is-slide-in");
  root.append(...rendered.childNodes);
  return root;
}

/**
 * Put the board flat again: no clip, no transform, nothing half way across.
 *
 * Called at the top of every full render, which replaces the very markup a
 * drag or an arriving week is moving. Without it a card could be left sitting
 * off its own edge at opacity nothing, or a clip could stay on for good.
 */
function settleTurn() {
  trackFieldTurn(0, "done");
  for (const { clip, moves } of SLIDING) {
    const box = document.querySelector(clip);
    box?.classList.remove("is-dragging");
    box?.querySelectorAll(".is-swipe-preview").forEach((node) => node.remove());
    const inner = box?.querySelector(moves);
    inner?.classList.remove("is-slide-in", "is-drag-settling", "is-swipe-current");
    inner?.style.removeProperty("--slide");
    inner?.style.removeProperty("--slide-gap");
    inner?.style.removeProperty("transform");
    inner?.style.removeProperty("opacity");
  }
}

/**
 * Look at a week, from a tap on the field or a drag across the board.
 *
 * Only the parts that follow the week are touched: the field slides its own
 * bracket (pitch.js) rather than being rebuilt under a finger that is still on
 * it, the case slides its own band with it, and the board itself is not
 * rebuilt - so a scrub costs a millisecond or two a step and never asks for a
 * new plan.
 *
 * This is the one place the bracket moves from, whichever layer the week came
 * from. The field used to move it as well, on its own taps, which meant one tap
 * started the same smooth scroll twice and read the layout twice for it.
 */
function lookAt(week) {
  if (week === app.viewWeek) return;
  const before = lastBoard ? previewHolds(lastBoard, boardInputs().inHand) : "";
  app.viewWeek = week;
  app.activeSlot = 0;
  // A correction is of the week it was opened on; turning away puts it down.
  if (app.amend) {
    app.amend = null;
    if (lastBoard) showLists(lastBoard);
  }
  // The field first: it is the thing under the thumb that just asked.
  markViewing(el.pitch, week);
  if (lastBoard) renderSelection(lastBoard);
  // "If locked" prices the lock the slot in hand would make, and the week just
  // turned to may hold one of the picks pending. Rebuilt for that once the
  // bracket has finished sliding, and only when the move changes what is held.
  followTheBracket(before, { settle: true });
}

/**
 * The home page, and the two screens' visibility with it.
 *
 * The board keeps its markup while the home page is up - a league that was
 * open is the one a Back lands on, and rebuilding its deck would throw away
 * the week it was scrolled to.
 */
function renderHomeView() {
  el.board.hidden = true;
  el.home.hidden = false;
  // Whatever a page change left on either of them, off. This is the one place
  // that puts the home page up and the board away, so a fade that was
  // interrupted - or one that has just finished - cannot leave the board
  // flagged as leaving and invisible the next time it is opened.
  settlePages();
  // The league bar is a board's: on the home page there is no league for it to
  // name, so it is hidden whole - the way back, the picker and the gear.
  if (el.leagueBar) el.leagueBar.hidden = true;
  document.title = APP_NAME;

  renderSettings(el.settings, null, { canWrite: false, onSave: () => {} });
  // The message only. A board left open behind this page still has its store,
  // and its banners used to come home with it: "Shared saving is off" under the
  // home page's own line saying the same, and only after a board had been
  // opened.
  renderNotices(el.notices, {
    message: app.message?.text,
    still: app.starting || app.switching,
  });
  // The drawer is the board's, and hidden with it - but a dead league left in
  // it would be the line the next one opens over.
  renderReview(el.review, null);
  paintHome();
  ensureSeasons();
}

/**
 * The home page's own content - the list, the menu, the sheets - and nothing
 * else: renderHomeView is the page coming up, and this is the page changing
 * where it stands, as it does on the tap that opens a league.
 */
function paintHome() {
  renderHome(
    el.home,
    {
      name: app.name,
      // Which row of a league's roster is this device (ui/roster.js), and
      // the id itself, for the Who's picking? sheet to show.
      me: ME,
      id: ME,
      leagues: app.leagues,
      shared: sharingAvailable(),
      loading: app.leaguesLoading,
      message: app.homeMessage ?? "",
      opening: app.opening,
      // Each season's calendar, for the new-league sheet's rules; null until
      // read (ensureSeasons).
      seasons: app.seasons ?? null,
    },
    {
      onOpen: (code, kind) => {
        app.homeMessage = "";
        // The row that was tapped is a league this list has just refreshed.
        openBoard(code, kind, {
          league: app.leagues.find((league) => league.code === code) ?? null,
        });
      },
      // Neither of these catches: a failure throws back to the form, which
      // shows the reason under its own field. The message at the top of the
      // page is for what goes wrong away from the forms - an invite link that
      // did not open, a board that would not load.
      // The rules each pool was given in the sheet, where it could give them;
      // a pool it could not (its season's files would not load) starts on the
      // week its season is in now, on its defaults otherwise.
      onCreate: async ({ name, kinds, rules = {} }) => {
        app.homeMessage = "";
        const league = await createLeague({
          name,
          kinds,
          rules: { ...(await startingNow(kinds)), ...rules },
        });
        await reloadLeagues();
        openBoard(league.code, null, { league });
      },
      // A card carried to a new place: this device's order, saved at once and
      // shown as it now stands. The cards are already there - the drag put
      // them there - so the render that follows moves nothing.
      onReorder: (codes) => {
        reorderMyLeagues(codes);
        app.leagues = inMyOrder(app.leagues);
        paintHome();
      },
      onJoin: async (code) => {
        app.homeMessage = "";
        const league = await joinLeague(code);
        await reloadLeagues();
        openBoard(league.code, null, { league });
      },
      onLeave: async (code) => {
        const name = app.leagues.find((league) => league.code === code)?.name ?? "That league";
        // The card starts going on the answer, not on the network, and the
        // list closes up behind it the moment it has gone: the cards under it
        // move up into the space (settleInto in ui/motion.js) rather than
        // waiting out the leave and the refresh after it. Nothing the round
        // trip says can bring the card back - leaveLeague takes the league off
        // this device's list whatever the table answered.
        const leaving = leaveLeague(code);
        await playLeagueExit(el.home, code);
        app.leagues = app.leagues.filter((league) => league.code !== code);
        paintHome();
        const { deleted, problem } = await leaving;
        if (app.league?.code === code) closeBoard();
        // Leaving says nothing - the card goes - except for the last one out,
        // whose league went with them, or should have and could not.
        if (deleted) app.homeMessage = `Nobody was left in ${name}, so it has been deleted.`;
        else if (problem)
          app.homeMessage = `You have left ${name}. Nobody else was in it, but it could not be deleted: ${problem}`;
        else app.homeMessage = "";
        await reloadLeagues();
        renderHomeView();
      },
      onRenameMe: (name) => {
        // The device's own copies are written before this returns and the
        // shared rows follow behind it (renameMe in store/directory.js), so
        // everything repainted below is already the new name.
        renameMe(name);
        app.name = myName();
        // The list and the open board hold their own copies of who is in a
        // league, and both of them name this person. Rewritten in place rather
        // than read back from the directory: the list carries a head count and
        // a missing flag the cache does not, and losing those to a rename
        // would take the roster button off every card until the next refresh.
        app.leagues = app.leagues.map((league) => ({
          ...league,
          people: renamedMe(league.people, app.name),
        }));
        if (app.league) {
          app.league = { ...app.league, people: renamedMe(app.league.people, app.name) };
        }
        renderHomeView();
      },
    },
    el.homeSheets,
  );
}

/**
 * The home page's list, from this device first and the shared rows after.
 *
 * The season files go out on the device's own list, before the directory has
 * answered: which seasons the boards are on is known already, and the warm
 * used to wait on the refresh - the one round trip on a launch that has to go
 * to the database - before the files a board would want were asked for.
 */
async function reloadLeagues() {
  app.leagues = myLeagues();
  warmBoardData();
  app.leaguesLoading = true;
  try {
    // In the order kept now, not the order the refresh set out with: a card
    // carried to a new place while it was on the network stays there.
    app.leagues = inMyOrder(await refreshMyLeagues());
  } catch {
    /* the cached list is still worth showing */
  } finally {
    app.leaguesLoading = false;
  }
  // And again for what the refresh brought. The warm above went out on this
  // device's own list, which is empty on a phone that has just joined a league
  // from a link and can be a pool behind on any of them - so the leagues that
  // most need the head start were the ones not getting it.
  warmBoardData();
  warmPools();
  return app.leagues;
}

/**
 * Show the home page. The hash goes with it, so Back and a reload both land
 * where the person is rather than back inside a league.
 *
 * The board stays open behind it - its league, its store, its subscription -
 * so coming back is a page change rather than a load. `close` puts it down
 * instead (closeBoard), on the beat the page stops being the board, for a
 * league that is not there to come back to.
 *
 * @param {{close?:boolean}} [options]
 */
async function goHome({ close = false } = {}) {
  if (app.switching) return;
  // The address bar answers at once, whatever the board is still doing on
  // screen: the tap has been taken, and a URL that lags looks like it has not.
  if (window.location.hash)
    window.history.pushState(null, "", window.location.pathname + window.location.search);

  // Held for the length of the fade, so a second tap cannot start a board
  // opening behind a board that is still leaving.
  app.switching = true;
  try {
    await leavePage(el.board, "out");
    app.view = "home";
    if (close) closeBoard();
    releaseBack();
    // Back from a board, the page starts folded: a form left open on the way
    // out is not what anyone came back for.
    closeHomePanels();
    renderHomeView();
    enterPage(el.home, "out");
  } finally {
    app.switching = false;
  }
}

/**
 * Open a league's board by code - and, for a league of several pools, which
 * one - from the home page, the switch or a link.
 *
 * Failures put the person back on the home page with the reason, because a
 * half-open board - a code that no longer exists, a season whose data will not
 * load - is not a place anyone can do anything from.
 *
 * @param {string} code
 * @param {string|null} [kind] Which of the league's pools.
 * @param {{league?:object|null}} [have] The league as the caller already holds
 *   it - a row of the home page's list, or what the create or join it just did
 *   returned. Passing it saves a directory round trip in front of the board;
 *   the copy is checked behind it instead (revalidateLeague). Only a code from
 *   a link with nothing behind it has to be looked up first.
 */
async function openBoard(code, kind = null, { league: have = null } = {}) {
  const clean = normaliseCode(code);
  if (app.switching) return;
  app.switching = true;
  // From the list, the card that was tapped says it is opening and the page
  // stays where it is while the league loads. It used to leave at once, so the
  // two could overlap - but its fade is seventy milliseconds and the load is
  // not always, and every millisecond the load ran past it was spent looking
  // at nothing. The fade comes once there is a board to put up behind it.
  const fromHome = app.view === "home";
  // A link followed while a board is already open: that board is what we are
  // leaving, and it fades. From the home page there is nothing to fade, and
  // adding it there showed the topline of the new board for a frame over a
  // readout still held at nothing. Nor from a launch (app.view null), where the
  // board element is unhidden but empty behind the startup layer: asking the
  // DOM which page was up took that for a board and faded nothing out.
  const fromBoard = app.view === "board";
  if (fromHome) {
    app.opening = clean;
    paintHome();
  }
  if (fromBoard) markPoolLoading(el.league, true);
  let left = false;

  try {
    const known = have?.code === clean ? have : null;
    const league = known ?? (await leagueByCode(clean));
    if (!league) throw new Error("That league could not be found.");
    // The season files and the pool's row - from a list that has been up for
    // a moment, both already in hand (warmBoardData, store/rows.js) - and then
    // the board itself, built and planned. Nothing is painted yet and nothing
    // has moved: the card still says it is opening, or the board being left is
    // still solid, which is where a wait belongs.
    //
    // The screens used to change over here, before any of it: the board was
    // unhidden empty in the new league's colours and filled in whenever the
    // data arrived, which is the whole of why the step read as slow.
    const ready = await prepareLeague(league, kind);
    const board = await readyBoard(ready);
    // Then the step, as one movement: what is on screen goes, and the board is
    // up the moment it has gone.
    if (fromBoard) {
      markPoolLoading(el.league, false);
      await fadeBoardOut();
    }
    const leaving = leavePage(el.home, "in");
    adoptLeague(ready);
    await leaving;
    left = true;
    // Before paintLeague, because a render reads this to decide which screen
    // it is painting.
    app.view = "board";
    // From here a swipe in from the edge of the screen is the board's own
    // gesture rather than the platform's (ui/back.js).
    holdBack();
    // A home sheet left up - a link followed, or Back, with one open - would
    // sit over the board and act on the home page from there.
    closeHomePanels();
    el.home.hidden = true;
    el.board.hidden = false;
    el.board.classList.remove("is-page-leaving");
    if (el.leagueBar) el.leagueBar.hidden = false;
    // The swap and the paint in one task, so the board is never on screen
    // without a board on it. The field measures itself to scroll the open week
    // into the middle (ui/pitch.js), which is why this follows the unhide
    // rather than coming before it.
    paintLeague(board);
    window.history.replaceState(null, "", leagueHash(league.code, app.kind));
    // The whole board arrives, topline and all: coming from the home page this
    // is a page change, so the thing that rises is the page. playSwitch is for
    // the other kind of arrival - a switch between one league's pools, where
    // the topline is deliberately left solid because the picker that was just
    // tapped is in it.
    enterPage(el.board, "in");
    // The list this came from could be a rename or a pool behind. Checked now
    // the board is up, rather than being waited for before it.
    if (known) revalidateLeague(clean);
    // And the league's other pools, planned behind this one, so the picker is
    // as quick the first time as it is the second.
    warmPools();
  } catch (error) {
    app.view = "home";
    releaseBack();
    closeBoard();
    app.opening = null;
    app.homeMessage = `Could not open that league: ${error.message}`;
    // Drawn again with the reason, which also takes the opening mark off the
    // card. It arrives only if it had left - or was never up, a link followed
    // from a board; a page that stayed put has nowhere to arrive from.
    renderHomeView();
    if (left || !fromHome) enterPage(el.home, "out");
  } finally {
    app.opening = null;
    markPoolLoading(el.league, false);
    unfadeBoard();
    // Whichever way it went, neither page is still leaving: the board is up, or
    // the home page is back with the reason it did not open. The direction goes
    // with it, since a page left holding the scale it was travelling at would
    // sit there wrong. Only the leaving half - the page that has just arrived
    // is still arriving, and enterPage clears up after itself.
    el.home?.classList.remove(...PAGE_LEAVE_CLASSES);
    el.board?.classList.remove(...PAGE_LEAVE_CLASSES);
    app.switching = false;
  }
}

/**
 * How long to leave the main thread alone before asking for a plan.
 *
 * Long enough for the board's entrance to be over. Where the search runs on a
 * worker this is only when the request goes out, and it could be sooner; where
 * it falls back to running here it is the whole of what keeps a few hundred
 * milliseconds of frozen main thread away from an animation that is part way
 * through - one caught by that does not quietly continue, it stalls and jumps.
 *
 * A quarter of a second, which is the length of a page arriving. Not read from
 * that, though: this is a decision about when to start work, not a duration
 * that has to match a keyframe, and the two are free to drift.
 */
const RECOMMEND_DELAY_MS = 260;

/**
 * A lock or an unlock changes what the coach has to plan around, so the search
 * runs again. Where it runs on this thread, this is how long to leave the
 * board alone first: long enough for the card to be seen taking the lock -
 * every dashed line on it closing up to a solid one, with the strike that
 * draws the eye to them (field.css, ink-strike in motion.css) - before a few
 * hundred milliseconds of blocked thread land on top of it.
 *
 * It is a floor, not the rule: the search then waits on the motion itself
 * (stillness), so a keyframe still running when the timer fires is finished,
 * not cut. Where a worker runs the search this is not used at all.
 */
const REPLAN_DELAY_MS = 1000;

/**
 * Run the optimiser once the board the user asked for is on screen and
 * settled. Only reached where there is no worker to hand the search to: with
 * one, the search has already gone out with the render that painted the
 * stand-in, and lands as its own repaint.
 */
function scheduleRecommendation(delay = RECOMMEND_DELAY_MS) {
  if (app.recommendTimer) return;
  app.recommendTimer = setTimeout(async () => {
    app.recommendTimer = null;
    // Never under a keyframe: the search runs on this thread and stalls it
    // (stillness). The delay is when to start looking; the motion is what
    // says when it is safe to.
    await stillness();
    if (app.view !== "board" || app.recommendTimer) return;
    // The result is memoised, so this render is the only one that pays.
    render();
  }, delay);
}

/**
 * One second heartbeat for the next-pull countdown in the strip.
 *
 * It writes textContent on one node rather than re-rendering, so a focused
 * button is never torn out from under the user and the board is not rebuilt
 * sixty times a minute.
 */
function startClock() {
  clearInterval(app.tickTimer);
  app.tickTimer = setInterval(() => {
    // Only while a board is the screen. The countdown's node outlives the
    // board being put away - the home page hides the markup rather than
    // clearing it - so without this the tick went on reading a board nobody
    // was looking at, and once its refresh slot had passed it asked for a
    // render a second, on the home page, in the middle of an open.
    if (app.view !== "board" || app.switching) return;
    const countdown = document.getElementById("countdown");
    if (!countdown || !lastBoard) return;

    const remaining = lastBoard.nextRefreshAt - Date.now();
    // The scheduled run has come and gone; recompute against the new slot.
    if (remaining <= 0) {
      render();
      return;
    }
    countdown.textContent = formatDuration(remaining);
  }, 1000);
}

/**
 * Open one of the drawer's panels.
 *
 * The bar and the panels, and nothing else. All three panels are kept current
 * by every board render, so which one is showing is not a reason to rebuild the
 * board - and a full render here would ask for a plan on the tap that opened a
 * tab, which on a cold board meant the whole season search on it.
 *
 * And it opens the drawer, on a screen where the drawer shuts to its bar: a
 * tab is a label on a list, and naming a list is asking for it. The tab that
 * was already open asks for it too, which is the whole of what a tap on it can
 * mean once there is nothing under the bar to be looking at. Not the other way
 * round, though: the way back down is the grab and the drag, so the bar cannot
 * be tapped shut by somebody reaching for the list they already have.
 */
function selectTab(id) {
  // Whether this tap is also the open. Both at once is the common one - the
  // bar IS the shut drawer - and the two have to be ordered rather than just
  // both done, because the drawer's rise is 280ms of the browser laying the
  // board out again on every frame, and a panel swapped in the middle of that
  // is the one thing on the screen that stutters: on a college board at a
  // quarter speed, a frame of a tenth of a second, against a rise that is
  // otherwise every frame on time.
  //
  // So the panels are put right FIRST and without a motion of their own
  // (quiet), and the class that starts the rise goes on after them: the list
  // is the one it will be before anything begins to move, and the rise is the
  // entrance - the list comes up out of the bottom edge - so nothing is lost
  // by the panel not playing one of its own. Both in the one task, because a
  // frame spent waiting before the drawer moves is a tap that did nothing.
  const opening = canRaise() && !app.raised;
  const changed = id !== app.activeTab;
  if (changed) {
    app.activeTab = id;
    renderTabs(el.tabs, app.activeTab, selectTab, { quiet: opening });
  }
  if (opening) setRaised(true);
}

/**
 * Open the drawer over the field, or shut it back to its bar.
 *
 * The handle and the class, and nothing else. What the open does is the
 * stylesheet's - the field folds, the call's slots go to a line each, the
 * panels come up out of the bottom edge - and none of it is a reason to
 * rebuild the board.
 */
function toggleRaised() {
  setRaised(!app.raised);
}

/**
 * Put the drawer at a given height, rather than at the other one.
 *
 * The render asks for this, not just the handle: a board that is open when the
 * run ends has folded the field away to make room for lists that are about to
 * go (see render), and the way back down goes with them.
 */
function setRaised(raised, { lift = true } = {}) {
  if (app.raised === raised) return;
  app.raised = raised;
  // Slid rather than laid out, where the screen has a drawer to shut: the
  // call and the drawer come up over the field as a sheet (ui/drawer.js).
  const apply = () => {
    el.board?.classList.toggle("is-raised", app.raised);
    renderGrab(el.grab, el.pitch, app.raised, toggleRaised);
  };
  if (lift && canRaise()) liftDrawer(el.board, raised, apply);
  else apply();
}

/**
 * Whether this screen shuts its drawer at all.
 *
 * Asked of the grab rather than of the viewport: where the handle shows is a
 * question about the shape of the screen and the stylesheet already answers it
 * in two places - not below 900px wide, and not on a phone held sideways,
 * where the drawer already has a column of its own. A media query here would
 * be a third copy of that, and the first one to drift would leave a tab tap
 * opening a drawer that was never shut.
 */
function canRaise() {
  return Boolean(el.grab) && getComputedStyle(el.grab).display !== "none";
}

function handleAction({ action, week, slot, team }) {
  if (!app.store.canWrite) return;
  // Corrections have their own path, and their own rule about review.
  if (action === "correct" || action === "amend") {
    handleCorrection({ action, week, slot, team });
    return;
  }
  // The controls are disabled in review; this is the same rule, held here too.
  if (lastBoard?.eliminated) return;

  const key = slotKey(week, slot);
  const current = app.entry.picks[key] ?? {};
  // What the slot holds on the board that was tapped, and the week it is in.
  const heldWeek = lastBoard?.weeks.find((entry) => entry.week === week) ?? null;
  const held = heldWeek?.picks[slot] ?? null;

  switch (action) {
    case "pick":
      // The team in a slot is always the users' choice, and a locked slot keeps
      // its team until it is unlocked. Picking never commits: the coach plans
      // as if the slot were still open until it is locked.
      if (!team || held?.status.locked) return;
      if (held?.team === team) {
        // The selected row is the clear control too: tapping it again returns
        // the slot to the coach without needing a separate action button.
        delete app.entry.picks[key];
        delete app.entry.swaps[key];
      } else {
        app.entry.swaps[key] = team;
      }
      break;
    case "lock":
      if (current.locked) {
        // Unlocking keeps the team as an unlocked pick. Entries saved before
        // slots were user-picked could lock a team without storing it, so it
        // is stored now, before the lock that implied it goes.
        if (held?.team && !app.entry.swaps[key]) app.entry.swaps[key] = held.team;
        delete app.entry.picks[key];
      } else {
        if (!held?.team) return;
        app.entry.picks[key] = {
          ...current,
          locked: true,
          coachTeam: held.isRecommended ? held.team : (held.coachCall?.team ?? null),
          // And the coach's board for the week as it stood, so the team list
          // keeps its ranks once the decision is taken (plan.js, rankTeams).
          coachRanked: heldWeek?.coachRanked.map((option) => option.team) ?? null,
          // The line as it stood, so the board can say which way it has moved
          // since (plan.js sinceLock).
          spread: Number.isFinite(held.spread) ? held.spread : null,
          by: ME,
          at: Date.now(),
        };
      }
      break;
    default:
      return;
  }

  // A lock that fills a slot a correction emptied takes it off the list, and
  // the list comes back with whatever is left.
  const repairNext =
    action === "lock" &&
    Boolean(app.entry.picks[key]?.locked) &&
    app.repair.some((gone) => slotKey(gone.week, gone.slot) === key);
  if (repairNext) app.repair = app.repair.filter((gone) => slotKey(gone.week, gone.slot) !== key);

  app.effect = { week, slot, className: EFFECT_FOR[action] };
  replan();
  if (repairNext && app.repair.length) setTimeout(promptRepair, REPLAN_DELAY_MS);
}

/**
 * The card's pencil and the list's rows of played games: putting a played
 * week right (core/amend.js). Nothing is written until the sheet says yes.
 */
async function handleCorrection({ action, week, slot, team }) {
  const board = lastBoard;
  if (!board || !fixableWeek(board, week)) return;
  const key = slotKey(week, slot);

  if (action === "correct") {
    app.amend = app.amend === key ? null : key;
    if (app.amend && app.activeSlot !== slot) app.activeSlot = slot;
    renderSelection(board);
    showLists(board);
    // The list is where the team is chosen, and on a phone it is in the drawer.
    if (app.amend) selectTab("week");
    return;
  }

  const here = board.weeks.find((entry) => entry.week === week);
  const pick = here?.picks[slot];
  const option = pick?.options.find((candidate) => candidate.team === team);
  if (!option || !amendable(pick, option)) return;

  const { replacing, displaced } = amendImpact(board, { week, slot, team });
  const yes = await confirmAmend({
    week,
    team,
    result: option.result ?? null,
    replacing,
    displaced,
  });
  // The board may have moved on under the sheet - another device's lock, a
  // refresh. The correction is asked of the board as it is now.
  if (!yes || !lastBoard || !fixableWeek(lastBoard, week)) return;

  const done = amendEntry(app.entry, lastBoard, {
    week,
    slot,
    team,
    spread: Number.isFinite(option.spread) ? option.spread : null,
    by: ME,
  });
  app.entry = done.entry;
  app.amend = null;
  const owed = new Map(
    app.repair
      .filter((gone) => slotKey(gone.week, gone.slot) !== key)
      .map((gone) => [slotKey(gone.week, gone.slot), gone]),
  );
  for (const gone of done.displaced) owed.set(slotKey(gone.week, gone.slot), gone);
  app.repair = [...owed.values()].sort((a, b) => a.week - b.week || a.slot - b.slot);

  app.effect = { week, slot, className: EFFECT_FOR.lock };
  replan();
  if (app.repair.length) setTimeout(promptRepair, REPLAN_DELAY_MS);
}

/**
 * The weeks a correction emptied, as a sheet, and the board taken to the one
 * chosen with its list open. A slot locked since by any route is not owed.
 */
async function promptRepair() {
  if (!lastBoard) return;
  app.repair = app.repair.filter((gone) => {
    const week = lastBoard.weeks.find((entry) => entry.week === gone.week);
    return week && !week.picks[gone.slot]?.status.locked;
  });
  if (!app.repair.length) return;
  const slots = Math.max(...lastBoard.weeks.map((week) => week.picks.length));
  const chosen = await chooseRepair(app.repair, slots);
  if (!chosen || !lastBoard) return;
  lookAt(chosen.week);
  if (app.activeSlot !== chosen.slot) {
    app.activeSlot = chosen.slot;
    renderSelection(lastBoard);
  }
  selectTab("week");
}

/**
 * Paint an action that moved the picks, then let the coach plan around it.
 */
function replan() {
  // A lock or an unlock changes what the coach has to plan around, and the
  // search that answers it blocks the main thread. Paint the change
  // first and let the timer run the search once the feedback has played. An
  // action that did not move the plan comes straight out of the memo.
  // Restart rather than inherit an earlier recommendation timer. Otherwise a
  // timer created just before the tap can still run during the feedback motion.
  clearTimeout(app.recommendTimer);
  app.recommendTimer = null;
  render({ search: false, settle: REPLAN_DELAY_MS });
  scheduleSave();
}

/**
 * New rules for the pool, from the settings sheet.
 *
 * They live in the shared entry beside the picks (see core/rules.js), so this
 * is the same write a lock is and lands on the other device the same way.
 * Null puts the pool back on its plan's rules by storing none.
 *
 * A rule change moves everything the coach was planning around - the number of
 * slots, what a pick has to do, what can be forgiven - so the search is owed
 * again. Paint first and let it run once the new board is on screen, exactly
 * as a lock does.
 */
function applyRules(rules) {
  if (!app.store.canWrite) return;

  // Dropped rather than emptied: no key is what "follows the plan" looks
  // like on disk, where an empty object would read as a rule set of its own.
  const next = { ...app.entry };
  delete next.rules;
  if (rules) {
    // What a pick has to do is the pool's, fixed when the league was made, and
    // not a rule anyone stores: the sheet no longer offers it, and a value
    // carried here would only be the pool's own read back.
    const stored = { ...rules };
    delete stored.objective;
    next.rules = stored;
  }
  app.entry = next;
  // A week can lose the slot the sideline was filling. The week itself is
  // settled in render(), which knows which weeks the new rules leave.
  app.activeSlot = 0;

  clearTimeout(app.recommendTimer);
  app.recommendTimer = null;
  render({ search: false, settle: REPLAN_DELAY_MS });
  scheduleSave();
}

/**
 * Put a line in the notices area for the board, saying which action it is
 * about. One line at a time: the latest failure is the one worth reading.
 *
 * @param {"sync"|"refresh"|"rename"|"delete"|"add"|"remove"|"switch"} from
 * @param {string} text
 */
function say(from, text) {
  app.message = { from, text };
}

/**
 * Take back the line an action put up, now that the action has gone through.
 * Only its own: a rename that works says nothing about a change that did not
 * sync. These used to be told apart by how the line began, and a rename that
 * worked cleared every line there was.
 *
 * @param {string} from
 * @returns {boolean} Whether a line came down, so the caller knows to repaint.
 */
function unsay(from) {
  if (app.message?.from !== from) return false;
  app.message = null;
  return true;
}

/**
 * A new name for the league, for everyone in it.
 *
 * The name is the league's own column rather than part of its entry, so this
 * is a directory write rather than a board one: nothing about the season
 * changes, so there is no re-plan and no save to coalesce.
 */
async function applyRename(name) {
  if (!app.store.canWrite || !app.league) return;
  try {
    const saved = await renameLeague(app.league.code, name);
    app.league = { ...app.league, name: saved };
    app.leagues = app.leagues.map((league) =>
      league.code === app.league.code ? { ...league, name: saved } : league,
    );
    document.title = titleFor(app.league, app.kind);
    unsay("rename");
  } catch (error) {
    say("rename", error.message);
  }
  render({ search: false });
}

/**
 * Take the open league down, for everyone in it, from the settings sheet. The
 * sheet has already asked twice. A failure stays on the board with the reason;
 * success lands on the home page, which is the only place left to be.
 */
async function deleteCurrentLeague() {
  const league = app.league;
  if (!league || !app.store?.canWrite) return;
  try {
    await deleteLeague(league.code);
  } catch (error) {
    say("delete", error.message);
    render({ search: false });
    return;
  }
  app.homeMessage = `${league.name} has been deleted.`;
  await reloadLeagues();
  // Put down as the page changes rather than before: until then it is still
  // the board on screen, and it used to sit there through the list's round
  // trip with its league forgotten and the rest of it running.
  await goHome({ close: true });
}

/**
 * Add pools to the open league, for everyone in it - college beside the NFL,
 * one or several at once - and move the board onto the first of them, the way
 * the picker moves between pools. Each starts on its kind's rules from the
 * first week its season still has to play (startingNow), as a pool in a league
 * made today would; the gear on its board changes them.
 *
 * One row a pool, written in turn. Once a row is written the pool is the
 * league's whatever happens next, so the bar learns of each before the board
 * is got ready: a pool that fails to write stops the rest, with the reason on
 * the board, and the board still moves onto any written before it.
 */
async function addCurrentPools(kinds) {
  const league = app.league;
  const wanted = normaliseKinds(kinds).filter((kind) => !league?.kinds?.includes(kind));
  if (!league || !app.store?.canWrite || app.switching || wanted.length === 0) return;
  app.switching = true;
  markPoolLoading(el.league, true);

  const added = [];
  let failed = null;
  try {
    const start = await startingNow(wanted);
    for (const kind of wanted) {
      try {
        const grown = await addPool(league.code, kind, start[kind] ?? null);
        app.league = { ...app.league, kinds: grown.kinds, people: grown.people ?? league.people };
        added.push(kind);
      } catch (error) {
        failed = error;
        break;
      }
    }
    if (added.length) {
      renderLeagueBar(el.league, barState(app.kind), BAR_HANDLERS);
      markPoolLoading(el.league, true);
    }
    if (failed) throw failed;
    unsay("add");
  } catch (error) {
    say("add", error.message);
    // Added from another phone a moment ago, say: the bar catches up.
    revalidateLeague(league.code);
  }

  if (!added.length) {
    markPoolLoading(el.league, false);
    render({ search: false });
    app.switching = false;
    return;
  }

  const kind = added[0];
  try {
    const ready = await prepareLeague(app.league, kind);
    const board = await readyBoard(ready);

    markPoolLoading(el.league, false);
    await fadeBoardOut();

    adoptLeague(ready);
    paintLeague(board);
    window.history.replaceState(null, "", leagueHash(league.code, app.kind));
    // The home page's card, behind the board: it names the league's pools.
    reloadLeagues().catch(() => {});
  } catch (error) {
    // The pools are in; the board for the first of them would not open.
    say("add", error.message);
    revalidateLeague(league.code);
    render({ search: false });
  } finally {
    markPoolLoading(el.league, false);
    // In the same task as the class coming off, so the browser never paints
    // the un-faded board in between.
    if (unfadeBoard()) playSwitch();
    app.switching = false;
  }
}

/**
 * Take one pool out of the open league, for everyone in it. The board moves to
 * the league's first remaining pool still in play (openingPool). The directory
 * refuses to remove the last one, and the sheet does not offer it.
 */
async function removeCurrentPool(kind) {
  const league = app.league;
  if (!league || !app.store?.canWrite || app.switching) return;
  // The board on screen is the pool being taken away, so the change is the one
  // the picker makes: it holds while the league's next pool is got ready, then
  // goes, and the next one rises in. It used to be replaced where it stood,
  // which was the one way into a new board with no way in at all.
  app.switching = true;
  markPoolLoading(el.league, true);

  try {
    await removePool(league.code, kind);
    const fresh = (await leagueByCode(league.code)) ?? {
      ...league,
      kinds: league.kinds.filter((id) => id !== kind),
    };
    await reloadLeagues();
    const ready = await prepareLeague(fresh, null);
    const board = await readyBoard(ready);

    markPoolLoading(el.league, false);
    await fadeBoardOut();

    adoptLeague(ready);
    paintLeague(board);
    window.history.replaceState(null, "", leagueHash(fresh.code, app.kind));
  } catch (error) {
    say("remove", error.message);
    render({ search: false });
  } finally {
    markPoolLoading(el.league, false);
    // In the same task as the class coming off, so the browser never paints
    // the un-faded board in between.
    if (unfadeBoard()) playSwitch();
    app.switching = false;
  }
}

/** Which board a write belongs to: a league's code and one of its pools. */
function openScope() {
  return app.league && app.kind ? `${app.league.code}/${app.kind}` : null;
}

/**
 * The write waiting to go out, and the board it belongs to.
 *
 * Held with its own store and its own copy of the entry rather than reading
 * app.store and app.entry when the timer fires. A pool switch inside the
 * quarter second a save is coalescing over used to send the new pool's entry
 * to the new pool's store and lose the change the old one was waiting to
 * write.
 */
let pendingSave = null;

/** The pool whose ghost calls are being worked out, so a run of renders starts one. */
let ghosting = null;

/**
 * Keep the coach's ghost run going for the open pool, if it is out
 * (core/ghost.js): a call for every week since the loss that has none, in
 * order - each is made with the ones before it spent - and the week on the
 * clock made again while its call has not kicked off. Each is kept in the
 * pool's shared entry as it is made, a write like a lock, so the other phones
 * have it and nobody's makes it twice.
 *
 * Every call is made from the board as it stood when its week began, which is
 * a search of its own; on the worker it is a few hundred milliseconds a week,
 * and a pool a long way past its loss catches up once and keeps the answers.
 * Only a member who can write keeps the ghost, and it stops the moment the
 * board is another pool's.
 */
async function keepGhost() {
  const scope = openScope();
  const board = lastBoard;
  if (!scope || ghosting || !app.store?.canWrite || !board?.eliminated) return;
  const owed = ghostOwed(board, app.entry);
  if (owed.length === 0) return;
  ghosting = scope;
  let kept = false;
  try {
    for (const week of owed) {
      const build = () =>
        buildBoard({ ...ghostInputs(boardInputs(), week), allowSearch: true, inHand: null });
      let built = build();
      for (let tries = 0; built.recommendationPending && tries < 3; tries += 1) {
        await searchesSettled();
        if (openScope() !== scope) return;
        built = build();
      }
      if (openScope() !== scope) return;
      const call = ghostCallFrom(built, week);
      if (!call) break;
      const held = app.entry.ghost?.[week];
      // The same call as last time is not news, and writing it again would be a
      // save on every open for a week nobody has changed.
      if (held && held.teams.join("+") === call.teams.join("+") && held.live === call.live)
        continue;
      app.entry = { ...app.entry, ghost: { ...(app.entry.ghost ?? {}), [week]: call } };
      scheduleSave();
      kept = true;
    }
  } finally {
    ghosting = null;
    if (kept && openScope() === scope) render({ search: false });
  }
}

/** Coalesce rapid taps on one board into one write. */
function scheduleSave() {
  const scope = openScope();
  const store = app.store;
  if (!scope || !store) return;

  // A write waiting for another board is sent rather than replaced: its entry
  // is that pool's, and this one has no business coalescing with it.
  if (pendingSave && pendingSave.scope !== scope) flushSave();

  clearTimeout(pendingSave?.timer);
  pendingSave = {
    scope,
    store,
    entry: structuredClone(app.entry),
    timer: setTimeout(sendSave, 250),
  };
}

/** Send the waiting write now. Called before a board is taken down. */
function flushSave() {
  if (!pendingSave) return;
  clearTimeout(pendingSave.timer);
  sendSave();
}

function sendSave() {
  const save = pendingSave;
  pendingSave = null;
  if (!save) return;

  save.store
    .save(save.entry)
    .then(() => {
      // Another board is open now, so this one's notices are not ours to
      // clear and its render is not ours to ask for.
      if (openScope() !== save.scope) return;
      if (unsay("sync")) render({ search: false });
    })
    .catch((error) => {
      if (openScope() !== save.scope) return;
      say("sync", `Could not sync this change: ${error.message}`);
      render({ search: false });
    });
}

/** The tab's title: the league, and which of its pools when it has several. */
function titleFor(league, kind) {
  const pool = league.kinds.length > 1 ? ` · ${POOL_KINDS[kind].label}` : "";
  return `${league.name}${pool} · ${APP_NAME}`;
}

/** Repaint for a pool: its season's palette, turned warm when its picks have to lose. */
function themeFor(kind) {
  const pool = POOL_KINDS[kind];
  applyTheme(pool?.sport ?? null, pool?.objective);
}

/**
 * Opening one of a league's boards, in three steps that every caller takes
 * itself: prepareLeague, readyBoard, adoptLeague.
 *
 * A league is a code (its name and its members) plus one or more pools, each a
 * season played for winners or for losers, each with a shared board of its own
 * priced off the schedule, lines and ratings every league on that season
 * shares. `wanted` says which board to open; none, or a pool the league does
 * not run - a stale link, an old cached list - opens the first one still in it
 * (openingPool). Opening is a
 * full reload rather than a filter over the last: old subscriptions are torn
 * down, and nothing from the previous board survives.
 *
 * The three used to be one function, and the screen changed in the middle of
 * it - which is exactly the thing that made a cold pool feel broken. Kept
 * apart, the caller decides when the board it is looking at goes, and the
 * answer is always the same: once there is another one to put there.
 *
 * @param {{code:string, name:string, kinds:string[]}} league
 * @param {string|null} [wanted] A kind id.
 */

/**
 * The season's files for one kind of pool, with the pool's objective written
 * into the plan's rules.
 *
 * The objective is fixed with the league and is not a rule anyone can change,
 * so it reaches the model here rather than through the settings sheet. One
 * function for it, because the board being opened and the board being planned
 * ahead of the tap (warmPools) have to be built from the same inputs - a
 * different input is a different signature, and a head start filed under a
 * signature nobody asks for is a search run for nothing.
 *
 * The five the board cannot open without throw; the four behind them each have
 * a default and are allowed to be missing. The refresh job's fit to this
 * season's pulls (form.json) does not exist until the first run that has
 * something to fit, so a league whose season has not started prices the weeks
 * ahead off ratings.json instead; then the league's calibrated model (defaults
 * otherwise), player availability (nothing reported otherwise) and the pool's
 * numbers (survival mode otherwise).
 */
async function poolFiles(kind) {
  const { sport, objective } = POOL_KINDS[kind];
  const [plan, teams, odds, schedule, ratings, form, calibration, availability, pool] =
    await Promise.all(
      BOARD_FILES.map((name, index) => {
        const request = loadJson(name, sport);
        return index < BOARD_FILES_REQUIRED ? request : request.catch(() => null);
      }),
    );
  plan.rules = { ...plan.rules, objective };
  return {
    plan,
    teams,
    odds,
    schedule,
    ratings,
    form,
    calibration,
    availability,
    pool,
    // The week the board opens on, which every build of it has to agree about:
    // the slot in hand is part of what "if locked" is priced for.
    viewWeek: Math.min(Math.max(odds.currentWeek ?? 1, 1), plan.weeks.length),
    activeSlot: 0,
  };
}

/**
 * Everything a board needs, loaded without touching the screen OR the board
 * that is open.
 *
 * This used to be the first half of an open and it wrote straight into `app`,
 * so the board being left had to be taken down before the one arriving had
 * been loaded - and a pool that was not warm yet was a fade to nothing, held
 * there for as long as the files and the row took. Nothing here touches `app`:
 * the caller holds the result, decides when the change happens, and hands it
 * to adoptLeague in one go.
 *
 * @param {{code:string, name:string, kinds:string[]}} league
 * @param {string|null} [wanted] A kind id.
 * @returns {Promise<object>} A prepared league: boardInputs reads it, and
 *   adoptLeague puts it on the board.
 */
async function prepareLeague(league, wanted = null) {
  const kinds = normaliseKinds(league.kinds);
  if (kinds.length === 0) kinds.push(KIND_IDS[0]);
  const kind = kinds.includes(wanted) ? wanted : await openingPool(league.code, kinds);

  // The store opens alongside the files rather than after them. One is a
  // database round trip and the others are static fetches, and they have
  // nothing to say to each other; waiting for the files first put the two
  // end to end for no reason. And the round trip is usually not owed at all:
  // the home page's refresh read this pool's row whole a moment ago, so the
  // store opens on that copy and checks it behind the board (store/rows.js).
  const opening = createStore(league.code, kind, { seed: knownRow(league.code, kind) }).then(
    async (store) => ({
      store,
      entry: await store.init(),
    }),
  );
  // A data file that will not load throws below. Without this the store's own
  // failure would be unhandled while that error is on its way out.
  opening.catch(() => {});

  const files = await poolFiles(kind);
  const { store, entry } = await opening;
  return { ...files, league: { ...league, kinds }, kind, store, entry };
}

/**
 * The pool a league opens on when nobody named one: the first, in the order
 * the league lists them, that is still in it - or simply the first when every
 * one is out, since then there is nothing to prefer. It used to be the first
 * whatever, so a league whose NFL pool had ended opened on that pool's review
 * every time, with the one still being played a tap away behind the picker.
 *
 * Read off the row the home page's refresh already fetched (knownEntry) and the
 * per-sport files the board reads anyway, so it costs no round trip, and the
 * first pool's files are the ones poolFiles would load next. A pool whose
 * standing cannot be worked out counts as in: this chooses a page, it does not
 * hold one shut.
 *
 * @param {string} code
 * @param {string[]} kinds The league's pools, in its order; at least one.
 * @returns {Promise<string>} A kind id.
 */
async function openingPool(code, kinds) {
  for (const kind of kinds) {
    try {
      const { sport, objective } = POOL_KINDS[kind];
      const [plan, odds] = await Promise.all([
        loadJson("plan.json", sport),
        loadJson("odds.json", sport),
      ]);
      const entry = knownEntry(code, kind);
      if (!poolStanding({ plan, odds, entry, objective }).eliminated) return kind;
    } catch {
      return kind;
    }
  }
  return kinds[0];
}

/**
 * Build a prepared league, and hold it until its plan is in.
 *
 * The board a switch puts up used to arrive with whatever plan was cached and
 * fill the rest in a beat later, when the search landed: no coach badges, no
 * season number, the gameplan's open rows blank, and then all of it at once
 * over a board that had finished arriving. Off screen there is nothing to
 * protect, so the wait happens here instead - which is the same trade the
 * startup layer makes (settleBeforeReveal).
 *
 * The rehearsals are waited on too, unlike at startup: the "if locked" number
 * has a quick stand-in that is meant to cover a tap, not an arrival, and a
 * board that has been got ready has time to be right.
 *
 * Without a worker to run the search on there is nothing to wait for that
 * would not be a freeze, so the board comes back as it always did - with a
 * stand-in, and render schedules the search behind it.
 */
async function readyBoard(ready) {
  let board = buildBoard({ ...boardInputs(ready), allowSearch: Boolean(searchRunner()) });
  if (board.recommendationPending || board.previewPending || board.routePending) {
    await searchesSettled({ rehearsals: true });
    // Again with the answer in the cache - and again off whatever runner is
    // left, since a worker that died during the wait took itself back out
    // (worker-search.js) and this must not search inline in its place.
    board = buildBoard({ ...boardInputs(ready), allowSearch: Boolean(searchRunner()) });
  }
  // An eliminated entry opens on the week it ended rather than the week the
  // league is in: the board is a review now, and that is the page to review.
  // Set on the prepared league, so the build above and adoptLeague agree.
  if (board.eliminated && board.eliminatedWeek) ready.viewWeek = board.eliminatedWeek;
  return board;
}

/**
 * Put the open board down, whole: the change it owes goes out before its store
 * does, and its subscription, its timers, its line in the notices and any
 * correction half made go with it. After this there is no board - no league,
 * no pool, no store - rather than a league forgotten with the rest of it still
 * running.
 *
 * Only once the board is not the page (app.view), or with another taking its
 * place at once (adoptLeague): a render of the board reads all of it.
 *
 * It used to be done four ways. A league left from the home page, or given up
 * by claiming another id, only forgot its name, and its row went on being
 * watched for the rest of the session; a deleted one dropped its subscription
 * but kept its store; a board that failed to open kept everything.
 */
function closeBoard() {
  flushSave();
  // A correction's question is about this board's season: answered "no".
  dismissAmend();
  app.unsubscribe?.();
  app.unsubscribe = null;
  clearTimeout(app.recommendTimer);
  app.recommendTimer = null;
  clearTimeout(app.previewTimer);
  app.previewTimer = null;
  app.message = null;
  app.amend = null;
  app.repair = [];
  app.league = null;
  app.kind = null;
  app.store = null;
}

/**
 * Put a prepared league on the board: the old one goes, this one takes over,
 * and nothing is ever half of each.
 *
 * Every teardown that used to happen before the load happens here instead,
 * after it - the save the old board owed, its subscription, the timers it had
 * running - so the board being left stays live and answering taps for as long
 * as the one arriving is being got ready.
 */
function adoptLeague(ready) {
  const { league, kind } = ready;
  closeBoard();

  app.league = league;
  app.kind = kind;
  app.plan = ready.plan;
  app.teams = ready.teams;
  app.odds = ready.odds;
  app.schedule = ready.schedule;
  app.ratings = ready.ratings;
  app.form = ready.form;
  app.calibration = ready.calibration;
  app.availability = ready.availability;
  app.pool = ready.pool;
  // Back to the week and the slot a refresh reloaded out of, when this is the
  // board it reloaded (stashResume); the week on the clock otherwise.
  const resume = takeResume(league.code, kind);
  app.viewWeek = resume?.viewWeek ?? ready.viewWeek;
  app.activeSlot = resume?.activeSlot ?? ready.activeSlot;
  if (knownTab(resume?.activeTab)) app.activeTab = resume.activeTab;

  document.title = titleFor(app.league, kind);

  app.store = ready.store;
  app.entry = ready.entry;
  app.unsubscribe = app.store.subscribe((entry) => {
    // A late push from the store we just replaced - another league, or this
    // league's other pool - must not land on this board.
    if (app.league?.code !== league.code || app.kind !== kind) return;
    // The store confirming our own save, or a poll that found nothing new, is
    // not a change. Rendering it would rebuild the deck under the feedback
    // still playing for the tap that caused it, and play it a second time.
    if (sameEntry(entry, app.entry)) return;
    app.entry = entry;
    // A check the person asked for paints once, when its files are in as well
    // (refreshBoard). This would be that paint early and on half the news.
    if (refreshing) return;
    // Held, not painted, when the board is not the screen: between this
    // subscription and the first paint of the league it belongs to, and for
    // as long as the person is back on the home page with the league still
    // open behind it. The next build reads it either way.
    if (app.view !== "board") return;
    // Paint another user's change immediately, then let the season optimiser
    // catch up after the interaction has settled. Running it inline here made
    // a realtime update feel just as heavy as the original lock/unlock tap.
    clearTimeout(app.recommendTimer);
    app.recommendTimer = null;
    render({ search: false, settle: REPLAN_DELAY_MS });
  });
}

/**
 * And the half that does not wait: the pool's colours and the first paint of
 * its board, in one task, so nothing of the new league is ever on screen
 * without the rest of it.
 *
 * The board is built before this, by readyBoard, and comes in already
 * planned. `arriving` says so to the render: what a board shows on the frame
 * it turns up is the board turning up, not the board changing, and settling
 * every one of its marks a second time read as the page playing its entrance
 * twice (playDataUpdates). The render clears it again as soon as the plan is
 * in, which - now that the wait happens off screen - is this same render.
 *
 * And placed, not moved into: a board standing in for another has nothing to
 * travel from, so it is laid out with every transition held (`is-placing` in
 * motion.css) and the chart draws it where it is rather than morphing the last
 * pool's marks into it (renderRoute in ui/coach.js).
 *
 * @param {object} board From readyBoard.
 */
function paintLeague(board) {
  app.arriving = true;
  el.board?.classList.add("is-placing");
  try {
    themeFor(app.kind);
    render({ board });
  } finally {
    void el.board?.offsetWidth;
    el.board?.classList.remove("is-placing");
  }
}

/**
 * A league's people, with this device's person called something else.
 *
 * A rename has to reach every copy of the list that is already in hand - the
 * home list, and the open board's league - because the name on a roster row is
 * the member's, not this device's, and neither copy is read back from the
 * directory until something else moves (see onRenameMe).
 */
const renamedMe = (people, name) =>
  (Array.isArray(people) ? people : []).map((person) =>
    person.id === ME ? { ...person, name } : person,
  );

/** A league's members as one string, to know when the list has actually moved. */
const whoIsHere = (people) =>
  (Array.isArray(people) ? people : []).map((person) => `${person.id}:${person.name}`).join("|");

/**
 * Take the directory's copy of the open league: its name, its pools, and who
 * is in it.
 *
 * @returns {Promise<boolean>} Whether anything moved, so the caller can decide
 *   when the board is redrawn for it. Nothing here paints.
 */
async function adoptFreshLeague(code) {
  const fresh = await leagueByCode(code);
  if (!fresh || app.league?.code !== code) return false;
  const kinds = normaliseKinds(fresh.kinds);
  // A pool that has gone is left alone. The board showing it is stale, but a
  // league bar whose pools do not include the one on screen is broken, and the
  // next open sorts it out either way.
  const known = kinds.includes(app.kind) ? kinds : app.league.kinds;
  const people = Array.isArray(fresh.people) ? fresh.people : (app.league.people ?? []);
  if (
    fresh.name === app.league.name &&
    String(known) === String(app.league.kinds) &&
    whoIsHere(people) === whoIsHere(app.league.people)
  ) {
    return false;
  }
  app.league = { ...app.league, name: fresh.name, kinds: known, people };
  document.title = titleFor(app.league, app.kind);
  return true;
}

/**
 * Check the directory's copy of the open league behind the board.
 *
 * A rename, a pool removed or somebody joining on another phone should be
 * picked up, but not in front of the board: opening a league this device is
 * already in used to wait on a query for a row it was holding, and so did
 * every switch between one league's pools. So the board goes up on what is
 * known and this corrects it if there is anything to correct.
 */
function revalidateLeague(code) {
  adoptFreshLeague(code)
    .then((moved) => {
      if (moved) render({ search: false });
    })
    .catch(() => {
      /* the copy in hand is the board that is open */
    });
}

/**
 * One turn of the refresh glyph. It has to match refresh-turn in motion.css:
 * the wheel is held until it is square again, and a beat that disagreed with
 * the keyframe would stop it part way round.
 */
const REFRESH_TURN_MS = 1100;

/** How long the service worker gets to revalidate the shell before the check moves on without it. */
const SHELL_CHECK_MS = 8000;

/** How long a stashed week and slot are honoured after the reload that stashed them. */
const RESUME_FOR_MS = 60_000;

/**
 * Whether a new worker took over while a check was out (registerServiceWorker
 * sets it). Only read then: a new worker arriving on its own is the next
 * launch's business, and must never reload the board under somebody.
 */
let controllerChanged = false;

/** Whether a check asked for by hand is out, so a second tap is not a second one. */
let refreshing = false;

/**
 * The refresh button in the topline: go and look now.
 *
 * Three things can have moved since the board was opened, and this asks about
 * all three at once - the pool's row, which carries everyone's picks; the
 * files the daily job rewrites, which carry the lines; and the directory,
 * which carries the league's name and who is in it. The season's own files
 * are not asked about, because they do not change (forgetPoolFiles).
 *
 * It exists because the gesture people reach for has nothing behind it: a pull
 * at the top of the board does not reload the app (base.css stops it on
 * purpose), and a reload would be the wrong answer anyway - it would lose the
 * week you were on and the place you had scrolled to in order to fetch what
 * one query and four files can bring without moving the board at all.
 *
 * ONE repaint, at the end, holding everything the check found. The store
 * publishes what it reads through the same path a lock from another phone
 * takes, and that path is muted while this runs (see adoptLeague) so the board
 * is not redrawn once for the picks and again for the lines a moment later.
 *
 * And not before the wheel has come round. The read is usually quicker than a
 * turn of the glyph, and a board that changed under a button still moving read
 * as the change having nothing to do with the tap; held to the beat, the check
 * goes out, comes back, and puts what it found up as the wheel lands square.
 */
async function refreshBoard() {
  if (refreshing || app.switching || app.view !== "board" || !app.league || !app.store) return;
  refreshing = true;
  controllerChanged = false;
  markRefreshing(el.league, true);

  const started = performance.now();
  const { code } = app.league;
  const kind = app.kind;
  const scope = openScope();

  // And the app itself. A pull at the top of the page used to be how a new
  // build arrived; the page no longer reloads on a pull, so this is where that
  // went (checkForUpdate).
  //
  // It goes out beside the news rather than with it. It used to be the fourth
  // hand of the Promise.all below, and the two unguarded members of that - the
  // pool's files and the store's own read - could take it down with them: one
  // refresh caught on a bad minute of network threw before the answer was
  // read, and the reload never happened.
  //
  // Which was not a thing you could try again. By then the worker it had found
  // was installed and had claimed the page, so no later check could report it
  // as newer, and asking it to revalidate compared the new cache against the
  // same new files and found nothing changed. The board sat on the old build,
  // saying it could not check, until somebody cleared the site by hand. What
  // the network is doing is not a reason to keep running last week's app.
  const arrived = checkForUpdate().catch(() => false);

  /** Into the build that arrived, if one did. Keeps the week and the slot. */
  const takeNewBuild = async () => {
    if (!(await arrived)) return false;
    // The newer build is in the cache now, and the only way to be running it
    // is to load it. The week and the slot go too (takeResume), which is the
    // thing a reload used to lose.
    stashResume();
    window.location.reload();
    return true;
  };

  try {
    forgetPoolFiles(kind);
    const [fresh] = await Promise.all([
      poolFiles(kind),
      app.store.refresh?.(),
      // The directory is the quiet one of the three: a league is renamed or
      // joined far less often than a line moves, and neither answer is worth
      // failing the check over.
      adoptFreshLeague(code).catch(() => false),
    ]);
    await turned(started);
    // A pool switch or a trip home while the check was out: that board is not
    // this board, and none of this belongs on it.
    if (openScope() !== scope) return;
    if (await takeNewBuild()) return;
    // The week being looked at and the slot in hand are the person's, not the
    // file's: this is the same board with newer numbers on it.
    app.plan = fresh.plan;
    app.odds = fresh.odds;
    app.form = fresh.form;
    app.availability = fresh.availability;
    app.pool = fresh.pool;
    unsay("refresh");
    render({ search: false });
  } catch (error) {
    await turned(started);
    if (openScope() !== scope) return;
    // A build that arrived is still a build that arrived, whatever the rest of
    // the check came back with - and the news it failed to fetch is the first
    // thing the new one will go and get.
    if (await takeNewBuild()) return;
    say("refresh", `Could not check for changes: ${error.message}`);
    render({ search: false });
  } finally {
    refreshing = false;
    markRefreshing(el.league, false);
  }
}

/**
 * Whether there is a newer build of the app than the one running.
 *
 * Two ways there can be. A new sw.js: `update()` fetches it, and since the
 * worker takes over as soon as it installs (skipWaiting and claim in sw.js)
 * the controller changes, which registerServiceWorker notes. Or the same
 * worker and new files behind it - a deploy that did not bump the cache - in
 * which case the worker is asked to fetch every shell file again and say
 * whether any of them differed. Either is a yes.
 *
 * Never a no that stops the check: a browser without a worker, a worker that
 * does not answer in time, a network that is down all come back false, and the
 * board is refreshed as it always was.
 */
async function checkForUpdate() {
  if (!("serviceWorker" in navigator)) return false;
  const registration = await navigator.serviceWorker.getRegistration().catch(() => null);
  if (!registration) return false;

  // The worker serving this page before the check went out. A different one
  // afterwards is a new build, and that is a comparison rather than a race:
  // the `controllerchange` below says the same thing, but it says it whenever
  // the browser gets round to dispatching it, which can be after this function
  // has already answered. It usually is. A bumped cache name is exactly the
  // deploy that cannot fall back on the file count either - the arriving
  // worker empties the old cache as it activates, so the revalidation below
  // has nothing left to compare and honestly reports that nothing changed.
  // Between the two, a deploy that bumped the cache - which is every deploy
  // that changed the shape of the shell, and the only kind that MUST be
  // loaded - was the one most likely to go unnoticed.
  const before = registration.active;

  await registration.update().catch(() => undefined);
  // A worker found by that check is still installing when update() resolves.
  // Given the time to take over, so the question below goes to it, and the
  // controller change it causes is counted.
  const arriving = registration.installing ?? registration.waiting;
  if (arriving) await activated(arriving, SHELL_CHECK_MS).catch(() => undefined);
  if (before && registration.active && registration.active !== before) return true;

  const worker = navigator.serviceWorker.controller;
  if (!worker) return controllerChanged;
  const answer = await askWorker(worker, { type: "refresh-shell" }, SHELL_CHECK_MS).catch(
    () => null,
  );
  return controllerChanged || Boolean(answer?.changed);
}

/** Resolves once a worker is activated, or rejects when it has not by `ms`. */
function activated(worker, ms) {
  return new Promise((resolve, reject) => {
    if (worker.state === "activated") {
      resolve();
      return;
    }
    const timer = setTimeout(() => reject(new Error("Worker did not activate")), ms);
    worker.addEventListener("statechange", () => {
      if (worker.state === "activated") {
        clearTimeout(timer);
        resolve();
      }
    });
  });
}

/** One question to the worker, answered on a port of its own or not at all. */
function askWorker(worker, message, ms) {
  return new Promise((resolve, reject) => {
    const channel = new MessageChannel();
    const timer = setTimeout(() => reject(new Error("Worker did not answer")), ms);
    channel.port1.onmessage = (event) => {
      clearTimeout(timer);
      resolve(event.data);
    };
    worker.postMessage(message, [channel.port2]);
  });
}

/**
 * The week and the slot on the board, kept across the reload a refresh makes
 * into a new build. Session storage, because it is for this tab's next page
 * and nothing else; and stamped, so a stash nobody came back for is not
 * honoured an hour later.
 */
function stashResume() {
  try {
    sessionStorage.setItem(
      CONFIG.storage.resume,
      JSON.stringify({
        code: app.league?.code ?? null,
        kind: app.kind,
        viewWeek: app.viewWeek,
        activeSlot: app.activeSlot,
        activeTab: app.activeTab,
        at: Date.now(),
      }),
    );
  } catch {
    // Storage refused: the reload opens on the week on the clock, as it would
    // have anyway.
  }
}

/**
 * What stashResume kept, if it was kept for this board and recently; taken,
 * so it is honoured once.
 */
function takeResume(code, kind) {
  try {
    const raw = sessionStorage.getItem(CONFIG.storage.resume);
    if (!raw) return null;
    sessionStorage.removeItem(CONFIG.storage.resume);
    const saved = JSON.parse(raw);
    if (saved.code !== code || saved.kind !== kind) return null;
    if (!Number.isFinite(saved.at) || Date.now() - saved.at > RESUME_FOR_MS) return null;
    return saved;
  } catch {
    return null;
  }
}

/**
 * Hold until the refresh glyph is back where it started.
 *
 * A whole number of turns, however long the network took: stopped part way
 * round, the wheel snaps back to square, which reads as the button being
 * knocked rather than as a check that is over. With motion switched off there
 * is no wheel and nothing to wait for - the answer is simply the board, as
 * soon as there is one.
 */
function turned(started) {
  if (prefersReducedMotion()) return Promise.resolve();
  const spent = performance.now() - started;
  const left = REFRESH_TURN_MS - (spent % REFRESH_TURN_MS);
  return new Promise((resolve) => setTimeout(resolve, left));
}

/** What the league bar can ask for: another of the league's pools, a check, or home. */
const BAR_HANDLERS = {
  onPool: (kind) => switchPool(kind),
  onHome: () => goHome(),
  onRefresh: () => refreshBoard(),
};

/**
 * Handler for the league bar's picker: another of the open league's boards.
 *
 * The tap is answered on the frame you touch it - the picker moves to the pool
 * you asked for and says it is getting it - and the board you are looking at
 * stays where it is, solid and readable, until there is another one to put in
 * its place. Only then does it go.
 *
 * It used to fade first and load afterwards, which was fine for a pool this
 * session had already planned and was the whole problem for one it had not:
 * the files, the row and a beam search over the remaining season all happened
 * behind a board that had already faded to nothing, so the first NFL-to-college
 * switch of a session was a blank hold and the second was instant. Nothing
 * about the fade was slow; it was just pointed at the wrong half of the work.
 *
 * The two frames of waiting are still here. Without them the fade-out would be
 * computed and never painted, because a search that falls back to this thread
 * (no worker) blocks it before the browser gets a chance.
 */
async function switchPool(kind) {
  if (app.switching || !app.league || kind === app.kind) return;

  app.switching = true;
  renderLeagueBar(el.league, barState(kind), BAR_HANDLERS);
  markPoolLoading(el.league, true);

  try {
    // The league as this device holds it, opened at once: it is the same
    // league, and the pool being asked for is one of its own. A rename or a
    // pool removed elsewhere is picked up behind the board rather than in
    // front of it, so the switch is not waiting on the directory.
    const league = app.league;
    const ready = await prepareLeague(league, kind);
    const board = await readyBoard(ready);

    // Ready. Now the board on screen can go, and the colour tokens switch with
    // the new board's first paint (paintLeague) - so the old one has to be
    // gone first, or borders and badges flash the incoming palette while they
    // are still visible.
    markPoolLoading(el.league, false);
    await fadeBoardOut();

    adoptLeague(ready);
    paintLeague(board);
    window.history.replaceState(null, "", leagueHash(league.code, app.kind));
    revalidateLeague(league.code);
    warmPools();
  } catch (error) {
    // Put the picker back the way it was. The board under it never moved,
    // unless the failure came after the fade, in which case the render below
    // paints it again.
    renderLeagueBar(el.league, barState(app.kind), BAR_HANDLERS);
    themeFor(app.kind);
    say("switch", `Could not open that pool: ${error.message}`);
    render();
  } finally {
    markPoolLoading(el.league, false);
    // Removing the class and starting the entrance happen in the same task, so
    // the browser never paints the un-faded board in between. Only where there
    // was a fade: a switch that failed before it left the board standing, and
    // an entrance over a board that never left is a board flinching.
    if (unfadeBoard()) playSwitch();
    app.switching = false;
  }
}

/**
 * The door: the app's access code, once per device.
 *
 * Ahead of the name and of everything else, so a league link sent to someone
 * without the code opens nothing - not the join, not the home page. The check
 * is the digest in config.js against the code typed (core/passcode.js), and a
 * device that has passed keeps the digest, so it is asked once and asked again
 * only when the code is changed. With no digest configured there is no door.
 *
 * This is the app's code. A league's code is a separate credential and gets a
 * person into one league (store/directory.js); the two never meet.
 */
async function requireAccess() {
  const { digest, salt, iterations } = CONFIG.passcode;
  if (!digest || accessGranted(digest)) return;

  document.body.classList.add("is-gated");
  await requirePasscode(el.start, {
    check: async (typed) => (await derivePasscodeDigest(typed, salt, iterations)) === digest,
  });
  grantAccess(digest);
  document.body.classList.remove("is-gated");
}

/**
 * The name, once per device.
 *
 * This is the whole of the identity the app has: it goes on the picks and
 * locks so a league with several people in it can say whose they are, and it
 * is stored on the phone that typed it. A device that has given one is let
 * straight through.
 *
 * It is asked for before anything loads because the first thing after it may
 * be joining a league from a link, and a member with no name is a row in a
 * list that says nothing.
 *
 * The other answer the screen takes is the id off another phone: the
 * directory makes this device that person (claimId), and the name that comes
 * back is theirs. A join from a link then finds them already in the members.
 */
async function requireIdentity() {
  const saved = myName();
  if (saved) {
    app.name = saved;
    return;
  }

  document.body.classList.add("is-gated");
  const name = await requireName(el.start, {
    onClaim: async (typed) => {
      const claimed = await claimId(typed);
      ME = myId();
      return claimed.name;
    },
  });
  setMyName(name);
  app.name = name;
  document.body.classList.remove("is-gated");
}

/**
 * What the startup screen says while the board loads: one of these, drawn at
 * random each launch, so the wait reads as the pre-game rather than a spinner.
 * The page ships the first one as its default for the moment before this runs.
 */
const STARTUP_LINES = Object.freeze([
  "Chalking up the field…",
  "Painting the end zones…",
  "Setting the chains…",
  "Warming up the kicker…",
  "Taping the ankles…",
  "Walking out for the coin toss…",
  "Checking the wind at midfield…",
  "Drawing up the game plan…",
  "Reading the coverage…",
  "Inflating the footballs…",
]);

function callTheStartupLine() {
  if (!el.startupStatus) return;
  el.startupStatus.textContent = STARTUP_LINES[Math.floor(Math.random() * STARTUP_LINES.length)];
}

/**
 * Where each season stands, under the name on the startup screen: "NFL week 11
 * · College week 12". Read off each sport's odds file, the week the season is
 * on, through the same shared request the board opens on (fetchJson), so the
 * line costs the launch nothing it was not already fetching. A sport whose
 * file will not load is left out, and with neither the line stays empty - its
 * height is held open either way (index.html), so nothing moves when it
 * fills.
 */
async function callTheSeason() {
  const line = document.getElementById("startup-season");
  if (!line) return;
  const weeks = await Promise.all(
    SPORT_IDS.map(async (sport) => {
      const odds = await loadJson("odds.json", sport).catch(() => null);
      const week = Number(odds?.currentWeek);
      return Number.isInteger(week) && week > 0 ? `${SPORTS[sport].label} week ${week}` : "";
    }),
  );
  line.textContent = weeks.filter(Boolean).join(" · ");
}

/**
 * Where in the play the layer is handed over, as a fraction of one cycle.
 *
 * The keyframes are in index.html: the ball is gathered in at 68%, holds
 * there, and everything begins to fade at 84%. The beat to leave on is the
 * one just past the catch, not the one before the fade - the fade the play
 * was about to do is done by the layer instead, and waiting for it left the
 * screen frozen for a fifth of a second between the ball stopping and the
 * board arriving. Measured over CDP at the old 84%: the last frame the
 * compositor drew was the catch, then nothing at all until the handoff. Six
 * points past the catch is an eighth of a second - long enough for the eye to
 * see the ball land, short enough that the layer lifting reads as the end of
 * the same movement rather than as a cut.
 */
const PLAY_LANDED = 0.74;

/**
 * How long after the window's load the layer's entrance begins. Chrome takes
 * an installed app's launch screen down once the page has loaded, fading it
 * over about a fifth of a second, and the entrance waits that out: the launch
 * screen fades off the logo alone, and the name, the season, the play and the
 * floodlight come in on a screen that has stopped changing.
 */
const ENTRANCE_DELAY_MS = 300;

/**
 * How long the entrance takes (index.html): half a second of fade, the field
 * a tenth behind the name. Under reduced motion there is no play to hold the
 * layer by, and this is the least it stays up instead.
 */
const ENTRANCE_MS = 600;

/** The longest the entrance waits on a load event, should something stall it. */
const LOAD_CEILING_MS = 3000;

/** How long the layer takes to leave. */
const LEAVE_MS = 250;

/** And how long the board then takes to come up where it was. */
const ARRIVE_MS = 250;

/** Do not hold an offline launch indefinitely for Google's font files. */
const STARTUP_TYPE_TIMEOUT_MS = 1000;

/**
 * Every animation the startup play is made of, the route's own included. The
 * play's keyframes only: the entrance's transitions are left to finish.
 */
function startupPlays() {
  if (!el.startup || !document.getAnimations) return [];
  return document
    .getAnimations()
    .filter((play) => play.animationName && el.startup.contains(play.effect?.target ?? null));
}

/**
 * Make the startup copy's first painted face the one it keeps.
 *
 * A web font is not requested until layout discovers text that uses it. That
 * left the loading layer visible for one frame in the wide fallback before its
 * condensed display face arrived. The copy is hidden until the entrance, and
 * the entrance waits on this: ask for the three faces it uses, and if they
 * cannot answer in a second, pin this startup to the system face so a font
 * arriving later cannot cause the same snap after the timeout.
 */
async function settleStartupTypography() {
  if (!el.startup) return;
  if (!document.fonts?.load) {
    el.startup.classList.add("is-typography-fallback");
    return;
  }

  const requested = [
    ['900 32px "Big Shoulders Display"', "Sudden Death"],
    ['800 12px "Big Shoulders Display"', "2040 NFL College week ·"],
    ['400 12px "IBM Plex Sans"', "Chalking up the field"],
  ];
  let timer;
  const loaded = Promise.all(requested.map(([face, sample]) => document.fonts.load(face, sample)))
    .then((matches) => matches.every((faces) => faces.length > 0))
    .catch(() => false);
  const ceiling = new Promise((resolve) => {
    timer = setTimeout(() => resolve(false), STARTUP_TYPE_TIMEOUT_MS);
  });
  const available = await Promise.race([loaded, ceiling]);
  clearTimeout(timer);

  if (!available) el.startup.classList.add("is-typography-fallback");
}

/**
 * A beat after the window's load event: when an installed app's launch screen
 * has finished fading off the page (ENTRANCE_DELAY_MS).
 *
 * Measured from the event itself, so a module that runs after the page has
 * loaded waits only what is left of the beat. Bounded, as every wait in front
 * of the board is: a request that never finishes holds the load event with it,
 * and that must not leave the layer standing on its logo for good.
 */
function afterLoad(delay, ceiling) {
  return new Promise((resolve) => {
    setTimeout(resolve, ceiling);
    if (document.readyState !== "complete") {
      window.addEventListener("load", () => setTimeout(resolve, delay), { once: true });
      return;
    }
    const loaded = performance.getEntriesByType("navigation")[0]?.loadEventEnd || 0;
    setTimeout(resolve, delay - (performance.now() - loaded));
  });
}

/**
 * Hold the pre-game play at its first frame until the launch screen has gone
 * and the copy has one stable face, then bring the rest of the layer in and
 * hand back the play itself, which is the clock everything after this is timed
 * against.
 *
 * The play is a CSS animation, so its clock starts the moment the stylesheets
 * apply - and that is well before anything is painted. The fonts arrive from
 * Google, and a stylesheet still on the way blocks both the first paint and
 * this module; an installed app opens behind the system's own splash screen on
 * top of that. Measured on a warm launch, the throw was three hundred
 * milliseconds in before the screen showed anything, and a slow one can spend
 * the whole cycle behind a blank screen: what the launch then hands over is
 * the tail of a play nobody saw, which is why it read as snapping to the end
 * of the animation and putting the board up immediately after.
 *
 * So the play is held at nought - where the ball has not been thrown yet -
 * and released with the entrance, once the launch screen has gone
 * (afterLoad). The stylesheet holds it there from the start
 * (animation-play-state in index.html), so nothing has been drawn when it is
 * wound back here and there is nothing to see in the winding.
 *
 * Under reduced motion there is no animation to hold (base.css) and this finds
 * none: the null it hands back turns the floor below off, and the layer is
 * held for its entrance's fades instead.
 */
async function startTheStartupPlay() {
  const plays = startupPlays();
  const play = plays.find((entry) => entry.animationName === "startup-throw") ?? plays[0] ?? null;
  for (const entry of plays) {
    entry.pause();
    entry.currentTime = 0;
  }
  await Promise.all([afterLoad(ENTRANCE_DELAY_MS, LOAD_CEILING_MS), settleStartupTypography()]);
  el.startup?.classList.add("is-entering");
  if (!play) {
    await new Promise((resolve) => setTimeout(resolve, ENTRANCE_MS));
    return null;
  }
  // Released both ways: the class is for the stylesheet's hold, play() for the
  // animations themselves, so the play starts here whether or not the browser
  // keeps honouring animation-play-state once a script has touched an animation.
  el.startup?.classList.add("is-playing");
  for (const entry of plays) entry.play();
  return play;
}

/**
 * Keep the startup layer up until the first throw of the play has landed.
 *
 * The floor is read off the play's own clock rather than kept on a stopwatch
 * beside it, so the handoff falls on the beat however long the loading took.
 * The first throw is the only one worth holding the layer for: past that beat
 * the play has already been watched - a slow launch, or a first run that
 * stopped to ask for a name - and waiting on the next throw would be a wait of
 * its own, so the board goes straight up.
 */
function playToTheBeat(play) {
  const cycle = Number(play?.effect?.getComputedTiming?.().duration) || 0;
  if (!cycle) return Promise.resolve();
  const beat = cycle * PLAY_LANDED;
  // The clock counts every cycle the play has run, not the one it is in.
  const elapsed = Number(play.currentTime ?? 0);
  if (elapsed >= beat) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, beat - elapsed));
}

/**
 * Hand the fully rendered board over from the startup layer: the layer fades
 * out and is taken out of the page, and only then does the board fade in, so
 * the two are never on screen together at partial opacity. The status bar
 * takes the app's colour as the board arrives.
 *
 * Both fades run from script, which base.css's reduced-motion rule does not
 * reach, and both are fades and nothing else: a board that rose or grew into
 * place read as the home page's wordmark jolting. The leave is raced against
 * a timer because a page in a background tab draws no frames, and an
 * animation that draws none never finishes.
 */
async function finishStartup() {
  const layer = el.startup;
  if (!layer?.isConnected) return;
  if (el.startupStatus) el.startupStatus.textContent = "Board ready";
  // The play is stopped where it stands rather than left running under the
  // fade. On the beat it is stopped on the ball is already still, at the far
  // end; anywhere else - a launch slow enough to have looped - a cycle that
  // wrapped round mid-fade threw the ball back to the near end and re-drew the
  // route across a layer on its way out, which is a snap of its own.
  for (const play of startupPlays()) play.pause();
  const leaving = layer.animate([{ opacity: 1 }, { opacity: 0 }], {
    duration: LEAVE_MS,
    easing: "ease",
    fill: "forwards",
  });
  await Promise.race([
    leaving.finished,
    new Promise((resolve) => setTimeout(resolve, LEAVE_MS + 100)),
  ]);
  layer.remove();

  app.starting = false;
  document.body.classList.remove("is-starting");
  tintStatusBar();
  el.shell?.animate([{ opacity: 0 }, { opacity: 1 }], { duration: ARRIVE_MS, easing: "ease-out" });
}

/**
 * Registers `sw.js`. Chrome will not offer "Install app" for a site without a
 * service worker, however complete its manifest is, and the same worker is what
 * keeps the board readable on a phone with no signal.
 *
 * It goes last on purpose: it must never delay the first paint, and a failure
 * (an insecure origin, a browser without support) is not worth a notice.
 */
function registerServiceWorker() {
  if (!("serviceWorker" in navigator)) return;
  navigator.serviceWorker.register("./sw.js").catch((error) => {
    console.warn("Service worker not registered:", error.message);
  });
  // A new worker taking over is a new build, and the refresh button wants to
  // know (checkForUpdate) - but only while its check is out. One arriving on
  // its own, on launch or in the background, is picked up next launch as it
  // always was, rather than reloading a board somebody is using.
  navigator.serviceWorker.addEventListener("controllerchange", () => {
    if (refreshing) controllerChanged = true;
  });
}

/**
 * What the address bar is asking for.
 *
 * #/join/CODE is the link that gets sent around: it joins first, so the person
 * who opened it is in the members before the board draws. #/l/CODE/KIND is
 * what an open board leaves behind, so a reload comes back to it; without the
 * pool it opens the league's first still in play (openingPool).
 */
async function openFromHash() {
  const asked = codeFromHash(window.location.hash);
  if (!asked) return false;

  if (asked.action === "join") {
    try {
      const league = await joinLeague(asked.code);
      await reloadLeagues();
      await openBoard(league.code, null, { league });
      return true;
    } catch (error) {
      app.homeMessage = `That invite did not open: ${error.message}`;
      return false;
    }
  }

  const known = app.leagues.find((league) => league.code === asked.code) ?? null;
  if (!known && !sharingAvailable()) return false;
  await openBoard(asked.code, asked.kind, { league: known });
  return app.view === "board";
}

async function main() {
  // Before the first frame, so a pinch at the startup layer is refused the
  // same way a pinch on the board is.
  holdTheZoom();
  // Every "who is in this league" panel on the page, from one listener.
  watchRosters();
  callTheStartupLine();
  callTheSeason();
  // Started here, at the top, and awaited at the bottom: the play is held at
  // its first frame until the launch screen has gone, and it is what says when
  // the layer has been up long enough. Not awaited here - the loading below
  // has no reason to wait on the launch screen.
  const play = startTheStartupPlay();
  // Every visit begins in the first sport's palette, which is what the start
  // screen and the home page wear before any league is open.
  applyTheme(null);
  // Where the season search runs. On a worker, where there is one, so a
  // re-plan no longer freezes the board that is being re-planned.
  useWorkerForSearch();
  // A search handed off lands after the board that asked for it was painted.
  // This is what paints it in - the plan, or the rehearsal of a lock behind
  // the "if locked" number (memoisedPreview in core/plan.js) - once the board
  // is still, so a landing never cuts the tap's own feedback short.
  onSearchSettled(repaintAfterMotion);
  // And this is what keeps it for next time.
  onSearchSettled(rememberPlans);
  // Whatever this device kept under the app's old name comes across before
  // anything reads storage, so a rename is not a logout.
  adoptOldStorage();
  // The plans the last launch worked out, back in the cache before anything
  // asks it for one. A plan is a pure function of its signature, so one that
  // still describes the board is the plan this launch would compute; one that
  // does not is simply never found (store/plans.js).
  importPlans(readPlans());
  // The door first, then the name: a device with neither sees two cards in a
  // row, and a link followed without the code goes no further than the door.
  await requireAccess();
  await requireIdentity();

  await reloadLeagues();
  const opened = await openFromHash();

  // The first render defers the season search so the board can paint; behind
  // the startup layer there is nothing to protect, so it is asked for and
  // waited on there instead.
  if (opened) await settleBeforeReveal();

  if (!opened) {
    // No link, or a link that did not open: the home page, and a board is one
    // tap from it. A single league is not opened automatically - a person with
    // one league still wants to see its code and share it.
    app.view = "home";
    renderHomeView();
  }

  await playToTheBeat(await play);
  await finishStartup();
  startClock();
  registerServiceWorker();
  // The board the launch did not open, planned while nothing is happening, so
  // the first switch into it costs what the second one does (warmPools).
  warmPools();

  // Drag the board sideways to turn the week. The surfaces are the regions a
  // week is about - its card, the coach's case for it and the team list - each
  // bound once rather than to anything a render replaces. The
  // field is not one of them: it pans its own yard lines, while trackFieldTurn
  // carries its selected-week bracket with these pages. Nor is the depth chart,
  // which says the same thing whatever week is open. What is left to skip is
  // what a sideways drag already means something in.
  watchDrags(
    {
      parts: slidingParts,
      canTurn,
      turn: turnWeek,
      stage: stageWeek,
      track: trackFieldTurn,
    },
    {
      surfaces: [el.call, el.coach, el.weekPanel],
      ignore: ["input", "textarea", "select", "dialog", ".league-bar__menu"],
    },
  );

  // And up and down on the same lists, which is the other thing a thumb does
  // to them: opening the drawer over the field and shutting it again
  // (ui/drawer.js). The bench is watched too - it is the longest list of the
  // three and has no week to turn - and the call is not: it is the thing the
  // open folds, not a list to drag.
  //
  // The grab is watched with them, and shut it is the whole of it: a drawer
  // down to its head has no list under the thumb to drag, so the gesture that
  // opens it has to be taken from the head itself.
  //
  // Not the tab bar, though it sits on the same head. A tab is a name you
  // tap, and every tap on a name begins as a touch that moves a little; read
  // as a drag, it opened or shut the drawer instead of switching the list,
  // which is a control answering a question nobody asked. The grab beside it
  // is a handle and nothing else, so a drag on it can only mean the one
  // thing.
  watchRaise(
    { raisable: canRaise, raised: () => app.raised, toggle: toggleRaised },
    { surfaces: [el.weekPanel, el.burnPanel, el.grab] },
  );

  // Back and forward, and a link tapped while the app is already open.
  window.addEventListener("hashchange", () => {
    const asked = codeFromHash(window.location.hash);
    if (!asked) {
      if (app.view !== "home") goHome();
      return;
    }
    const showing = asked.code === app.league?.code && (!asked.kind || asked.kind === app.kind);
    if (!showing) openFromHash();
  });
}

/**
 * Ask for the season search the first render put off, and hold the startup
 * layer over the board until it lands.
 *
 * The first render defers the search so a board can paint before waiting on
 * it. At startup that deferral worked against us: the timer fired a few
 * hundred milliseconds after the board was built, which was often partway
 * through the crossfade from the startup layer - and where the search runs on
 * the main thread, the fade stalled and jumped for it. Behind the startup layer
 * neither costs anything to look at, since its own play runs on the
 * compositor, so this is where the search goes.
 */
async function settleBeforeReveal() {
  if (app.recommendTimer) {
    clearTimeout(app.recommendTimer);
    app.recommendTimer = null;
    render();
  }
  // Handed to a worker, the plan arrives after the build that asked for it
  // rather than in it.
  await searchesSettled();
  if (lastBoard?.recommendationPending) render({ search: false });
}

main().catch((error) => {
  app.starting = false;
  document.body.classList.remove("is-gated");
  document.body.classList.remove("is-starting");
  if (el.startup) el.startup.hidden = true;
  tintStatusBar();
  if (el.start) el.start.hidden = true;
  // textContent, not innerHTML: this message carries whatever a failure had to
  // say for itself - a server's response, a parse error quoting the input back
  // - and the rest of the app has one rule about that (core/format.js).
  const notice = document.createElement("div");
  notice.className = "notice notice--warn";
  notice.textContent = `Could not load the board: ${error.message}`;
  el.notices.replaceChildren(notice);
  console.error(error);
});
