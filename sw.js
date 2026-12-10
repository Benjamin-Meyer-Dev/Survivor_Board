/**
 * Service worker. Two jobs: make the board installable, which Chrome will not
 * offer without a fetch handler, and make opening it feel instant, from the
 * home screen or with no signal.
 *
 * What the board is made of is served from the cache first and refreshed in
 * the background: the page, its stylesheets and modules, the icons, the fonts
 * from Google and the Supabase client from its CDN. A launch never waits on the
 * network for any of them. It used to: every file went to the network before
 * the cached copy was even considered, so opening from the home screen on a
 * weak signal stalled on a blank screen, and then the fonts arrived late and
 * reflowed the startup screen under the play. The price is that a deploy is
 * picked up on the launch after the one that fetched it - or when the board's
 * refresh button asks (the message handler below), which revalidates every
 * shell file now and tells the page whether anything changed, so it can reload
 * into the new build without waiting for the next launch.
 *
 * The data files under data/ come in two kinds. The ones the odds bot rewrites
 * daily - the lines, the fit to them, the availability report, the pool's
 * numbers - go network-first with a time limit, then fall back to the last
 * copy, because the board must not show yesterday's lines when today's are a
 * fetch away. The ones that describe the season and sit still all week - the
 * calendar, the roster, the fixtures, the shipped ratings, the fitted model -
 * are served like the shell, from the cache first (isSettledData): they were
 * two thirds of the requests an open made and every one of them waited on the
 * network for bytes the cache already held. All of them are stored under the
 * URL with any query stripped off: whatever a caller asks for, the fallback has
 * to be able to find it, and a copy stored under a one-off query string is a
 * copy nothing will ever match again.
 *
 * One file is precached (PRECACHE below); everything else is whatever the app
 * fetches while online.
 *
 * Both strategies keep a copy for next time, and both hand back a response
 * before that copy has been written. So the write is handed to
 * `event.waitUntil` rather than left running on its own: a service worker is
 * killed as soon as the events it is handling are done with, and a detached
 * `fetch().then(cache.put)` is not one of them - which made "the next launch
 * opens with it" a hope rather than a promise, most often exactly when it
 * mattered, on the launch where the worker had just been started to serve one
 * navigation and had nothing else to keep it up.
 */

/* Bumped when the shell changes shape: v3 was the home page, the start screen
   and the board as separate sections; v4 adds the drawer's review slot, which
   the board fills once a run is over and puts the tab bar away for; v5 moves
   that slot from the head of the drawer to its foot, under the panels; v8
   replaces the coach's four-opening swarm with the selected opening's single
   strip and its explanatory labels; v9 makes that strip a live outlook card
   that visibly follows the active pick and settles in its updated figures;
   v10 carries a team-complete frontier in both one- and two-pick pools rather
   than a four-team excerpt, and follows an exact college pair while it is
   being weighed; v11 turns that frontier into a flight recorder with a week
   gate, coach benchmark and multi-lane future constellation; v12 keeps the
   visual distribution but leads with a plain-language pick-versus-coach
   comparison instead of asking the reader to decode the metaphors.
   v15 stages the adjacent week's card, model graph and drawer page so both
   sides of a swipe travel through the frame together; v25 moves the coach's
   ordering of a week's openings out of core/recommend.js into a new export of
   core/equity.js, which is a shape change in the module graph rather than on
   screen - a device holding the new recommend.js beside the old equity.js
   imports a name that is not there yet and opens on nothing at all; v26 adds
   ENGINE_VERSION to that same graph, core/plan.js importing it from
   core/recommend.js, for the same reason; v33 rebuilds the chart's callout as
   one grid of blocks, markup the old components.css has no rules for; v34 has
   core/plan.js import planScope from core/recommend.js, the v25 hazard again;
   v35 draws the season's ending as a drive chart, whose cross is an SVG the
   old components.css would leave at the browser's 300 by 150; v36 paints it
   as the end zone never reached, a box score and a struck-out SURVIVE the old
   stylesheet would set as a line of loose text. v41 adds core/amend.js and
   ui/amend.js to the graph (correcting a played week), with the list reading
   a field only the new core/plan.js writes. v42 marks a played week with no
   pick on the field and the chart with SVG badges the old components.css
   would leave at 300 by 150, and rebuilds the startup layer around the
   launcher's logo (icons/icon-maskable.svg), which the old stylesheet would
   set at full size over the top of the play. v43 takes the field's
   fit-to-screen squeeze back out of ui/pitch.js and components.css together.
   v44 moves the startup layer's styles out of components.css and motion.css
   into index.html, so an old index.html beside the new stylesheets would
   draw the layer with no styles at all. v45 swaps the layer's logo for the
   maskable icon in a circle, and PRECACHE with it. v47 moves that logo up to
   the middle of the whole screen, where Android's launch screen has it - an
   index.html the worker would otherwise keep serving until it got round to
   refreshing it. v48 doubles the drawer's grab in components.css and the
   shut drawer's height in layout.css with it - half of that pair clips the
   tab bar. v49 puts the topline's keys back to neutral and the home page's
   New league and Join on the flag. v50 is the playoffs: a new module
   (core/playoffs.js) every search imports, and a plan.json that runs to the
   Super Bowl - which is cached first like the shell, so a phone holding the
   old one would offer a pool no playoffs until its next launch. v51 puts the
   rules on the new-league sheet (ui/home.js, with the steppers shared out of
   ui/settings.js), keeps the coach's line over a playoff round still to be
   set, and takes the claim-an-ID form off the Who's picking? sheet. v52 lets
   the home page's leagues be held and carried into an order of your own (a
   new module, ui/reorder.js, and the cards' styles with it). v53 is the
   coach's ghost run for a pool that is out (core/ghost.js, a module every
   board imports). v54: the New league sheet split into fields and a foot
   (ui/home.js markup with new rules in components.css), and resizeAround in
   ui/motion.js, which home.js now imports. v60 is every FBS conference:
   teams.json and schedule.json grow to all of them, and only the new
   core/rules.js and core/plan.js read plan.json's conferenceChoices - the old
   pair beside the new teams.json finds no conference list that matches it and
   lets a pool pick from every FBS team. The rules sheet's conferences list
   moves to a popover with it (ui/settings.js and components.css together).
   v61: a pool that is out draws the coach's graded weeks as a solid line
   (route__line--tracked) and groups its review band (review__groups), so
   ui/coach.js and ui/notices.js need the components.css they were written
   against - the old one leaves the new line with no stroke at all.
   v62: the conferences' key lies over a hidden copy of its list's rows
   (settings__drop-ghost) to be the list's width, so ui/settings.js needs the
   components.css that hides it - the old one shows the copy beside the key.

   "Must not keep half of" is the whole point, and v4 is what that phrase was
   written for. Every shell file is cached first and refreshed on its own a few
   seconds later (cachedFirst below), so a device does not step from one deploy
   to the next in one go - it holds whichever files it has got round to. With
   the review slot that meant a real broken board: the new index.html with the
   old app.js showed the old banner above everything AND the tab bar, and the
   old index.html with the new app.js showed neither the bar nor anything in
   its place. Naming a new cache drops the old one whole on activate, so the
   next launch is one deploy or the other and never a mixture.

   The coach's last few season plans are kept between launches for the same
   reason, and a plan cannot say which search produced it. That one no longer
   needs a hand here: ENGINE_VERSION in src/js/core/recommend.js is part of
   every plan's key, so a plan can only ever be read back by the engine that
   wrote it. Bump it there when the search or the ranking changes shape. */
const CACHE = "sudden-death-v62";

/**
 * Kept from install rather than on first use, so the first launch after an
 * install or a CACHE bump paints the startup layer (index.html) with its logo.
 */
const PRECACHE = "./icons/icon-maskable-512.png";

/** How long to wait for fresh data before opening with the last copy. */
const DATA_TIMEOUT_MS = 2500;

/**
 * How long after serving a shell file from the cache its copy is refreshed
 * from the network - past the launch, so the refresh does not compete with it.
 */
const SHELL_REFRESH_DELAY_MS = 4000;

/** Shell files refreshed since this worker started: each is refreshed once. */
const refreshed = new Set();

const later = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Cross-origin hosts whose files are part of the shell. Supabase itself is not. */
const SHELL_HOSTS = ["fonts.googleapis.com", "fonts.gstatic.com", "cdn.jsdelivr.net"];

const isData = (url) => /\/data\/.+\.json$/.test(url.pathname);

/**
 * The data files a season is described by, which the daily refresh leaves
 * alone: the calendar, the roster, the fixtures, the ratings it shipped with
 * and the fitted model. The same five app.js holds for the session
 * (SETTLED_FILES there). They open from the cache like the shell does, and a
 * change to one is picked up on the launch after the one that fetched it -
 * where the lines, the fit to them, the availability report and the pool's
 * numbers still go to the network first, because those are what the refresh
 * rewrites and a board must not show yesterday's when today's are a fetch away.
 */
const isSettledData = (url) =>
  /\/data\/[^/]+\/(plan|teams|schedule|ratings|calibration)\.json$/.test(url.pathname);

self.addEventListener("install", (event) => {
  // Take over as soon as this version is ready. A failed precache leaves the
  // install alone: the icon is then kept on first use, like everything else.
  self.skipWaiting();
  event.waitUntil(
    caches
      .open(CACHE)
      .then((cache) => keep(cache, PRECACHE, fetchFresh(new Request(PRECACHE))))
      .catch(() => {}),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      const names = await caches.keys();
      await Promise.all(names.filter((name) => name !== CACHE).map((name) => caches.delete(name)));
      await self.clients.claim();
    })(),
  );
});

/**
 * The page asking for the latest build now, rather than on the next launch.
 *
 * Every same-origin file this cache holds that is not the daily data - the
 * shell, and the season files that open from the cache like it - is fetched
 * again, compared with the copy, and the copy replaced. The answer is how many
 * differed, on the port the page sent along, so the page knows whether a
 * reload would show anything new. The daily data is left out: the board
 * fetches that itself, network first, on the same tap.
 *
 * Held open with waitUntil like every other write here: a worker with nothing
 * else to do is stopped as soon as its handlers return, and a revalidation
 * that has been stopped part way through has replaced some files and not
 * others - the half-deploy the CACHE bump exists to prevent.
 */
self.addEventListener("message", (event) => {
  if (event.data?.type !== "refresh-shell") return;
  const reply = (answer) => (event.ports[0] ?? event.source)?.postMessage(answer);
  event.waitUntil(refreshShell().then(reply, () => reply({ changed: 0, failed: true })));
});

async function refreshShell() {
  const cache = await caches.open(CACHE);
  const requests = (await cache.keys()).filter((request) => {
    const url = new URL(request.url);
    return url.origin === self.location.origin && (!isData(url) || isSettledData(url));
  });
  const results = await Promise.all(requests.map((request) => revalidate(cache, request)));
  return { changed: results.filter(Boolean).length, checked: results.length };
}

/**
 * One file fetched again and compared. `no-cache` makes the browser ask the
 * server whether its own HTTP copy is still good rather than trusting it, so
 * the answer is the server's current file - a 304 comes back as that same
 * file, and compares equal.
 *
 * @returns {Promise<boolean>} Whether the copy changed.
 */
async function revalidate(cache, request) {
  const key = request.url;
  const cached = await cache.match(key, { ignoreVary: true });
  let fresh;
  try {
    fresh = await fetch(new Request(key, { cache: "no-cache" }));
  } catch {
    return false;
  }
  if (!keepable(fresh)) return false;
  const changed = await differs(cached, fresh.clone());
  await cache.put(key, fresh);
  refreshed.add(key);
  return changed;
}

/**
 * Whether two copies of a file are different: by validator where the server
 * sends one, byte for byte where it does not. Bytes rather than length alone,
 * because a one-character fix is a deploy too.
 */
async function differs(cached, fresh) {
  if (!cached) return true;
  const tag = (response) => response.headers.get("etag");
  if (tag(cached) && tag(fresh)) return tag(cached) !== tag(fresh);
  const stamp = (response) => response.headers.get("last-modified");
  if (stamp(cached) && stamp(fresh)) return stamp(cached) !== stamp(fresh);
  const [before, after] = await Promise.all([cached.clone().arrayBuffer(), fresh.arrayBuffer()]);
  if (before.byteLength !== after.byteLength) return true;
  const a = new Uint8Array(before);
  const b = new Uint8Array(after);
  for (let index = 0; index < a.length; index += 1) if (a[index] !== b[index]) return true;
  return false;
}

self.addEventListener("fetch", (event) => {
  const { request } = event;
  if (request.method !== "GET") return;

  const url = new URL(request.url);
  if (url.origin === self.location.origin) {
    if (!isData(url)) event.respondWith(cachedFirst(event));
    // Under the bare URL either way, so a copy freshFirst kept is one
    // cachedFirst finds, and the other way round.
    else if (isSettledData(url)) event.respondWith(cachedFirst(event, bareUrl(request.url)));
    else event.respondWith(freshFirst(event));
  } else if (SHELL_HOSTS.includes(url.hostname)) {
    event.respondWith(cachedFirst(event));
  }
  // Anything else goes straight to the network.
});

/** Whether a response is worth keeping as the copy to open with next time. */
function keepable(response) {
  // A font stylesheet loaded without CORS comes back opaque, status 0. It is
  // still the file the browser will use, so it is kept; only errors are not.
  return response.ok || response.type === "opaque";
}

/**
 * The cached copy at once when there is one, the network otherwise, and in
 * either case the network's answer becomes the copy for next time.
 *
 * @param {FetchEvent} event
 * @param {string} [key] What the copy is kept under; the request's own URL
 *   unless a caller says otherwise.
 */
/**
 * A fetch that asks the server rather than the browser's own copy.
 *
 * This worker keeps its own cache, and under that sits the HTTP cache, which
 * on Pages holds every file for ten minutes (`max-age=600`). Two caches of the
 * same thing is one too many, and the lower one was the one nobody could see:
 * after a deploy bumped CACHE, the arriving worker emptied its cache, the page
 * reloaded, every shell file missed and went to the network - and the HTTP
 * cache answered every one of them with the build that had just been replaced.
 * The worker then kept those under the NEW cache name and stopped asking. The
 * board could sit on the old build for as long as the browser felt like
 * holding it, through any number of reloads, with a service worker that
 * believed it had just installed a new one.
 *
 * `no-cache` is a revalidation, not a bypass: the browser still sends its
 * copy's validators and a 304 comes straight back off disk. What it cannot do
 * is answer without asking.
 *
 * A navigation is left alone. Its request carries a mode this worker is not
 * allowed to rebuild, and the document is the one file whose staleness cannot
 * hide - it is what imports everything else, and everything else is checked.
 */
function fetchFresh(request) {
  return request.mode === "navigate" ? fetch(request) : fetch(request, { cache: "no-cache" });
}

async function cachedFirst(event, key = event.request.url) {
  const { request } = event;
  const cache = await caches.open(CACHE);
  // ignoreVary: Google's font stylesheet varies on Sec-Fetch headers, which no
  // stored request carries, and a copy that cannot be matched is no copy.
  const cached = await cache.match(key, { ignoreVary: true });

  if (cached) {
    // Refreshed behind the answer - once per file while this worker is up, and
    // not for a few seconds. Every cached file used to go back to the network
    // the moment it was served, so a launch from the home screen was the
    // whole shell being fetched and rewritten a second time while the board
    // was building and its first tap was being answered, all of it competing
    // for the same radio and the same storage. The copy for next launch is
    // still taken; it is taken once the launch is over.
    if (!refreshed.has(key)) {
      refreshed.add(key);
      event.waitUntil(
        later(SHELL_REFRESH_DELAY_MS).then(() => keep(cache, key, fetchFresh(request))),
      );
    }
    return cached;
  }

  // Nothing kept yet: the network is the answer, and the copy is taken from it
  // - attached before the response is handed anywhere, so the body is
  // certainly still unread, and held by the event, so the worker is not free
  // to stop before it has been written. This is the path every file takes on
  // the first load after a CACHE bump, which is why it asks the server rather
  // than the HTTP cache (fetchFresh).
  const network = fetchFresh(request);
  event.waitUntil(keep(cache, key, network));
  try {
    return await network;
  } catch (error) {
    // An offline navigation with nothing cached for that exact URL still gets
    // the shell, which is the whole app.
    if (request.mode === "navigate") {
      const shell = await cache.match("./");
      if (shell) return shell;
    }
    throw error;
  }
}

/**
 * The network's answer when it comes in time, the last copy when it does not
 * or cannot. A late answer is still kept, so the next launch opens with it -
 * which is what waitUntil is for: the answer this event is waiting for has
 * already been given by then, and without it the worker would be free to stop
 * before the file it just fetched had been written anywhere.
 */
async function freshFirst(event) {
  const { request } = event;
  const cache = await caches.open(CACHE);
  const key = bareUrl(request.url);

  const network = fetch(request);
  event.waitUntil(keep(cache, key, network));

  try {
    return await withinTime(network, DATA_TIMEOUT_MS);
  } catch {
    const cached = await cache.match(key, { ignoreVary: true });
    // Nothing to fall back on: the network is the only hope, however slow.
    return cached ?? network;
  }
}

/**
 * Keep a response as the copy to open with next time, under `key`.
 *
 * The clone is taken in the first handler attached to the fetch, before the
 * response reaches respondWith and its body starts being read - a body can only
 * be read once, and the copy has to be made from the untouched one. Resolves
 * when the write is done, so a caller can hold the worker up for it; a failure
 * is not one, since there was simply nothing to keep.
 */
function keep(cache, key, response) {
  return response
    .then((answer) => (keepable(answer) ? cache.put(key, answer.clone()) : undefined))
    .catch(() => undefined);
}

/** The URL without its query, the key the data files are kept under. */
function bareUrl(href) {
  const url = new URL(href);
  url.search = "";
  return url.href;
}

function withinTime(promise, ms) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`No answer within ${ms} ms`)), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}
