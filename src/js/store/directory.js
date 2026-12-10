/**
 * The league directory: which leagues exist, and which of them this device is
 * in.
 *
 * Two halves, deliberately.
 *
 * The **shared** half is the `leagues` table in Supabase: one row per pool,
 * keyed by a league's code, the season the pool plays and what its picks have
 * to do. A league is every row that shares a code - one name, one set of
 * members, and a board for each pool it was made with, so an NFL winners pool,
 * an NFL losers pool and a college pool can go to the same people as one link.
 * Whether a pool is played for winners or for losers is fixed when it is made
 * (see POOL_KINDS in sports.js); which pools a league runs can grow and shrink
 * afterwards (addPool, removePool). Creating a league inserts a row per pool,
 * adding a pool one more; joining one reads them all by code. There are
 * no accounts, so the code is the credential - see supabase/schema.sql for
 * exactly what that does and does not protect. A person is an id the same
 * way (myId, claimId): minted on their first phone, and typed into their next
 * to be the same member there rather than a second one.
 *
 * The **local** half is the list of codes on this phone, with the name, the
 * kinds of pool and each pool's rules cached beside each. It is what the home
 * page draws before the network answers, and it is what "your leagues" means:
 * a league nobody on this device has joined is not lost, it is simply not
 * listed here, and pasting its code back in brings it back. Leaving a league
 * removes it from this list and takes this person out of the members; it never
 * deletes anyone else's league. The last person out is the exception: with
 * nobody left, their leave takes the league's rows down too, since a league
 * nobody is in is a board nobody can find.
 *
 * With no Supabase configured the shared half is absent: leagues still work,
 * but only on the phone that made them, and the home page says so.
 */

import { CONFIG, OLD_STORAGE_PREFIXES, STORAGE_PREFIX, scopeFor } from "../config.js";
import {
  newCode,
  normaliseCode,
  isCode,
  newPersonId,
  normalisePersonId,
  isPersonId,
} from "../core/code.js";
import { SPORTS, POOL_KINDS, KIND_IDS, kindId, normaliseKinds, kindsLabel } from "../sports.js";
import { mergeRules } from "../core/rules.js";
import { supabaseClient } from "./client.js";
import { rememberRow, forgetRows } from "./rows.js";
import { writeLocalEntry } from "./local.js";

export { sharingAvailable } from "./client.js";
export { knownRow } from "./rows.js";

/** The one client the app loads, shared with a league's own store. */
const supabase = supabaseClient;

/**
 * Every column, so a table from before `objective` was one still answers; what
 * is read off a row is decided in rowToPool.
 */
const COLUMNS = "*";

/* --- this device's list --------------------------------------------------- */

/**
 * @returns {Array<{code:string, name:string, kinds:string[],
 *   rules:Object<string,object>, joinedAt:string}>} In the order they were
 *   added, which is the order the home page shows them. `kinds` are kind ids
 *   from sports.js and `rules` is keyed by them.
 */
export function myLeagues() {
  try {
    const raw = localStorage.getItem(CONFIG.storage.leagues);
    const list = raw ? JSON.parse(raw) : [];
    return Array.isArray(list) ? list.filter((league) => isCode(league?.code)).map(fromCache) : [];
  } catch {
    return [];
  }
}

/**
 * A cached league in today's shape.
 *
 * Lists written before a league could hold more than one pool carry one
 * `sport` and one flat set of `rules`, whose objective says which way that
 * pool was played; a short-lived shape in between carried `sports` with rules
 * by season. Either is read as a league of those kinds and rewritten in the new
 * shape the next time anything about it is remembered.
 */
function fromCache(entry) {
  const { sport, sports, ...league } = entry;
  const rules = league.rules && typeof league.rules === "object" ? league.rules : {};
  let kinds;
  let byKind;
  if (Array.isArray(league.kinds)) {
    kinds = league.kinds;
    byKind = rules;
  } else if (Array.isArray(sports)) {
    kinds = sports.map((id) => kindId(id, rules[id]?.objective));
    byKind = Object.fromEntries(sports.map((id, index) => [kinds[index], rules[id]]));
  } else {
    const flat = "picksPerWeek" in rules || "objective" in rules ? rules : null;
    const kind = kindId(sport, flat?.objective);
    kinds = [kind];
    byKind = flat ? { [kind]: flat } : {};
  }
  const known = normaliseKinds(kinds);
  return {
    ...league,
    kinds: known.length ? known : [KIND_IDS[0]],
    people: peopleFromCache(league.people),
    rules: Object.fromEntries(
      Object.entries(byKind).filter(([id, value]) => id in POOL_KINDS && value),
    ),
  };
}

function writeMyLeagues(list) {
  try {
    localStorage.setItem(CONFIG.storage.leagues, JSON.stringify(list));
  } catch {
    /* private mode or a full quota: the list lives for this session only */
  }
}

/** Add or update one league in this device's list, keeping the order stable. */
function remember(league) {
  const list = myLeagues();
  const index = list.findIndex((entry) => entry.code === league.code);
  const known = list[index] ?? { joinedAt: new Date().toISOString() };
  const merged = {
    ...known,
    ...league,
    // Per pool, so what arrives about one does not drop what was known about
    // another.
    rules: { ...(known.rules ?? {}), ...(league.rules ?? {}) },
  };
  if (index >= 0) list[index] = merged;
  else list.push(merged);
  writeMyLeagues(list);
  return merged;
}

/**
 * Put this device's leagues in the order given - the order the home page shows
 * them in, set by carrying a card (ui/reorder.js). Only the order changes: a
 * code the list does not hold is ignored, and a league the codes leave out
 * keeps its place after the ones they name. Nobody else's list moves.
 *
 * @param {string[]} codes
 * @returns {string[]} The codes in the order now kept.
 */
export function reorderMyLeagues(codes) {
  const list = myLeagues();
  const rank = new Map(codes.map((code, index) => [normaliseCode(code), index]));
  const ordered = list
    .map((league, index) => ({ league, index }))
    .sort(
      (a, b) =>
        (rank.get(a.league.code) ?? codes.length + a.index) -
        (rank.get(b.league.code) ?? codes.length + b.index),
    )
    .map(({ league }) => league);
  writeMyLeagues(ordered);
  return ordered.map((league) => league.code);
}

/**
 * Any list of leagues, in this device's order: what a refresh that set out
 * before a card was moved hands back is put in the order kept since.
 *
 * @template {{code:string}} T
 * @param {T[]} leagues
 * @returns {T[]}
 */
export function inMyOrder(leagues) {
  const rank = new Map(myLeagues().map((league, index) => [league.code, index]));
  return leagues
    .map((league, index) => ({ league, index }))
    .sort(
      (a, b) =>
        (rank.get(a.league.code) ?? Infinity) - (rank.get(b.league.code) ?? Infinity) ||
        a.index - b.index,
    )
    .map(({ league }) => league);
}

/** Take a league off this device's list. The league itself stays where it is. */
function forget(code) {
  writeMyLeagues(myLeagues().filter((league) => league.code !== normaliseCode(code)));
}

/* --- the app's old names -------------------------------------------------- */

/**
 * Bring across whatever this device kept under one of the app's earlier names
 * (OLD_STORAGE_PREFIXES in config.js): the access code, the name, the device
 * id, the league list and every offline board move to the same key under the
 * current prefix, and the old copies go. A key the new name already holds is
 * kept as it is. Called once, first thing at launch, before anything reads
 * storage; a device with nothing to move pays for the scan and no more.
 */
export function adoptOldStorage() {
  try {
    const moves = [];
    for (let i = 0; i < localStorage.length; i += 1) {
      const key = localStorage.key(i);
      const old = OLD_STORAGE_PREFIXES.find((prefix) => key?.startsWith(prefix));
      if (old) moves.push([key, `${STORAGE_PREFIX}${key.slice(old.length)}`]);
    }
    for (const [from, to] of moves) {
      const value = localStorage.getItem(from);
      if (value !== null && localStorage.getItem(to) === null) localStorage.setItem(to, value);
      localStorage.removeItem(from);
    }
  } catch {
    /* private mode or blocked storage: nothing was kept, so there is nothing to move */
  }
}

/* --- identity ------------------------------------------------------------- */

/** This person's name, or "" until they have given one. */
export function myName() {
  try {
    return localStorage.getItem(CONFIG.storage.name) ?? "";
  } catch {
    return "";
  }
}

/**
 * @returns {string} The name as it was stored - trimmed and cut to length - so
 *   a caller writing it anywhere else writes the same one.
 */
export function setMyName(name) {
  const clean = name.trim().slice(0, 40);
  try {
    localStorage.setItem(CONFIG.storage.name, clean);
  } catch {
    /* nothing to do: the name is asked for again next launch */
  }
  return clean;
}

/**
 * Say what this person is called, everywhere they are named.
 *
 * A name is not a setting on a device: it is how everyone else in a league
 * knows whose picks are whose, and it is stored on each pool's row alongside
 * them. Changing it used to write the device's own copy and stop there, so the
 * person's name changed in the header and nowhere else - the roster under the
 * info button still had the old one, on this phone and on everybody else's,
 * for good. Nothing ever wrote the member row again.
 *
 * Two halves, deliberately. The device's copies - the name itself, and the
 * cached people on every league it is in - are written BEFORE this returns, so
 * a caller can repaint on the very next line and the panel is already right.
 * The shared rows are a round trip per pool and follow behind, best effort,
 * because a name that did not reach the database is worth less than a board
 * that did not open (see writeMyMembership).
 *
 * @param {string} typed
 * @returns {Promise<void>} The shared rows, for a caller that wants to know
 *   when the others can see it. Nothing here throws.
 */
export function renameMe(typed) {
  const name = setMyName(typed);
  const id = myId();

  for (const league of myLeagues()) {
    if (!league.people.some((person) => person.id === id)) continue;
    remember({
      ...league,
      people: league.people.map((person) => (person.id === id ? { ...person, name } : person)),
    });
  }

  return shareMyName();
}

/** The second half of a rename: this device's member row on every pool it is in. */
async function shareMyName() {
  try {
    const client = await supabase();
    if (!client) return;
    await Promise.all(
      myLeagues().map((league) => writeMyMembership(client, league.code, league.kinds)),
    );
  } catch {
    /* the name is on this device either way, and the next join writes it out */
  }
}

/**
 * Whether this device has given the app's access code - this one, by its
 * digest, so a changed code asks again (core/passcode.js).
 */
export function accessGranted(digest) {
  try {
    return Boolean(digest) && localStorage.getItem(CONFIG.storage.passcode) === digest;
  } catch {
    return false;
  }
}

/** Remember that it has. What is kept is the digest, never the code. */
export function grantAccess(digest) {
  try {
    localStorage.setItem(CONFIG.storage.passcode, digest);
  } catch {
    /* private mode or a full quota: the code is asked for again next launch */
  }
}

/**
 * This person's id, saved against every lock and pick and used to tell one
 * member from another. Minted at random on the first phone a person uses
 * (core/code.js newPersonId) and claimable on the next (claimId below), which
 * is the most an app with no accounts can offer: nothing is verified, and the
 * id is as much of a secret as a name is.
 */
export function myId() {
  try {
    const stored = localStorage.getItem(CONFIG.storage.who);
    if (stored) return stored;
    const id = newPersonId();
    localStorage.setItem(CONFIG.storage.who, id);
    return id;
  } catch {
    return "d-anon";
  }
}

/**
 * Become a person this app already knows: the one whose id was read off
 * another phone.
 *
 * Every pool's row carries its members, so the leagues a person is in are
 * the rows whose members carry the id - one containment query, with no
 * accounts table to ask. Those leagues go on this device's list, the id and
 * the name the member rows give become this device's, and from here on a
 * lock made on this phone is theirs and a join adds nobody: the same person
 * on two phones, rather than two members with one name.
 *
 * An id no league knows is refused rather than adopted. Nothing is lost
 * either way - a phone with no leagues had nothing to bring - and the one
 * thing this exists to stop is a mistyped id quietly making a second person.
 *
 * A device that was already somebody - two phones that each minted their
 * own id before either was typed into the other - is folded into the id
 * typed: the person this phone used to be leaves every league on its list.
 * Where the id typed is in that league too, that only takes the duplicate
 * out of its members, since the picks are the league's and not the member's.
 * Where it is not, the league goes off this phone, and when this phone's
 * person was the last one in it, the league goes altogether (leaveLeague).
 * previewClaim says which leagues those are, so the page can ask first.
 *
 * @param {string} typed Anything a person might type or paste.
 * @returns {Promise<{id:string, name:string, leagues:Array<object>,
 *   left:Array<{code:string, name:string, deleted:boolean,
 *   problem:string|null}>}>} `name` is "" when the member rows carry none;
 *   `leagues` as myLeagues lists them; `left` the leagues this phone's old
 *   person is no longer in.
 * @throws When the id is not an id, when sharing is off, when the lookup
 *   fails, when no league has a member with it, or when it is this phone's.
 */
export async function claimId(typed) {
  const { client, id, name, leagues, mine } = await lookUpPerson(typed);

  // Out as the old person first, while myId still says who that is - from
  // every league the table has them in, not only the ones this phone lists,
  // so the old id is gone from the database rather than from this phone.
  const old = myId();
  const theirs = new Set(leagues.map((league) => league.code));
  const left = [];
  for (const league of mine) {
    if (theirs.has(league.code)) {
      await dropMember(client, league.code, league.kinds, old, id);
    } else {
      const { deleted, problem } = await leaveLeague(league.code);
      left.push({ code: league.code, name: league.name, deleted, problem });
    }
  }

  try {
    localStorage.setItem(CONFIG.storage.who, id);
  } catch {
    /* private mode or a full quota: the id holds for this session only */
  }
  if (name) setMyName(name);
  const known = leagues.map((league) => remember(summary(league)));
  return { id, name: myName(), leagues: known, left };
}

/**
 * What claimId would leave behind, asked before it acts: the leagues this
 * phone's person is in that the id typed is not, each with whether this
 * phone's person is the only one in it - the last one out, whose leave
 * deletes it. The rows decide when it happens.
 *
 * @param {string} typed
 * @returns {Promise<{id:string, leaving:Array<{code:string, name:string,
 *   alone:boolean}>}>}
 * @throws As claimId does, and nothing is written.
 */
export async function previewClaim(typed) {
  const { id, leagues, mine } = await lookUpPerson(typed);
  const theirs = new Set(leagues.map((league) => league.code));
  const old = myId();
  const leaving = mine
    .filter((league) => !theirs.has(league.code))
    .map((league) => ({
      code: league.code,
      name: league.name,
      alone: league.people.length > 0 && league.people.every((member) => member.id === old),
    }));
  return { id, leaving };
}

/**
 * The person an id names, as the shared rows know them: every league they are
 * in and the name their newest member row carries. And `mine`, the leagues
 * this phone's own person is in: every row whose members carry this phone's
 * id, fresh, and after them whatever else this phone lists - a league whose
 * rows no longer answer is still left, off this phone. Writes nothing.
 */
async function lookUpPerson(typed) {
  const id = normalisePersonId(typed);
  if (!isPersonId(id)) {
    throw new Error("That is not an ID. It is eight characters, like K7QM-3WXP.");
  }
  if (id === myId()) {
    throw new Error("That is already this phone's ID.");
  }

  const client = await supabase();
  if (!client) {
    throw new Error("Sharing is off in this build, so there is nothing to bring across.");
  }

  const { data, error } = await client
    .from(CONFIG.supabase.table)
    .select(COLUMNS)
    .contains("entry", { members: [{ id }] });
  if (error) throw new Error(`Could not look up that ID: ${explain(error)}`);

  const leagues = groupPools(data);
  if (leagues.length === 0) {
    throw new Error("No league has anyone with that ID. Check it on the other phone.");
  }

  // What that person is called, as their newest member row has it.
  const name =
    leagues
      .flatMap((league) => league.kinds.flatMap((kind) => membersOf(league.pools[kind])))
      .filter((member) => member?.id === id && typeof member.name === "string")
      .map(person)
      .filter((member) => member.name)
      .sort((a, b) => b.joinedAt.localeCompare(a.joinedAt))[0]?.name ?? "";

  const old = myId();
  const { data: ours, error: oursError } = await client
    .from(CONFIG.supabase.table)
    .select(COLUMNS)
    .contains("entry", { members: [{ id: old }] });
  if (oursError) throw new Error(`Could not look up this phone's ID: ${explain(oursError)}`);
  const found = groupPools(ours).map(summary);
  const listed = new Set(found.map((league) => league.code));
  const mine = [...found, ...myLeagues().filter((league) => !listed.has(league.code))];

  return { client, id, name, leagues, mine };
}

/**
 * One member out of a league's pools, and nothing else: no delete, and the
 * league stays on this phone. For a person folded into another who is in the
 * same league (claimId), whose locks become that other person's too, so the
 * old id is left nowhere in the row. Best effort, like every members write.
 */
async function dropMember(client, code, kinds, id, into) {
  await Promise.all(
    kinds.map(async (kind) => {
      try {
        await patchPoolEntry(client, code, kind, (entry) => {
          const members = Array.isArray(entry.members) ? entry.members : [];
          const picks = entry.picks && typeof entry.picks === "object" ? entry.picks : {};
          const signed = Object.values(picks).some((pick) => pick?.by === id);
          if (!signed && !members.some((member) => member.id === id)) return null;
          return {
            ...entry,
            members: members.filter((member) => member.id !== id),
            picks: Object.fromEntries(
              Object.entries(picks).map(([key, pick]) => [
                key,
                pick?.by === id ? { ...pick, by: into } : pick,
              ]),
            ),
          };
        });
      } catch {
        /* a stale member row is a name too many in the roster, nothing worse */
      }
    }),
  );
}

/* --- the shared half ------------------------------------------------------ */

/**
 * One pool, as its row is read back. A row from before `objective` was a
 * column carries it inside the board's rules, so it is read from there.
 */
function rowToPool(row) {
  const entry = row.entry ?? { picks: {}, swaps: {} };
  return {
    code: row.code,
    name: row.name,
    kind: kindId(row.sport, row.objective ?? entry.rules?.objective),
    entry,
    createdAt: row.created_at ?? null,
    updatedAt: row.updated_at ?? null,
  };
}

/**
 * The rules a pool is running, for the home page's one-line summary: what is
 * stored, over what its kind starts a pool with, through the same clamps the
 * board applies (see core/rules.js). The objective is the kind's, whatever the
 * stored rules say: it was fixed when the league was made.
 */
function poolRules(pool) {
  const kind = POOL_KINDS[pool.kind];
  return { ...mergeRules(kind.rules, pool.entry?.rules), objective: kind.objective };
}

function membersOf(pool) {
  return Array.isArray(pool?.entry?.members) ? pool.entry.members : [];
}

/**
 * Rows into leagues: every row with one code is one league, its pools in the
 * registry's order. A row whose season the repo no longer carries is left out,
 * since there is nothing to draw its board from.
 *
 * @returns {Array<{code:string, name:string, kinds:string[],
 *   pools:Object<string,object>}>}
 */
function groupPools(rows) {
  const leagues = new Map();
  for (const row of rows ?? []) {
    if (!(row?.sport in SPORTS)) continue;
    const pool = rowToPool(row);
    // The whole row was read; the board it holds is kept for the store to open
    // on (store/rows.js), rather than being read again a moment later.
    rememberRow(pool.code, pool.kind, { entry: pool.entry, version: pool.updatedAt });
    const league = leagues.get(pool.code) ?? { code: pool.code, name: pool.name, pools: {} };
    league.pools[pool.kind] = pool;
    leagues.set(pool.code, league);
  }
  return [...leagues.values()].map((league) => ({
    ...league,
    kinds: normaliseKinds(Object.keys(league.pools)),
  }));
}

/** A league as the rest of the app holds it: no boards, the rules by kind. */
function summary(league) {
  return {
    code: league.code,
    name: league.name,
    kinds: league.kinds,
    people: peopleOf(league),
    rules: Object.fromEntries(league.kinds.map((kind) => [kind, poolRules(league.pools[kind])])),
  };
}

/**
 * Everyone in a league, once each, oldest member first.
 *
 * A league's members are written to every one of its pools, so any single pool
 * would usually answer this. The union, because a join that reached one pool
 * and not another would otherwise leave somebody out of the list of who is
 * here - and a person reads that list to check they are in the right league
 * with the right people, which is exactly the moment a missing name matters.
 *
 * The id is what makes two entries the same person; the name is only what they
 * are called. Kept because it is what the home card and the topline show, and
 * because a device offline still has it from the last time it looked.
 */
function peopleOf(league) {
  const seen = new Map();
  for (const kind of league.kinds) {
    for (const member of membersOf(league.pools[kind])) {
      if (!member?.id || seen.has(member.id)) continue;
      seen.set(member.id, person(member));
    }
  }
  return [...seen.values()].sort((a, b) => a.joinedAt.localeCompare(b.joinedAt));
}

/** One member, as little of them as the app has any use for. */
function person(member) {
  return {
    id: String(member.id),
    name: typeof member.name === "string" ? member.name.trim().slice(0, 60) : "",
    joinedAt: typeof member.joinedAt === "string" ? member.joinedAt : "",
  };
}

/**
 * A cached league's people, back from storage. Anything that is not a list of
 * members reads as nobody, which the card and the bar both treat as a league
 * of one - the same as a device that has never managed to look.
 */
function peopleFromCache(value) {
  if (!Array.isArray(value)) return [];
  return value.filter((member) => member && typeof member === "object" && member.id).map(person);
}

/** How many people a league has. */
function memberCount(league) {
  return Math.max(1, peopleOf(league).length);
}

/** Narrow a query to one pool's row. */
function onPool(query, code, kind) {
  const { sport, objective } = POOL_KINDS[kind];
  return query.eq("code", code).eq("sport", sport).eq("objective", objective);
}

/** How many times a patch re-reads the row and tries again. */
const PATCH_ATTEMPTS = 3;

/**
 * Change one pool's entry without overwriting anything else in it.
 *
 * A pool's whole shared state is one JSON document, so writing the members
 * means writing the picks and the rules back too - and a copy of them fetched
 * a moment ago is a copy that can already be wrong. Somebody joining a league
 * while somebody else locks their week 1 pick from the board should not undo
 * that lock, and with an unconditional write of the whole document that is
 * exactly what happened.
 *
 * So the write carries the version it read as a filter and the database decides
 * whether it still applies. Nothing matched means the row moved: it is read
 * again and the change re-applied to what is actually there. Bounded, and
 * false rather than a throw when it runs out - every caller here is best
 * effort, because being in the members list is not what lets anyone open a
 * board.
 *
 * @param {object} client
 * @param {string} code
 * @param {string} kind
 * @param {(entry:object) => object|null} change The entry as the row holds it
 *   in, what it should hold out - or null for "nothing to do".
 * @param {{entry:object, version:string|null}|null} [known] The row as the
 *   caller already read it, to save the first query.
 * @returns {Promise<{version:string|null}|null>} The row's version with the
 *   change in it - the one it was read at, when there was nothing to change -
 *   or null when the change could not be made.
 */
async function patchPoolEntry(client, code, kind, change, known = null) {
  const table = CONFIG.supabase.table;
  let current = known;

  for (let attempt = 1; attempt <= PATCH_ATTEMPTS; attempt += 1) {
    if (!current) {
      const { data, error } = await onPool(
        client.from(table).select(COLUMNS),
        code,
        kind,
      ).maybeSingle();
      if (error || !data) return null;
      current = { entry: data.entry ?? { picks: {}, swaps: {} }, version: data.updated_at ?? null };
    }

    const next = change(current.entry);
    if (!next) return { version: current.version };

    let write = onPool(
      client.from(table).update({ entry: next, updated_at: new Date().toISOString() }),
      code,
      kind,
    );
    // A row with no version to compare against - which the schema does not
    // produce, but a table from before it did could - is written as it always
    // was rather than never being written at all.
    if (current.version) write = write.eq("updated_at", current.version);
    const { data, error } = await write.select("updated_at");
    if (error) return null;
    if (data?.length) return { version: data[0].updated_at ?? null };

    // Somebody got there first. Read what they left and re-apply.
    current = null;
  }
  return null;
}

/**
 * A database error, in words the person at the form can act on.
 *
 * The API refusing a column it does not know - "could not find the 'objective'
 * column in the schema cache", or Postgres's own "does not exist" - means
 * supabase/schema.sql has not been run against this project since the app
 * started asking for it. That is a thing the league's owner can fix, and the
 * raw message does not say so.
 */
function explain(error) {
  const message = error?.message ?? String(error);
  // "permission denied for table leagues" is the same thing said by the grant
  // rather than by the schema cache: the role the publishable key carries has
  // not been given the right this statement needs, which is a project that has
  // not run the file since that grant was written into it. It used to fall
  // through to the line below and reach the page as the raw sentence Postgres
  // wrote, which names the table and the failure and nothing anyone can do.
  if (/schema cache|does not exist|permission denied/i.test(message)) {
    return `the database is behind this version of the app. ${RUN_SCHEMA}`;
  }
  return message;
}

/** What to do about a database this version of the app has got ahead of. */
const RUN_SCHEMA = "Run supabase/schema.sql in the Supabase SQL editor, then try again.";

/**
 * Delete rows, and make sure they went.
 *
 * A table whose policies do not allow a delete refuses it silently: no error,
 * no rows, and the rows still there - which is what this app meets on a
 * project that has not run supabase/schema.sql since the file grew its delete
 * policy. A delete that reported nothing used to be taken for one that worked,
 * and the row it was meant to take stayed in the table under a code this
 * device had forgotten. So the delete asks for the rows it took, and when it
 * took none looks again: rows still there mean it was refused, and that is
 * said in words the person at the sheet can act on; none there means they
 * were already gone, which is what was wanted.
 *
 * @param {object} client
 * @param {(query:object) => object} narrow The filters that pick the rows,
 *   applied to the delete and then to the look.
 * @returns {Promise<number>} How many rows went.
 * @throws When the rows are still there.
 */
async function deleteRows(client, narrow) {
  const table = CONFIG.supabase.table;
  const { data, error } = await narrow(client.from(table).delete()).select("code");
  if (error) throw new Error(explain(error));
  if (data?.length) return data.length;

  const { data: kept, error: lookup } = await narrow(client.from(table).select("code"));
  if (lookup) throw new Error(explain(lookup));
  if (kept?.length) {
    throw new Error(
      `the database kept it, which means it is behind this version of the app. ${RUN_SCHEMA}`,
    );
  }
  return 0;
}

/** Every pool under a code, as one league, or null when the code names none. */
async function fetchLeague(client, code) {
  const { data, error } = await client.from(CONFIG.supabase.table).select(COLUMNS).eq("code", code);
  if (error) throw new Error(`Could not look up that code: ${explain(error)}`);
  return groupPools(data)[0] ?? null;
}

/**
 * Create a league and join it.
 *
 * One row per kind of pool chosen, all under one code, so the one link brings
 * the people it is sent to into every board the league has. Whether each
 * pool's picks win or lose is decided here and nowhere else. The code is
 * generated here rather than by the database, so the link can be shown the
 * instant the sheet is submitted and a device with no backend gets the same
 * shape of league as one with it.
 *
 * @param {{name:string, kinds:string[], rules?:Object<string,object>}} args
 *   `rules` may carry overrides by kind; each pool's are laid over its own
 *   defaults, all but the objective, which is the kind's.
 * @returns {Promise<{code:string, name:string, kinds:string[],
 *   rules:Object<string,object>, shared:boolean}>}
 * @throws When no usable kind was chosen, or the rows could not be written.
 */
export async function createLeague({ name, kinds, rules = null }) {
  const chosen = normaliseKinds(kinds);
  if (chosen.length === 0) throw new Error("Tick at least one pool for the league to run.");
  const label = (name ?? "").trim().slice(0, 60) || `${kindsLabel(chosen)} pool`;
  const code = newCode();
  const me = { id: myId(), name: myName(), joinedAt: new Date().toISOString() };
  // Clamped before it is stored, not just before it is read: a rule set that
  // reaches the row is one every member will run on (see core/rules.js).
  const rows = chosen.map((id) => {
    const kind = POOL_KINDS[id];
    return {
      code,
      name: label,
      sport: kind.sport,
      objective: kind.objective,
      entry: {
        picks: {},
        swaps: {},
        rules: { ...mergeRules(kind.rules, rules?.[id]), objective: kind.objective },
        members: [me],
      },
    };
  });

  const client = await supabase();
  if (client) {
    const { error } = await client.from(CONFIG.supabase.table).insert(rows);
    if (error) throw new Error(`Could not create the league: ${explain(error)}`);
  } else {
    // No table to write the rows to, so each pool's board starts on this
    // device instead - with the rules it was made with, not the defaults.
    chosen.forEach((id, index) => writeLocalEntry(code, id, rows[index].entry));
  }

  const league = summary(groupPools(rows)[0]);
  remember(league);
  return { ...league, shared: Boolean(client) };
}

/**
 * Join a league by its code, and put this person in its members.
 *
 * @param {string} typed Anything a person or a link might carry.
 * @returns {Promise<{code:string, name:string, kinds:string[]}>}
 * @throws When the code is not a code, or names no league this build can see.
 */
export async function joinLeague(typed) {
  const code = normaliseCode(typed);
  if (!isCode(code)) throw new Error("That is not a league code.");

  const client = await supabase();
  if (!client) {
    // No backend to look it up in. A league made on this device is already in
    // the list, so the only codes that land here are other people's.
    const known = myLeagues().find((league) => league.code === code);
    if (known) return known;
    throw new Error("Sharing is off in this build, so there is no league to join.");
  }

  const league = await fetchLeague(client, code);
  if (!league) throw new Error("No league has that code.");

  await addMember(client, league);
  const known = summary(league);
  remember(known);
  return known;
}

/**
 * Put this device in a league's members, on every one of its pools, if it is
 * not already. The rows the caller has already read are handed on, so a join
 * does not re-read what it fetched a moment ago.
 */
async function addMember(client, league) {
  await writeMyMembership(client, league.code, league.kinds, (kind) => ({
    entry: league.pools[kind].entry,
    version: league.pools[kind].updatedAt,
  }));
}

/**
 * This device's member row on every one of a league's pools, as it should be:
 * added where it is missing, renamed where the name has moved on, and left
 * alone - no write at all - where it is already right.
 *
 * One function for both the ways a name reaches a row, joining and renaming,
 * because they are the same write and a second copy of it is how the two came
 * to disagree in the first place: joining wrote the name and renaming did not.
 *
 * Best effort: the members list is who is here, not who may write, so failing
 * to write it must never stop a board opening. Each write is applied to that
 * row's own entry, over the version it was read at, so it cannot roll back a
 * pick someone made a moment ago (see patchPoolEntry).
 *
 * @param {object} client
 * @param {string} code
 * @param {string[]} kinds
 * @param {(kind:string) => {entry:object, version:string|null}|null} [known]
 *   The row as the caller already holds it, to save the first read.
 */
async function writeMyMembership(client, code, kinds, known = () => null) {
  const id = myId();
  const name = myName();
  await Promise.all(
    kinds.map(async (kind) => {
      try {
        await patchPoolEntry(
          client,
          code,
          kind,
          (entry) => {
            const members = Array.isArray(entry.members) ? entry.members : [];
            const mine = members.find((member) => member.id === id);
            if (mine && mine.name === name) return null;
            return {
              ...entry,
              members: mine
                ? members.map((member) => (member.id === id ? { ...member, name } : member))
                : [...members, { id, name, joinedAt: new Date().toISOString() }],
            };
          },
          known(kind),
        );
      } catch {
        /* the board opens either way */
      }
    }),
  );
}

/**
 * The leagues on this device, with their shared name, pools and rules
 * refreshed.
 *
 * The cached copy is what the home page draws first, so this is an update
 * rather than a load: a code that no longer names a league is marked `missing`
 * instead of vanishing, because a league that failed to load and a league that
 * was deleted look the same from here and only one of them is worth removing
 * someone's list over.
 *
 * @returns {Promise<Array<{code:string, name:string, kinds:string[],
 *   rules:Object<string,object>, members:number, missing:boolean}>>}
 */
export async function refreshMyLeagues() {
  const mine = myLeagues();
  if (mine.length === 0) return [];

  const offline = () =>
    mine.map((league) => ({
      ...league,
      members: Math.max(1, league.people.length),
      missing: false,
    }));
  const client = await supabase();
  if (!client) return offline();

  const { data, error } = await client
    .from(CONFIG.supabase.table)
    .select(COLUMNS)
    .in(
      "code",
      mine.map((league) => league.code),
    );
  if (error) return offline();

  const found = new Map(groupPools(data).map((league) => [league.code, league]));
  return mine.map((league) => {
    const fresh = found.get(league.code);
    if (!fresh) return { ...league, members: Math.max(1, league.people.length), missing: true };
    return { ...remember(summary(fresh)), members: memberCount(fresh), missing: false };
  });
}

/**
 * One league by code, from the shared rows where there are any and the
 * device's cached list otherwise. What app.js opens a board from.
 *
 * @returns {Promise<{code:string, name:string, kinds:string[]}|null>}
 */
export async function leagueByCode(code) {
  const clean = normaliseCode(code);
  const client = await supabase();

  if (client) {
    try {
      const league = await fetchLeague(client, clean);
      if (league) {
        const known = summary(league);
        remember(known);
        return known;
      }
    } catch {
      /* the cached copy is the next best answer */
    }
  }

  return myLeagues().find((league) => league.code === clean) ?? null;
}

/**
 * Rename a league, for everyone in it. The name sits on every one of the
 * league's rows, and the update by code reaches them all.
 *
 * @returns {Promise<string>} The name that was actually stored.
 */
export async function renameLeague(code, name) {
  const clean = normaliseCode(code);
  const label = (name ?? "").trim().slice(0, 60);
  if (!label) throw new Error("A league needs a name.");

  const client = await supabase();
  if (client) {
    const { error } = await client
      .from(CONFIG.supabase.table)
      .update({ name: label, updated_at: new Date().toISOString() })
      .eq("code", clean);
    if (error) throw new Error(`Could not rename the league: ${explain(error)}`);
  }

  remember({ code: clean, name: label });
  return label;
}

/**
 * Leave a league: off this device's list, and out of the members on every one
 * of its pools.
 *
 * Whoever is left keeps the league. With one shared board per pool, deleting
 * it would take their season with it, and that is not a thing one member
 * should be able to do from a phone. When nobody is left - this was the last
 * person in it - there is no season to keep, and the rows go too, rather than
 * sitting in the table under a code nobody holds. Only a leave that found this
 * person in the members, and nobody else, takes that step: a row that never
 * listed anyone says nothing about who is using it. And each row goes over the
 * version this leave wrote it at, so somebody joining in the same moment keeps
 * their league (the guard patchPoolEntry puts on a write, put on the delete).
 *
 * The shared half is best effort, as it always was: this device's list is the
 * part that matters, and it is cleared whatever the table said. What the table
 * said comes back, for the home page to pass on.
 *
 * @returns {Promise<{deleted:boolean, problem:string|null}>} Whether the league
 *   went with this person, and - when it should have and did not - why.
 */
export async function leaveLeague(code) {
  const clean = normaliseCode(code);
  const client = await supabase();
  let deleted = false;
  let problem = null;

  if (client) {
    try {
      const league = await fetchLeague(client, clean);
      const me = myId();
      // Everyone but this person, seen on any pool at any attempt: a league is
      // only empty when nobody else was ever there to see.
      const others = new Set();
      let wasIn = false;
      const versions = {};
      for (const kind of league?.kinds ?? []) {
        const pool = league.pools[kind];
        // Over the version the row was read at, so leaving cannot take
        // somebody else's lock out with it (see patchPoolEntry).
        const written = await patchPoolEntry(
          client,
          clean,
          kind,
          (entry) => {
            const members = Array.isArray(entry.members) ? entry.members : [];
            for (const member of members) {
              if (member.id !== me) others.add(member.id);
            }
            if (!members.some((member) => member.id === me)) return null;
            wasIn = true;
            return { ...entry, members: members.filter((member) => member.id !== me) };
          },
          { entry: pool.entry, version: pool.updatedAt },
        );
        if (written) versions[kind] = written.version;
      }

      const empty =
        league && wasIn && others.size === 0 && league.kinds.every((kind) => kind in versions);
      if (empty) {
        try {
          const gone = await Promise.all(
            league.kinds.map((kind) =>
              deleteRows(client, (query) => {
                const row = onPool(query, clean, kind);
                return versions[kind] ? row.eq("updated_at", versions[kind]) : row;
              }),
            ),
          );
          deleted = gone.every((count) => count > 0);
        } catch (error) {
          problem = error.message;
        }
      }
    } catch {
      /* leaving this device's list is the part that matters */
    }
  }

  forget(clean);
  forgetBoards(clean, KIND_IDS, { everything: true });
  return { deleted, problem };
}

/**
 * Delete a league, for everyone in it: every pool's row, and this device's
 * copies. The settings sheet asks twice before it gets here. Anyone holding
 * the code can do this, which is the same trust the code already carries - see
 * supabase/schema.sql. The rows are checked gone, not assumed (deleteRows).
 */
export async function deleteLeague(code) {
  const clean = normaliseCode(code);
  const client = await supabase();
  if (client) {
    try {
      await deleteRows(client, (query) => query.eq("code", clean));
    } catch (error) {
      throw new Error(`Could not delete the league: ${error.message}`);
    }
  }
  forget(clean);
  forgetBoards(clean, KIND_IDS, { everything: true });
}

/**
 * Add a pool to a league that is already running - a college pool beside the
 * NFL one, say - for everyone in it: one more row under the league's code.
 *
 * Everyone already in the league is in the new pool from the start, so it is
 * on their phones the next time they look and nobody has to join again. The
 * board starts clean, on its kind's rules with `rules` laid over them, and
 * played the way its kind is, whatever `rules` says - as createLeague does.
 *
 * @param {string} code
 * @param {string} kind A kind id from sports.js.
 * @param {object|null} [rules] Overrides for the new pool's rules.
 * @returns {Promise<{code:string, name:string, kinds:string[],
 *   rules:Object<string,object>}>} The league with the pool in it, as myLeagues
 *   lists it.
 * @throws When the kind is not one, the league is not found, it already runs
 *   that pool, or the row could not be written.
 */
export async function addPool(code, kind, rules = null) {
  const clean = normaliseCode(code);
  const pool = POOL_KINDS[kind];
  if (!pool) throw new Error("That is not a kind of pool.");

  const client = await supabase();
  const shared = client ? await fetchLeague(client, clean) : null;
  const league = shared
    ? summary(shared)
    : client
      ? null
      : (myLeagues().find((each) => each.code === clean) ?? null);
  if (!league) throw new Error("No league has that code.");
  const already = `${league.name} already runs ${pool.label}.`;
  if (league.kinds.includes(kind)) throw new Error(already);

  const me = myId();
  const people = league.people.some((member) => member.id === me)
    ? league.people
    : [...league.people, { id: me, name: myName(), joinedAt: new Date().toISOString() }];
  const row = {
    code: clean,
    name: league.name,
    sport: pool.sport,
    objective: pool.objective,
    entry: {
      picks: {},
      swaps: {},
      rules: { ...mergeRules(pool.rules, rules), objective: pool.objective },
      members: people,
    },
  };

  if (client) {
    const { error } = await client.from(CONFIG.supabase.table).insert(row);
    // Somebody else added the same pool between the read and the write.
    if (error?.code === "23505" || /duplicate key/i.test(error?.message ?? "")) {
      throw new Error(already);
    }
    if (error) throw new Error(`Could not add the pool: ${explain(error)}`);
    // The row as written, for the board about to open on it (store/rows.js).
    rememberRow(clean, kind, { entry: row.entry, version: null });
  } else {
    writeLocalEntry(clean, kind, row.entry);
  }

  return remember({
    ...league,
    kinds: normaliseKinds([...league.kinds, kind]),
    rules: { ...league.rules, [kind]: poolRules(rowToPool(row)) },
  });
}

/**
 * Take one pool out of a league, for everyone in it: its row, its picks, and
 * this device's copy of its board. Never the last one - a league with no pool
 * is nothing to open, and taking a league down is deleteLeague's job.
 */
export async function removePool(code, kind) {
  const clean = normaliseCode(code);
  if (!(kind in POOL_KINDS)) throw new Error("That is not one of the league's pools.");

  const client = await supabase();
  const cached = myLeagues().find((league) => league.code === clean);
  const kinds = client ? ((await fetchLeague(client, clean))?.kinds ?? []) : (cached?.kinds ?? []);
  if (!kinds.includes(kind)) throw new Error("That pool is not in this league.");
  if (kinds.length <= 1)
    throw new Error("A league keeps its last pool. Delete the league instead.");

  if (client) {
    try {
      await deleteRows(client, (query) => onPool(query, clean, kind));
    } catch (error) {
      throw new Error(`Could not remove the pool: ${error.message}`);
    }
  }

  if (cached) {
    const rules = { ...cached.rules };
    delete rules[kind];
    writeMyLeagues(
      myLeagues().map((league) =>
        league.code === clean
          ? { ...league, kinds: league.kinds.filter((id) => id !== kind), rules }
          : league,
      ),
    );
  }
  forgetBoards(clean, [kind]);
}

/**
 * This device's offline copies of a league's boards, gone: the given kinds,
 * and - when the whole league is going - the one key a league kept before it
 * could hold more than one pool.
 */
function forgetBoards(code, kinds, { everything = false } = {}) {
  forgetRows(code, everything ? null : kinds);
  const keys = kinds.map((kind) => scopeFor(code, kind).storageKey);
  if (everything) keys.push(scopeFor(code, KIND_IDS[0]).legacyStorageKey);
  for (const key of keys) {
    try {
      localStorage.removeItem(key);
    } catch {
      /* nothing to clean up */
    }
  }
}
