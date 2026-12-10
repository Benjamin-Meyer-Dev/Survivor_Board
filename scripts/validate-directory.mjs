#!/usr/bin/env node
/**
 * The league directory: making a league, joining one by code, listing the ones
 * a device is in, renaming, and leaving.
 *
 * This is the part of the app with no board to check it against, so it is
 * checked here. Two backends are exercised - a fake table, and no table at all
 * - because the second one is what a build with no keys runs on, and a league
 * has to work on a phone that cannot share it.
 *
 * What matters most is the rules that keep leagues apart: a league's code is
 * the only way to it, one league's board can never land on another's, and a
 * league that runs several pools - even the same season played for winners and
 * for losers - has boards that never land on each other.
 */

import assert from "node:assert/strict";

/* --- a browser, enough of one -------------------------------------------- */

/** localStorage, as the directory uses it: get, set, remove, and a walk of the keys. */
function fakeStorage() {
  const map = new Map();
  return {
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => map.set(key, String(value)),
    removeItem: (key) => map.delete(key),
    clear: () => map.clear(),
    key: (index) => [...map.keys()][index] ?? null,
    get length() {
      return map.size;
    },
    get size() {
      return map.size;
    },
    keys: () => [...map.keys()],
  };
}

const storage = fakeStorage();
globalThis.localStorage = storage;

/* --- a table, enough of one ---------------------------------------------- */

/**
 * The slice of supabase-js the directory calls: insert (one row or several),
 * select narrowed by eq and in, update and delete narrowed by eq and reporting
 * what they changed through select, each awaited directly or through
 * maybeSingle. Rows are keyed by code, season and objective, as the table is.
 * Every call is synchronous here; the ordering the store depends on is
 * validate-store-sync's job, not this one.
 *
 * Two knobs stand in for what a real table can do to a delete: `refuse` makes
 * every delete report nothing and keep the rows, the way a table without the
 * delete policy does, and `beforeDelete` lands one change on the rows in the
 * moment before the next delete is applied, the way another device's write can.
 */
/** Whether `haystack` contains `needle` the way jsonb's `@>` reads it. */
function holds(haystack, needle) {
  if (Array.isArray(needle)) {
    return (
      Array.isArray(haystack) &&
      needle.every((item) => haystack.some((entry) => holds(entry, item)))
    );
  }
  if (needle && typeof needle === "object") {
    return (
      Boolean(haystack) &&
      typeof haystack === "object" &&
      !Array.isArray(haystack) &&
      Object.entries(needle).every(([key, value]) => key in haystack && holds(haystack[key], value))
    );
  }
  return haystack === needle;
}

function fakeTable() {
  const rows = new Map();
  let clock = 0;
  const stamp = () => `t${(clock += 1)}`;
  const keyOf = (row) => `${row.code}/${row.sport}/${row.objective}`;
  const rowOf = (code, kind) => {
    const [sport, objective] = kind.split("-");
    return rows.get(`${code}/${sport}/${objective}`);
  };
  let refusing = false;
  let pending = null;

  /**
   * A query: filters chain, and the request goes out when the chain is read.
   * `before` runs at that moment, ahead of the filters.
   */
  const query = (apply, before = null) => {
    const filters = [];
    const matching = () => [...rows.values()].filter((row) => filters.every((keep) => keep(row)));
    const chain = {
      eq(column, value) {
        filters.push((row) => row[column] === value);
        return chain;
      },
      in(column, values) {
        filters.push((row) => values.includes(row[column]));
        return chain;
      },
      // jsonb containment, as the directory asks it of the entry column to
      // find the pools a person is a member of.
      contains(column, value) {
        filters.push((row) => holds(row[column], value));
        return chain;
      },
      // What a write changed, which is how the directory knows whether the row
      // it was writing over is still the row that is there.
      select() {
        return chain;
      },
      maybeSingle() {
        return Promise.resolve({ data: matching()[0] ?? null, error: null });
      },
      then(resolve, reject) {
        before?.();
        return Promise.resolve(apply(matching())).then(resolve, reject);
      },
    };
    return chain;
  };

  return {
    rows,
    /** One pool's row, by the league's code and the kind it is. */
    row: rowOf,
    /** Whether deletes are refused: reported as nothing, and the rows kept. */
    refuse(on) {
      refusing = on;
    },
    /** A change to land on the rows just before the next delete is applied. */
    beforeDelete(hook) {
      pending = hook;
    },
    /** Change one row from outside the directory, with a new version, as another device would. */
    touch(code, kind, change) {
      const row = rowOf(code, kind);
      rows.set(keyOf(row), { ...row, ...change(row), updated_at: stamp() });
    },
    from(name) {
      assert.equal(name, "leagues", "the directory reads one table");
      return {
        insert(values) {
          const list = Array.isArray(values) ? values : [values];
          if (list.some((row) => rows.has(keyOf(row)))) {
            return Promise.resolve({ error: { message: "duplicate key" } });
          }
          for (const row of list) {
            rows.set(keyOf(row), { ...row, created_at: "now", updated_at: stamp() });
          }
          return Promise.resolve({ error: null });
        },
        select() {
          return query((found) => ({ data: found, error: null }));
        },
        update(values) {
          return query((found) => {
            // A version the caller supplied is its own; anything else gets one
            // from here, the way the column's default does.
            const written = found.map((row) => ({ ...row, ...values, updated_at: stamp() }));
            for (const row of written) rows.set(keyOf(row), row);
            return { data: written.map(({ updated_at }) => ({ updated_at })), error: null };
          });
        },
        delete() {
          // The rows it took come back through select, as the table's do.
          return query(
            (found) => {
              if (refusing) return { data: [], error: null };
              for (const row of found) rows.delete(keyOf(row));
              return { data: found.map(({ code }) => ({ code })), error: null };
            },
            () => {
              const hook = pending;
              pending = null;
              hook?.();
            },
          );
        },
      };
    },
  };
}

/* --- the modules under test ---------------------------------------------- */

const { setSupabaseClient } = await import("../src/js/store/client.js");
const directory = await import("../src/js/store/directory.js");
const { isCode, normaliseCode, formatCode, isPersonId, normalisePersonId, formatPersonId } =
  await import("../src/js/core/code.js");
const { CONFIG, OLD_STORAGE_PREFIXES, STORAGE_PREFIX, scopeFor } =
  await import("../src/js/config.js");
const { SPORTS, POOL_KINDS } = await import("../src/js/sports.js");
const { mergeRules } = await import("../src/js/core/rules.js");

const reset = (client) => {
  storage.clear();
  setSupabaseClient(client ?? null);
};

const names = (row) => row.entry.members.map((member) => member.name).sort();

/* --- with a table --------------------------------------------------------- */

const table = fakeTable();
reset(table);

directory.setMyName("  Ben  ");
assert.equal(directory.myName(), "Ben", "a name is stored trimmed");
const id = directory.myId();
assert.equal(directory.myId(), id, "a device's id is stable");
assert.ok(isPersonId(id) && !id.startsWith("d-"), "and is a person's code, eight letters");
assert.equal(formatPersonId(id).length, 9, "shown in two groups of four");

const made = await directory.createLeague({ name: "  The Office Pool  ", kinds: ["nfl-win"] });
assert.ok(isCode(made.code), "a new league gets a whole code");
assert.equal(made.name, "The Office Pool", "its name is trimmed");
assert.deepEqual(made.kinds, ["nfl-win"]);
assert.equal(made.shared, true, "and it was written to the table");

const row = table.row(made.code, "nfl-win");
assert.equal(row.sport, "nfl");
assert.equal(row.objective, "win", "what the picks have to do is a column of its own");
assert.deepEqual(
  row.entry.rules,
  { ...SPORTS.nfl.defaultRules },
  "a league starts on its season's rules",
);
assert.deepEqual(names(row), ["Ben"], "and its maker is in it");
assert.deepEqual(row.entry.picks, {}, "with an empty board");

// No pool, no league: there would be nothing to open.
await assert.rejects(
  () => directory.createLeague({ name: "Nothing", kinds: [] }),
  /at least one pool/,
);
await assert.rejects(
  () => directory.createLeague({ name: "Nothing", kinds: ["xfl-win", "nfl"] }),
  /at least one pool/,
  "a kind the repo does not carry counts for nothing",
);
assert.equal(table.rows.size, 1, "and nothing was written");

// A league of three pools is three rows under one code - the same season
// played both ways among them - each on its own kind's rules.
const trio = await directory.createLeague({
  name: "Both Ways",
  kinds: ["cfb-win", "nfl-lose", "nfl-win", "nfl-lose"],
});
assert.deepEqual(
  trio.kinds,
  ["nfl-win", "nfl-lose", "cfb-win"],
  "kinds come back once each, in the registry's order",
);
for (const kind of trio.kinds) {
  assert.equal(table.row(trio.code, kind).name, "Both Ways", `${kind}: carries the league's name`);
  assert.deepEqual(names(table.row(trio.code, kind)), ["Ben"], `${kind}: its maker is on it`);
}
assert.equal(table.row(trio.code, "nfl-lose").objective, "lose");
assert.equal(
  table.row(trio.code, "nfl-lose").entry.rules.objective,
  "lose",
  "a losers pool's rules say so from the start",
);
assert.equal(table.row(trio.code, "nfl-win").entry.rules.objective, "win");
assert.deepEqual(
  table.row(trio.code, "cfb-win").entry.rules,
  mergeRules(SPORTS.cfb.defaultRules),
  "the college board starts on college rules",
);
assert.notDeepEqual(
  table.row(trio.code, "nfl-win").entry.rules,
  table.row(trio.code, "cfb-win").entry.rules,
  "which are not the NFL's",
);

// The objective is the kind's, whatever an override tries to say.
const stubborn = await directory.createLeague({
  name: "Stubborn",
  kinds: ["nfl-win"],
  rules: { "nfl-win": { objective: "lose", picksPerWeek: 2 } },
});
assert.equal(table.row(stubborn.code, "nfl-win").entry.rules.objective, "win");
assert.equal(table.row(stubborn.code, "nfl-win").entry.rules.picksPerWeek, 2, "the rest lands");
assert.equal(stubborn.rules["nfl-win"].objective, "win");

// A league with no name given still has one: a nameless card is unusable.
const unnamed = await directory.createLeague({ name: "   ", kinds: ["cfb-win"] });
assert.equal(unnamed.name, "College winners pool", "an unnamed league is named after its pool");
const unnamedTwo = await directory.createLeague({ name: "", kinds: ["nfl-lose", "nfl-win"] });
assert.equal(unnamedTwo.name, "NFL winners & NFL losers pool", "or after all of them");

// This device's list, in the order the leagues were added.
assert.deepEqual(
  directory.myLeagues().map((league) => league.code),
  [made.code, trio.code, stubborn.code, unnamed.code, unnamedTwo.code],
  "the list keeps the order they were added in",
);
assert.deepEqual(
  directory.myLeagues()[1].kinds,
  ["nfl-win", "nfl-lose", "cfb-win"],
  "and knows a league's pools",
);
assert.deepEqual(
  Object.keys(directory.myLeagues()[1].rules).sort(),
  ["cfb-win", "nfl-lose", "nfl-win"],
  "with each pool's rules filed under it",
);
assert.equal(directory.myLeagues()[1].rules["nfl-lose"].objective, "lose");

// The order is this device's to change: a card carried to a new place on the
// home page (ui/reorder.js) rewrites the list in that order, and nothing else
// about any league in it.
const added = directory.myLeagues().map((league) => league.code);
const moved = [added[2], added[0], added[1], added[3], added[4]];
assert.deepEqual(directory.reorderMyLeagues(moved), moved, "a list put in a new order");
assert.deepEqual(
  directory.myLeagues().map((league) => league.code),
  moved,
  "keeps it",
);
assert.deepEqual(
  directory.myLeagues().find((league) => league.code === trio.code).kinds,
  ["nfl-win", "nfl-lose", "cfb-win"],
  "and a league moved is the same league",
);
assert.deepEqual(
  directory.reorderMyLeagues(["ZZZZZZZZZZZZ", added[4]]),
  [added[4], ...moved.filter((code) => code !== added[4])],
  "a code the list does not hold is ignored, and the ones left out keep their order behind",
);
// A refresh that set out before a card was moved lands in the order kept since.
assert.deepEqual(
  directory.inMyOrder(added.map((code) => ({ code }))).map((league) => league.code),
  directory.myLeagues().map((league) => league.code),
);
// Back as they were, for what follows.
directory.reorderMyLeagues(added);

// Two leagues, two boards; one league of three pools, three boards. This is
// the isolation the whole model rests on.
assert.notEqual(
  scopeFor(made.code, "nfl-win").storageKey,
  scopeFor(trio.code, "nfl-win").storageKey,
);
assert.notEqual(scopeFor(made.code, "nfl-win").entryId, scopeFor(trio.code, "nfl-win").entryId);
assert.notEqual(
  scopeFor(trio.code, "nfl-win").storageKey,
  scopeFor(trio.code, "nfl-lose").storageKey,
  "a season played both ways is two boards",
);
assert.notEqual(scopeFor(trio.code, "nfl-win").doc, scopeFor(trio.code, "cfb-win").doc);

// The hydrated list carries what the table says, not what was cached.
table.rows.set(`${made.code}/nfl/win`, {
  ...table.row(made.code, "nfl-win"),
  name: "Renamed Elsewhere",
});
const listed = await directory.refreshMyLeagues();
assert.equal(listed[0].name, "Renamed Elsewhere", "a name changed by someone else arrives");
assert.equal(listed[0].members, 1);
assert.deepEqual(
  listed[0].rules["nfl-win"],
  table.row(made.code, "nfl-win").entry.rules,
  "and so do the rules",
);
assert.deepEqual(listed[1].kinds, ["nfl-win", "nfl-lose", "cfb-win"], "every pool is listed");
assert.equal(
  listed.every((league) => !league.missing),
  true,
  "nothing is missing",
);

// A code whose league is gone is marked rather than dropped: a league that
// failed to load and one that was deleted look the same from here.
const vanished = table.row(unnamed.code, "cfb-win");
table.rows.delete(`${unnamed.code}/cfb/win`);
const withGap = await directory.refreshMyLeagues();
assert.equal(withGap[3].missing, true, "a code that does not answer is marked missing");
assert.equal(withGap[3].name, "College winners pool", "and keeps the name it was cached with");
table.rows.set(`${unnamed.code}/cfb/win`, vanished);

// Renaming, for everyone, on every pool.
const renamed = await directory.renameLeague(trio.code, "  Sunday Sweat  ");
assert.equal(renamed, "Sunday Sweat");
for (const kind of trio.kinds) {
  assert.equal(table.row(trio.code, kind).name, "Sunday Sweat", `${kind}: the row is what changed`);
}
await assert.rejects(() => directory.renameLeague(trio.code, "   "), /needs a name/);

/* --- joining -------------------------------------------------------------- */

// Another device: same table, its own storage and its own name.
const hostCode = trio.code;
reset(table);
directory.setMyName("Sam");

await assert.rejects(() => directory.joinLeague("nonsense"), /not a league code/);
await assert.rejects(() => directory.joinLeague("BXQK7HRTM4WD"), /No league has that code/);

const joined = await directory.joinLeague(formatCode(hostCode));
assert.equal(joined.code, hostCode, "a code typed with its dashes still joins");
assert.equal(joined.name, "Sunday Sweat", "and brings the league's own name back");
assert.deepEqual(
  joined.kinds,
  ["nfl-win", "nfl-lose", "cfb-win"],
  "one code joins every pool the league runs",
);
assert.deepEqual(
  directory.myLeagues().map((league) => league.code),
  [hostCode],
  "the joined league is on this device's list",
);
for (const kind of joined.kinds) {
  assert.deepEqual(
    names(table.row(hostCode, kind)),
    ["Ben", "Sam"],
    `${kind}: this person is in the members beside the one who made it`,
  );
  assert.deepEqual(table.row(hostCode, kind).entry.picks, {}, "joining does not touch the board");
}

// Joining twice is not two members.
await directory.joinLeague(hostCode);
assert.equal(table.row(hostCode, "nfl-win").entry.members.length, 2, "joining again adds nobody");

// A new phone. The person's id, read off the old one, makes this phone that
// person - their name, their leagues, and no second member row - which is what
// keeps a new phone from joining its owner's league as somebody else.
const samId = directory.myId();
reset(table);
assert.notEqual(directory.myId(), samId, "a blank phone is nobody in particular");
await assert.rejects(() => directory.claimId("nonsense"), /not an ID/);
await assert.rejects(() => directory.claimId("BXQK-7HRT"), /No league has anyone/);
assert.notEqual(directory.myId(), samId, "an id nobody has is not adopted");
const back = await directory.claimId(` ${formatPersonId(samId).toLowerCase()} `);
assert.equal(back.id, samId, "an id typed with its dash, in lower case, is found");
assert.equal(directory.myId(), samId, "and this phone is that person now");
assert.equal(directory.myName(), "Sam", "called what their member row calls them");
assert.deepEqual(
  back.leagues.map((league) => league.code),
  [hostCode],
  "with their leagues",
);
assert.deepEqual(
  directory.myLeagues().map((league) => league.code),
  [hostCode],
  "on this phone's list",
);
await directory.joinLeague(hostCode);
assert.equal(
  table.row(hostCode, "nfl-win").entry.members.length,
  2,
  "and joining from it adds nobody",
);
await assert.rejects(
  () => directory.claimId(samId),
  /already this phone's ID/,
  "a phone's own id is not claimed from itself",
);

// Two phones that each became somebody before either was typed into the other.
// Claiming folds the second into the first: out of the league they share as a
// duplicate, out of the leagues only it was in, and a league only it was in
// with nobody else goes altogether. The preview names those before anything
// is written.
reset(table);
directory.setMyName("Sam");
const otherId = directory.myId();
await directory.joinLeague(hostCode);
const lonely = await directory.createLeague({ name: "Phone Only", kinds: ["nfl-win", "cfb-win"] });
const crowd = await directory.createLeague({ name: "Crowd", kinds: ["nfl-win"] });
table.touch(crowd.code, "nfl-win", (row) => ({
  entry: { ...row.entry, members: [...row.entry.members, { id: "d-pat", name: "Pat" }] },
}));
await directory.refreshMyLeagues();
assert.equal(
  table.row(hostCode, "nfl-win").entry.members.length,
  3,
  "the second phone is a third member",
);
// A lock the second phone signed, and a league it is in but no longer lists:
// the old person is deleted from the table, not only from this phone.
table.touch(hostCode, "nfl-win", (row) => ({
  entry: { ...row.entry, picks: { "1-0": { team: "KC", locked: true, by: otherId } } },
}));
const hidden = await directory.createLeague({ name: "Forgotten", kinds: ["nfl-lose"] });
storage.setItem(
  CONFIG.storage.leagues,
  JSON.stringify(
    JSON.parse(storage.getItem(CONFIG.storage.leagues)).filter((l) => l.code !== hidden.code),
  ),
);

const asked = await directory.previewClaim(formatPersonId(samId));
assert.deepEqual(
  asked.leaving,
  [
    { code: lonely.code, name: "Phone Only", alone: true },
    { code: crowd.code, name: "Crowd", alone: false },
    { code: hidden.code, name: "Forgotten", alone: true },
  ],
  "the preview names the leagues the switch leaves, and which of them it deletes",
);
assert.equal(directory.myId(), otherId, "and changes nothing");
assert.equal(table.row(hostCode, "nfl-win").entry.members.length, 3, "not even the members");

const folded = await directory.claimId(samId);
assert.equal(directory.myId(), samId, "the phone is the claimed person");
assert.deepEqual(
  folded.left.map(({ name, deleted }) => ({ name, deleted })),
  [
    { name: "Phone Only", deleted: true },
    { name: "Crowd", deleted: false },
    { name: "Forgotten", deleted: true },
  ],
  "it says what it left, and what went with it",
);
assert.equal(
  [...table.rows.values()].some((row) => row.code === hidden.code),
  false,
  "a league this phone had stopped listing is left too",
);
assert.equal(
  table.row(hostCode, "nfl-win").entry.picks["1-0"].by,
  samId,
  "a lock the old id signed is the claimed person's",
);
assert.equal(
  JSON.stringify([...table.rows.values()]).includes(otherId),
  false,
  "and the old id is nowhere in the table",
);
for (const kind of joined.kinds) {
  assert.ok(
    !table.row(hostCode, kind).entry.members.some((member) => member.id === otherId),
    `${kind}: the duplicate is out of the shared league`,
  );
  assert.equal(table.row(hostCode, kind).entry.members.length, 2, `${kind}: two people again`);
}
assert.equal(
  [...table.rows.values()].some((row) => row.code === lonely.code),
  false,
  "the league nobody else was in is gone",
);
assert.deepEqual(
  table.row(crowd.code, "nfl-win").entry.members.map((member) => member.id),
  ["d-pat"],
  "the one with somebody else in it stays, for them",
);
assert.deepEqual(
  directory.myLeagues().map((league) => league.code),
  [hostCode],
  "and this phone lists the claimed person's leagues only",
);
table.rows.delete(`${crowd.code}/nfl/win`);
table.touch(hostCode, "nfl-win", (row) => ({ entry: { ...row.entry, picks: {} } }));

// A name changed after joining reaches the members list, on every board.
directory.setMyName("Samantha");
await directory.joinLeague(hostCode);
for (const kind of joined.kinds) {
  assert.deepEqual(
    names(table.row(hostCode, kind)),
    ["Ben", "Samantha"],
    `${kind}: a member's name is updated rather than duplicated`,
  );
}

// And renaming on its own does it, without joining again. Nothing else ever
// rewrote the member row, so a person who changed their name changed it in the
// header of the home page and nowhere anyone could see it - including the
// roster on their own device.
const sharing = directory.renameMe("  Sammy  ");

// The device's own copies are written before the promise is handed back, so
// the page can repaint on the next line rather than after a round trip.
assert.equal(directory.myName(), "Sammy", "the name is trimmed and stored at once");
assert.deepEqual(
  directory.myLeagues()[0].people.map((person) => person.name),
  ["Ben", "Sammy"],
  "the cached people are renamed before the network is asked",
);

await sharing;
for (const kind of joined.kinds) {
  assert.deepEqual(
    names(table.row(hostCode, kind)),
    ["Ben", "Sammy"],
    `${kind}: renaming reaches the member row everyone else reads`,
  );
  assert.deepEqual(
    table.row(hostCode, kind).entry.picks,
    {},
    `${kind}: renaming does not touch the board`,
  );
}

// Put it back, so what follows reads the name it was written with.
await directory.renameMe("Samantha");

// Leaving takes this device off the list and out of the members on every
// board, and leaves the league itself alone: shared boards mean leaving must
// not delete them while anyone is still on them.
const left = await directory.leaveLeague(hostCode);
assert.deepEqual(
  left,
  { deleted: false, problem: null },
  "leaving with others in it deletes nothing",
);
assert.deepEqual(directory.myLeagues(), [], "leaving clears this device's list");
for (const kind of joined.kinds) {
  assert.ok(table.row(hostCode, kind), `${kind}: the league is still there`);
  assert.deepEqual(names(table.row(hostCode, kind)), ["Ben"], `${kind}: the rest stay`);
}
assert.equal(
  storage.keys().some((key) => key.startsWith(`${CONFIG.storage.entryPrefix}/${hostCode}`)),
  false,
  "and this device's copies of its boards are cleaned up",
);

// leagueByCode is what a link opens with, and it reads the table.
const found = await directory.leagueByCode(formatCode(hostCode));
assert.equal(found.code, hostCode);
assert.deepEqual(found.kinds, ["nfl-win", "nfl-lose", "cfb-win"], "with every pool");
assert.equal(await directory.leagueByCode("BXQK7HRTM4WD"), null, "an unknown code opens nothing");

/* --- taking pools and leagues down --------------------------------------- */

// Back as the maker, with the league on this device's list again.
reset(table);
directory.setMyName("Ben");
await directory.joinLeague(hostCode);
storage.setItem(scopeFor(hostCode, "nfl-lose").storageKey, "{}");
storage.setItem(scopeFor(hostCode, "nfl-win").storageKey, "{}");

await assert.rejects(() => directory.removePool(hostCode, "xfl-win"), /not one of/);
await assert.rejects(
  () => directory.removePool(hostCode, "cfb-lose"),
  /not in this league/,
  "a kind the league does not run cannot be removed from it",
);

// One pool goes: its row, its place on this device's list, and its board copy.
await directory.removePool(hostCode, "nfl-lose");
assert.equal(table.row(hostCode, "nfl-lose"), undefined, "the pool's row is gone");
assert.ok(table.row(hostCode, "nfl-win") && table.row(hostCode, "cfb-win"), "the others stay");
assert.deepEqual(directory.myLeagues()[0].kinds, ["nfl-win", "cfb-win"], "the list follows");
assert.deepEqual(
  Object.keys(directory.myLeagues()[0].rules).sort(),
  ["cfb-win", "nfl-win"],
  "and so do the rules",
);
assert.equal(storage.getItem(scopeFor(hostCode, "nfl-lose").storageKey), null, "its copy is gone");
assert.equal(storage.getItem(scopeFor(hostCode, "nfl-win").storageKey), "{}", "the rest are kept");
await assert.rejects(() => directory.removePool(hostCode, "nfl-lose"), /not in this league/);

// The last pool stays: a league with no board is nothing to open.
await directory.removePool(hostCode, "cfb-win");
await assert.rejects(() => directory.removePool(hostCode, "nfl-win"), /last pool/);
assert.ok(table.row(hostCode, "nfl-win"), "and the row is still there");

/* --- adding a pool -------------------------------------------------------- */

// A league grows a pool after it was made - college beside the NFL - as one
// more row under its code, with everyone already in the league in it.
await assert.rejects(() => directory.addPool(hostCode, "xfl-win"), /not a kind of pool/);
await assert.rejects(
  () => directory.addPool(hostCode, "nfl-win"),
  /already runs NFL winners/,
  "a pool the league already runs is not added twice",
);
await assert.rejects(() => directory.addPool("BXQK7HRTM4WD", "cfb-win"), /No league has that code/);
const runningPool = structuredClone(table.row(hostCode, "nfl-win"));
const grown = await directory.addPool(hostCode, "cfb-win", { startWeek: 5, objective: "lose" });
assert.deepEqual(grown.kinds, ["nfl-win", "cfb-win"], "the league runs both");
const addedRow = table.row(hostCode, "cfb-win");
assert.equal(addedRow.name, runningPool.name, "under the league's own name");
assert.deepEqual(
  addedRow.entry.members.map((member) => member.id).sort(),
  runningPool.entry.members.map((member) => member.id).sort(),
  "with everyone already in the league in it",
);
assert.equal(addedRow.entry.rules.startWeek, 5, "on the rules it was added with");
assert.equal(addedRow.entry.rules.objective, "win", "played the way its kind is");
assert.deepEqual(addedRow.entry.picks, {}, "on a clean board");
assert.deepEqual(
  table.row(hostCode, "nfl-win"),
  runningPool,
  "and the pool already there is untouched",
);
assert.deepEqual(directory.myLeagues()[0].kinds, ["nfl-win", "cfb-win"], "the list follows");
assert.equal(directory.myLeagues()[0].rules["cfb-win"].startWeek, 5, "with the new pool's rules");
assert.deepEqual(
  (await directory.leagueByCode(hostCode)).kinds,
  ["nfl-win", "cfb-win"],
  "and so does anyone opening the league",
);
await directory.removePool(hostCode, "cfb-win");

// The whole league goes, and only that league.
await directory.deleteLeague(hostCode);
assert.equal(
  [...table.rows.values()].some((row) => row.code === hostCode),
  false,
  "every row of the league is gone",
);
assert.ok(table.row(made.code, "nfl-win"), "other leagues are untouched");
assert.deepEqual(directory.myLeagues(), [], "it is off this device's list");
assert.equal(
  storage.keys().some((key) => key.startsWith(`${CONFIG.storage.entryPrefix}/${hostCode}`)),
  false,
  "and every copy of its boards is gone",
);

/* --- the last one out ----------------------------------------------------- */

// A league one person made and nobody joined: leaving it leaves nothing to
// keep, so its rows go with them, and this device is told so.
const solo = await directory.createLeague({ name: "Solo", kinds: ["nfl-win", "cfb-win"] });
storage.setItem(scopeFor(solo.code, "nfl-win").storageKey, "{}");
const soloLeft = await directory.leaveLeague(solo.code);
assert.deepEqual(soloLeft, { deleted: true, problem: null }, "the last one out takes the league");
assert.equal(
  [...table.rows.values()].some((row) => row.code === solo.code),
  false,
  "every row of it is gone",
);
assert.ok(table.row(made.code, "nfl-win"), "and no other league's");
assert.deepEqual(directory.myLeagues(), [], "it is off this device's list");
assert.equal(storage.getItem(scopeFor(solo.code, "nfl-win").storageKey), null, "and its copies");

// Somebody joining in the same moment keeps their league: each row is deleted
// over the version the leave wrote, and a join moves it on.
const raced = await directory.createLeague({ name: "Raced", kinds: ["nfl-win", "nfl-lose"] });
table.beforeDelete(() => {
  for (const kind of raced.kinds) {
    table.touch(raced.code, kind, (row) => ({
      entry: { ...row.entry, members: [...row.entry.members, { id: "d-late", name: "Late" }] },
    }));
  }
});
const racedLeft = await directory.leaveLeague(raced.code);
assert.deepEqual(racedLeft, { deleted: false, problem: null }, "a row that moved is not deleted");
for (const kind of raced.kinds) {
  assert.deepEqual(names(table.row(raced.code, kind)), ["Late"], `${kind}: the late joiner has it`);
}
assert.deepEqual(directory.myLeagues(), [], "and this device has still left");

// A table that refuses deletes - one without the delete policy - reports
// nothing and keeps the rows. That is caught rather than believed: the sheet
// hears that it did not work and what to run, and the list keeps the league
// until it does.
const stuck = await directory.createLeague({ name: "Stuck", kinds: ["nfl-win", "cfb-win"] });
table.refuse(true);
await assert.rejects(
  () => directory.removePool(stuck.code, "cfb-win"),
  /Could not remove the pool: .*schema\.sql/,
  "a refused pool removal says so, and what to do",
);
assert.ok(table.row(stuck.code, "cfb-win"), "the row is still there");
assert.deepEqual(directory.myLeagues()[0].kinds, ["nfl-win", "cfb-win"], "and so is the list");
await assert.rejects(
  () => directory.deleteLeague(stuck.code),
  /Could not delete the league: .*schema\.sql/,
  "so does a refused league deletion",
);
assert.equal(directory.myLeagues().length, 1, "and the league stays on the list");
const stuckLeft = await directory.leaveLeague(stuck.code);
assert.equal(stuckLeft.deleted, false, "the last one out is told the league did not go");
assert.match(stuckLeft.problem, /schema\.sql/, "and why");
assert.ok(table.row(stuck.code, "nfl-win"), "the rows are still there");
assert.deepEqual(names(table.row(stuck.code, "nfl-win")), [], "with nobody in them");
assert.deepEqual(directory.myLeagues(), [], "but this device has left");
table.refuse(false);
await directory.deleteLeague(stuck.code);
assert.equal(
  [...table.rows.values()].some((row) => row.code === stuck.code),
  false,
  "a table that allows deletes again lets the league go",
);

/* --- what came before ----------------------------------------------------- */

// A row from a table that has not been migrated carries the objective in its
// rules and no column: it reads as the pool it always was.
table.rows.set("QWERTYASDFGH/nfl/undefined", {
  code: "QWERTYASDFGH",
  name: "Old Losers",
  sport: "nfl",
  entry: { picks: {}, swaps: {}, rules: { objective: "lose", picksPerWeek: 1 }, members: [] },
});
const oldRow = await directory.leagueByCode("QWERTYASDFGH");
assert.deepEqual(oldRow.kinds, ["nfl-lose"], "an old losers row is an NFL losers pool");
assert.equal(oldRow.rules["nfl-lose"].objective, "lose");

// A cached list from before a league could hold more than one pool: one
// `sport` and one flat set of rules, whose objective says which kind it was.
reset(table);
storage.setItem(
  CONFIG.storage.leagues,
  JSON.stringify([
    {
      code: made.code,
      name: "Old Shape",
      sport: "nfl",
      rules: { ...SPORTS.nfl.defaultRules, objective: "lose" },
      joinedAt: "then",
    },
    { code: "QWERTYASDFGH", name: "Older Shape", sport: "nfl", joinedAt: "then" },
  ]),
);
const [old, older] = directory.myLeagues();
assert.deepEqual(old.kinds, ["nfl-lose"], "a cached league reads as the kind its rules say");
assert.deepEqual(old.rules, { "nfl-lose": { ...SPORTS.nfl.defaultRules, objective: "lose" } });
assert.equal(old.sport, undefined, "and the old key is gone");
assert.equal(old.joinedAt, "then", "without losing when it was joined");
assert.deepEqual(older.kinds, ["nfl-win"], "one with no rules cached is a winners pool");
assert.deepEqual(older.rules, {});
const [refreshedOld] = await directory.refreshMyLeagues();
assert.equal(refreshedOld.name, "Renamed Elsewhere", "and it still refreshes from the table");
assert.deepEqual(refreshedOld.kinds, ["nfl-win"], "which corrects the kind to what the table says");
assert.deepEqual(
  JSON.parse(storage.getItem(CONFIG.storage.leagues))[0].kinds,
  ["nfl-win"],
  "and rewrites the list in the new shape",
);

// A row that never listed anyone says nothing about who is using it: leaving
// it takes this device off the list, and no more.
const olderLeft = await directory.leaveLeague("QWERTYASDFGH");
assert.deepEqual(olderLeft, { deleted: false, problem: null });
assert.ok(table.rows.get("QWERTYASDFGH/nfl/undefined"), "a row with no members is left alone");
assert.deepEqual(
  directory.myLeagues().map((league) => league.code),
  [made.code],
  "and is off the list",
);

/* --- with no table at all ------------------------------------------------- */

reset(null);
directory.setMyName("Alone");

const local = await directory.createLeague({ name: "Just Me", kinds: ["nfl-win", "cfb-lose"] });
assert.equal(local.shared, false, "with no backend a league is made anyway");
assert.ok(isCode(local.code), "and still gets a code");
assert.deepEqual(local.kinds, ["nfl-win", "cfb-lose"], "with every pool asked for");
assert.deepEqual(
  directory.myLeagues().map((league) => league.name),
  ["Just Me"],
  "and is on this device's list",
);

// Its own code opens it; anyone else's cannot, and says why.
assert.equal((await directory.joinLeague(local.code)).code, local.code);
await assert.rejects(() => directory.joinLeague("BXQK7HRTM4WD"), /Sharing is off/);
await assert.rejects(() => directory.claimId("K7QM3WXP"), /Sharing is off/);

const offline = await directory.refreshMyLeagues();
assert.equal(offline.length, 1, "the list still lists it");
assert.equal(offline[0].missing, false, "and does not call it missing");

// Pools and leagues can be taken down here too, off the list alone.
await directory.removePool(local.code, "cfb-lose");
assert.deepEqual(directory.myLeagues()[0].kinds, ["nfl-win"], "a pool comes off the list");
await assert.rejects(() => directory.removePool(local.code, "nfl-win"), /last pool/);
// And added, with the board starting on this device.
const localGrown = await directory.addPool(local.code, "cfb-win");
assert.deepEqual(localGrown.kinds, ["nfl-win", "cfb-win"], "a pool can be added here too");
const localEntry = JSON.parse(storage.getItem(scopeFor(local.code, "cfb-win").storageKey));
assert.equal(localEntry.rules.objective, "win", "its board starts on this device");
assert.deepEqual(
  localEntry.members.map((member) => member.name),
  ["Alone"],
  "with the league's people in it",
);
await directory.deleteLeague(local.code);
assert.deepEqual(directory.myLeagues(), [], "and a league comes off it whole");
const aloneToo = await directory.createLeague({ name: "Alone Too", kinds: ["nfl-win"] });
assert.deepEqual(
  await directory.leaveLeague(aloneToo.code),
  { deleted: false, problem: null },
  "with no table there is nothing shared to delete",
);
assert.deepEqual(directory.myLeagues(), [], "and leaving still clears the list");

/* --- a device from before the rename keeps everything -------------------- */

// Every key the app has ever written starts with the current prefix, and the
// old prefix is not it: otherwise there would be nothing to bring across.
for (const key of Object.values(CONFIG.storage)) assert.ok(key.startsWith(STORAGE_PREFIX));
assert.ok(OLD_STORAGE_PREFIXES.length > 0 && !OLD_STORAGE_PREFIXES.includes(STORAGE_PREFIX));

storage.clear();
const [oldPrefix] = OLD_STORAGE_PREFIXES;
const oldKeys = {
  [`${oldPrefix}passcode`]: "digest-from-before",
  [`${oldPrefix}name`]: "Sam",
  [`${oldPrefix}who`]: "d-old12345",
  [`${oldPrefix}leagues/v1`]: JSON.stringify([{ code: "BXQK7HRTM4WD", kinds: ["nfl-win"] }]),
  [`${oldPrefix}entry/v2/BXQK7HRTM4WD/nfl-win`]: JSON.stringify({ picks: {} }),
};
for (const [key, value] of Object.entries(oldKeys)) storage.setItem(key, value);
storage.setItem(`${STORAGE_PREFIX}who`, "d-new67890");
storage.setItem("someone-else/setting", "left alone");

directory.adoptOldStorage();

assert.equal(storage.getItem(CONFIG.storage.passcode), "digest-from-before", "the door stays open");
assert.equal(directory.myName(), "Sam", "the name is still known");
assert.equal(storage.getItem(CONFIG.storage.who), "d-new67890", "a key the new name holds wins");
assert.equal(directory.myLeagues()[0]?.code, "BXQK7HRTM4WD", "the league list is intact");
assert.equal(
  storage.getItem(scopeFor("BXQK7HRTM4WD", "nfl-win").storageKey),
  JSON.stringify({ picks: {} }),
  "and so is the offline board",
);
assert.ok(
  !storage.keys().some((key) => key.startsWith(oldPrefix)),
  "nothing is left under the old name",
);
assert.equal(storage.getItem("someone-else/setting"), "left alone", "other keys are not touched");
directory.adoptOldStorage();
assert.equal(
  storage.getItem(CONFIG.storage.who),
  "d-new67890",
  "and running again changes nothing",
);
storage.clear();

/* --- codes are read as people type them ---------------------------------- */

assert.equal(normaliseCode(" bxqk-7hrt m4wd "), "BXQK7HRTM4WD");
assert.equal(formatCode("BXQK7HRTM4WD"), "BXQK-7HRT-M4WD");

// And a person's id: two groups of four, or a device id from before as it was.
assert.equal(normalisePersonId(" k7qm-3wxp "), "K7QM3WXP");
assert.equal(formatPersonId("K7QM3WXP"), "K7QM-3WXP");
assert.ok(isPersonId("k7qm 3wxp"), "eight letters typed any way is an id");
assert.ok(!isPersonId("K7QM-3WX"), "seven is not");
assert.equal(normalisePersonId(" D-New67890 "), "d-new67890", "an old device id keeps its shape");
assert.ok(isPersonId("d-new67890"), "and is still an id");
assert.equal(formatPersonId("d-new67890"), "d-new67890", "shown as it is stored");
assert.ok(POOL_KINDS["nfl-win"], "the registry the directory keys on is there");

console.log(
  "Directory OK: a league is made with a code, a row per pool and each pool's own rules with " +
    "the objective fixed, a code joins every pool of it and adds one member however often it " +
    "is used, a rename reaches this device's copies at once and every member row behind " +
    "them, leaving keeps the league and its other members, the last one out takes the " +
    "league's rows with them unless somebody joins in the same moment, two leagues never " +
    "share a board and nor do a league's pools, a pool can be added to a running league with its people in it and removed but never the last one, " +
    "a league can be deleted whole, a delete the table refused is reported rather than " +
    "believed, old rows and old lists read as the pools they were, a device from " +
    "before the rename keeps its code, name, leagues and boards, a person's id read off one " +
    "phone makes another phone that person with their name and leagues while an id nobody " +
    "has is refused, and a build with no backend still makes leagues that work.",
);
