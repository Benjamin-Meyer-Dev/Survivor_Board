/**
 * A league's own sheet: its name, its code, and the rules it runs on.
 *
 * The gear beside the league picker opens a modal `<dialog>` holding
 * everything about a league that is not a pick. The code and the link to join
 * by are at the top, because handing those out is the most common reason to
 * open it, and the name is edited in place there; taking a pool or the league
 * down sits with them, since it is about the league itself rather than about
 * how it is played. Those stay put. Under them everything scrolls: the pools
 * the league could add, then the rules - which weeks of the season it runs
 * over, how many picks a week and for how many of those weeks, how many buy
 * backs and which weeks one can cover, which conferences a college season
 * picks from, and whether the playoffs carry the regular season's picks over
 * (ruleGroups says why in that order). Native dialog, so the focus trap, the
 * backdrop, Esc and the top layer are the platform's rather than three hundred
 * lines of ours.
 *
 * Edits are a draft until Save. Changing a rule re-plans the season - a beam
 * search over every remaining week - so committing on each tap would run it
 * five times while someone made up their mind, and every run blocks the main
 * thread. The draft also makes Cancel mean something.
 *
 * The rules are shared, not per-device: they are a property of the pool, so
 * Save writes them into the same entry the picks live in and the other phone
 * repaints with them. Which is also why this sheet is write-gated exactly like
 * a lock - a read-only device can read the rules and change nothing.
 *
 * Built ONCE and updated in place, like the tab bar and the pool picker: this
 * runs on every board render, and replacing the markup under an open dialog
 * would close it. A render while the sheet is open leaves the draft alone; the
 * fields are refreshed from the board only when it is shut.
 *
 * Rendering only: app.js owns the save.
 */

import {
  MAX_PICKS_PER_WEEK,
  MAX_BUY_BACKS,
  mergeRules,
  sameRules,
  onlyEditable,
  coverWeeks,
  picksFor,
} from "../core/rules.js";
import { formatCode, joinLink } from "../core/code.js";
import { escapeHtml } from "../core/format.js";
import { POOL_KINDS, KIND_IDS } from "../sports.js";
import { reconcile } from "./patch.js";
import {
  afterMotion,
  closeDialog,
  keepOpen,
  playOnce,
  prefersReducedMotion,
  swapContents,
} from "./motion.js";

/** Latest handlers and board, so the listeners bound on the first render stay current. */
let onSaveRules = () => {};
let onRenameLeague = () => {};
let current = null;
/** The rules being edited. Null while the sheet is shut. */
let draft = null;
/**
 * Which question the take-down box is asking: "remove" or "delete" (each
 * waiting on its second tap), or null for none.
 */
let danger = null;
/** The pools ticked to add, as kind ids. Empty until one is tapped. */
let adding = new Set();
/**
 * The pool the open sheet was opened on, as code/kind. Its draft, its name and
 * any question it is asking are that pool's, so a board that becomes another
 * pool under it - Back to another league, a switch - shuts it rather than
 * pointing it at the new one: Save used to write the first pool's draft into
 * the second, and the delete question named one league and took down the other.
 */
let openFor = null;

/** Which pool a render is about, in the form openFor holds. */
const poolOf = ({ league, kind }) => (league && kind ? `${league.code}/${kind}` : null);
/** The markup the take-down box is showing, so a paint that changed nothing does not swap it. */
const takeShowing = new WeakMap();
/** And which question it was (`danger`), so a new answer to the same one is not a swap. */
const takeAsking = new WeakMap();

/* A cog with teeth, filled, so it reads as settings and not as a sun. */
const GEAR_ICON = `
  <svg viewBox="0 0 24 24" aria-hidden="true">
    <path d="M19.14 12.94c.04-.3.06-.61.06-.94 0-.32-.02-.64-.07-.94l2.03-1.58c.18-.14.23-.41.12-.61l-1.92-3.32c-.12-.22-.37-.29-.59-.22l-2.39.96c-.5-.38-1.03-.7-1.62-.94l-.36-2.54c-.04-.24-.24-.41-.48-.41h-3.84c-.24 0-.43.17-.47.41l-.36 2.54c-.59.24-1.13.57-1.62.94l-2.39-.96c-.22-.08-.47 0-.59.22L2.74 8.87c-.12.21-.08.47.12.61l2.03 1.58c-.05.3-.09.63-.09.94s.02.64.07.94l-2.03 1.58c-.18.14-.23.41-.12.61l1.92 3.32c.12.22.37.29.59.22l2.39-.96c.5.38 1.03.7 1.62.94l.36 2.54c.05.24.24.41.48.41h3.84c.24 0 .44-.17.47-.41l.36-2.54c.59-.24 1.13-.56 1.62-.94l2.39.96c.22.08.47 0 .59-.22l1.92-3.32c.12-.22.07-.47-.12-.61l-2.01-1.58zM12 15.6c-1.98 0-3.6-1.62-3.6-3.6s1.62-3.6 3.6-3.6 3.6 1.62 3.6 3.6-1.62 3.6-3.6 3.6z" />
  </svg>`;

/* The copy icon set into the code's box, and what it turns into for a moment. */
const COPY_ICON = `<svg viewBox="0 0 24 24" aria-hidden="true">
    <rect x="9" y="9" width="12" height="12" rx="2" />
    <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
  </svg>`;
const DONE_ICON = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m20 6-11 11-5-5" /></svg>`;
/* The cross in the sheet's corner; a copy that failed wears the same one. */
const CLOSE_ICON = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M18 6 6 18M6 6l12 12" /></svg>`;
const FAILED_ICON = CLOSE_ICON;

/**
 * @param {HTMLElement} root
 * @param {object|null} board Result of buildBoard(), or null on the home page,
 *   where there is no league open and so nothing for the gear to hold.
 * @param {object} handlers
 * @param {boolean} handlers.canWrite
 * @param {(rules:object|null) => void} handlers.onSave The rules to store, or
 *   null to go back to the ones the season ships.
 * @param {{code:string, name:string, kinds?:string[]}} [handlers.league] The
 *   open league, for its code and its name.
 * @param {string|null} [handlers.kind] Which of the league's pools the board
 *   is showing, as a kind id; the rules in the sheet are that pool's.
 * @param {(name:string) => void} [handlers.onRename]
 * @param {(kinds:string[]) => void} [handlers.onAddPools] Add pools the
 *   league does not run yet, for everyone in it, in the registry's order.
 *   Ticked here before it is called.
 * @param {(kind:string) => void} [handlers.onRemovePool] Take one pool out of
 *   the league, for everyone in it. Asked for twice here before it is called.
 * @param {(code:string) => void} [handlers.onDeleteLeague] Take the league
 *   down, for everyone in it. Likewise asked for twice.
 */
export function renderSettings(
  root,
  board,
  {
    canWrite,
    onSave,
    league = null,
    kind = null,
    onRename,
    onAddPools,
    onRemovePool,
    onDeleteLeague,
  },
) {
  if (!root) return;
  onSaveRules = onSave;
  onRenameLeague = onRename ?? (() => {});
  current = {
    board,
    canWrite,
    league,
    kind,
    onAddPools: onAddPools ?? (() => {}),
    onRemovePool: onRemovePool ?? (() => {}),
    onDeleteLeague: onDeleteLeague ?? (() => {}),
  };

  if (!root.firstElementChild) buildSheet(root);

  const dialog = root.querySelector(".settings");
  const button = root.querySelector(".settings__open");

  // No league, no rules to hold: the home page has its own controls, and a
  // gear there would open a sheet about nothing.
  button.hidden = !board;
  if (!board) {
    // No exit for this one: the sheet is being shut because the league it was
    // about has gone, and the page under it is changing anyway.
    closeDialog(dialog, { now: true });
    return;
  }

  // A pool running rules of its own used to say so by turning the gear flag
  // yellow. The gear is one neutral now, in every state, so the title is where
  // that is said and the sheet itself is where it is read.
  button.title = board.rulesCustom ? "Pool rules (changed from the plan)" : "Pool rules";

  // The name and the code are the league's; the rules in the sheet are one
  // pool's, and the title says which - and so whether its picks win or lose,
  // now that the sheet no longer asks. On every render rather than in paint:
  // the sheet is built once, and a switch to the league's other pool would
  // otherwise leave the old pool in the title until it opened.
  const pool = POOL_KINDS[kind];
  root.querySelector(".settings__title").textContent = pool ? `League · ${pool.label}` : "League";

  if (dialog.open && openFor !== poolOf(current)) closeDialog(dialog, { now: true });

  // Mid-edit: the draft is the truth on screen, and a board arriving from
  // another device must not pull the fields out from under the person typing.
  if (dialog.open) return;
  draft = null;
}

function buildSheet(root) {
  root.innerHTML = `
    <button type="button" class="settings__open" aria-haspopup="dialog" aria-label="Pool rules">
      ${GEAR_ICON}
    </button>
    <dialog class="settings" aria-labelledby="settings-title" tabindex="-1" autofocus>
      <form class="settings__form" method="dialog">
        <div class="settings__head">
          <div class="settings__head-row">
            <h2 class="settings__title" id="settings-title">League</h2>
            <button type="button" class="settings__close" aria-label="Close">${CLOSE_ICON}</button>
          </div>
          <label class="settings__label" for="settings-name">Name</label>
          <input class="settings__input settings__name" id="settings-name" type="text" maxlength="60"
                 autocomplete="off" placeholder="Name the league"
                 title="Tap to rename. Enter, or tapping away, saves it" />
          <p class="settings__label" id="settings-code-label">Code to join</p>
          <div class="settings__code-box">
            <code class="settings__code" aria-labelledby="settings-code-label"></code>
            <button type="button" class="settings__copy" aria-label="Copy the link to join"
                    title="Copy the link to join">${COPY_ICON}</button>
          </div>
          <p class="settings__pool" hidden>
            Read-only on this device: the rules can be read here and not changed.
          </p>
          <div class="settings__take"></div>
        </div>
        <div class="settings__body">
          <div class="settings__add">
            <p class="settings__label" id="settings-add-label">Pools</p>
            <div class="settings__choices settings__choices--pools" role="group"
                 aria-labelledby="settings-add-label">
              ${KIND_IDS.map(
                (id) => `
              <button type="button" class="settings__week" data-add="pick" data-kind="${id}"
                      aria-pressed="false">${escapeHtml(POOL_KINDS[id].label)}</button>`,
              ).join("")}
            </div>
            <button type="button" class="settings__btn settings__btn--go settings__add-go"
                    data-add="go" disabled>Add a pool</button>
          </div>
          <div class="settings__rules"></div>
        </div>
        <div class="settings__foot">
          <button type="button" class="settings__btn settings__btn--quiet settings__cancel">Cancel</button>
          <button type="button" class="settings__btn settings__btn--go settings__save">Save rules</button>
        </div>
      </form>
    </dialog>`;

  const dialog = root.querySelector(".settings");
  const form = root.querySelector(".settings__form");
  const name = root.querySelector(".settings__name");
  bindDrops(form);

  // The name is edited in place: tapping away saves it, and a blank or
  // unchanged field puts the stored name back. Enter blurs the field, which
  // saves it the same way; left alone it would submit the form, and a form on
  // a dialog closes it.
  name.addEventListener("change", () => {
    const typed = name.value.trim();
    if (!typed || typed === current.league?.name) {
      name.value = current.league?.name ?? "";
      return;
    }
    onRenameLeague(typed);
  });
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    if (document.activeElement === name) name.blur();
  });

  // The link to join, on the clipboard, and the icon says so for a moment: a
  // tick, or a cross when the browser refused - an insecure origin, or a
  // permission declined. The code is on screen either way, which is the part
  // anyone actually needs.
  root.querySelector(".settings__copy").addEventListener("click", async (event) => {
    const button = event.currentTarget;
    let state = "done";
    try {
      await navigator.clipboard.writeText(joinLink(current.league.code));
    } catch {
      state = "failed";
    }
    button.innerHTML = state === "done" ? DONE_ICON : FAILED_ICON;
    // The swap is the whole of the feedback, so it arrives rather than
    // appears (icon-swap in motion.css). Left on for good: the icon changes
    // back in a moment and that swap is the same news the other way.
    button.classList.add(`settings__copy--${state}`, "is-swapped");
    button.title = state === "done" ? "Link copied" : "Copy failed";
    setTimeout(() => {
      button.innerHTML = COPY_ICON;
      button.classList.remove(`settings__copy--${state}`);
      button.title = "Copy the link to join";
    }, 1800);
  });

  root.querySelector(".settings__open").addEventListener("click", () => {
    openFor = poolOf(current);
    draft = onlyEditable(current.board.rules);
    danger = null;
    adding = new Set();
    keepOpen(dialog);
    paint(root);
    dialog.showModal();
    // The sheet itself takes focus, not the name field: a field focused on
    // open brings the keyboard up on a phone before the sheet has been read.
    dialog.focus();
  });

  // Two ways out that keep nothing: the cross in the corner, for a thumb that
  // is still at the top of the sheet, and Cancel at the foot beside Save.
  for (const out of root.querySelectorAll(".settings__close, .settings__cancel")) {
    out.addEventListener("click", () => {
      draft = null;
      closeDialog(dialog);
    });
  }

  root.querySelector(".settings__save").addEventListener("click", () => {
    const next = draft;
    draft = null;
    closeDialog(dialog);
    if (!next) return;
    // Back to exactly what the plan ships: store nothing, so the pool follows
    // the file again and a later re-plan of it reaches this board.
    onSaveRules(sameRules(next, current.board.ruleDefaults) ? null : next);
  });

  // One listener for every control in the sheet: they are rebuilt on each
  // paint, so binding per control would leak a listener per keystroke. On the
  // form rather than on the body, because the take-down buttons live in the
  // pinned head and the pools and the rules in the part that scrolls, and all
  // of them are rebuilt by the same paint.
  form.addEventListener("click", (event) => {
    const add = event.target.closest("[data-add]");
    if (add) {
      addPools(root, dialog, add);
      return;
    }
    const take = event.target.closest("[data-danger]");
    if (take) {
      takeDown(root, dialog, take.dataset.danger, take.dataset.kind);
      return;
    }
    const control = event.target.closest("[data-rule]");
    if (!control || !draft) return;
    draft = stepDraft(draft, control, current.board.seasonWeeks, calendarOf(current.board));
    paint(root, control);
  });

  // A tap outside the sheet, which on a modal dialog lands on the dialog
  // element itself rather than on anything inside it. Closing on that is what
  // every other sheet on a phone does.
  dialog.addEventListener("click", (event) => {
    if (event.target === dialog) closeDialog(dialog);
  });

  // Esc, which the platform answers by closing on the spot. Taken over so it
  // leaves the same way the cross and the backdrop do; the close still
  // happens, a fifth of a second later and with the sheet on its way out.
  dialog.addEventListener("cancel", (event) => {
    event.preventDefault();
    draft = null;
    closeDialog(dialog);
  });

  // Esc, the backdrop, the cross and Cancel all end up here.
  dialog.addEventListener("close", () => {
    draft = null;
    danger = null;
    adding = new Set();
  });
}

/**
 * The pools to add: always open, at the top of the part that scrolls, every
 * kind there is as a pill of the same size, the ones the league already runs
 * lit and greyed out, the rest ticked on and off by a tap - as many at once as
 * are wanted. Add puts every one ticked into the league for everyone in it and
 * shuts the sheet; the board opens on the first of them once the sheet has
 * gone, like a removal.
 */
function addPools(root, dialog, control) {
  if (control.dataset.add === "pick") {
    const kind = control.dataset.kind;
    if (adding.has(kind)) adding.delete(kind);
    else adding.add(kind);
    paintAdd(root);
    return;
  }
  const chosen = poolsAdding();
  if (chosen.length === 0) return;
  adding = new Set();
  danger = null;
  draft = null;
  closeDialog(dialog).then(() => current.onAddPools(chosen));
}

/**
 * The pools ticked to add, in the registry's order, less any the league has
 * started running since they were ticked - added from another phone, say.
 */
function poolsAdding() {
  const running = new Set(current?.league?.kinds ?? []);
  return KIND_IDS.filter((id) => adding.has(id) && !running.has(id));
}

/**
 * The pools and the button under them, set in place: the pills are built once
 * with the sheet, so a tap lights its pill with the pill's own transition and
 * keeps the focus where it was, rather than replacing the row under it.
 */
function paintAdd(root) {
  const { league, canWrite } = current;
  const running = new Set(league?.kinds ?? []);
  const chosen = poolsAdding();
  adding = new Set(chosen);

  for (const pill of root.querySelectorAll('.settings__add [data-add="pick"]')) {
    const runs = running.has(pill.dataset.kind);
    pill.setAttribute("aria-pressed", String(runs || adding.has(pill.dataset.kind)));
    pill.disabled = runs || !canWrite;
    pill.title = runs ? "Already in the league" : "";
  }

  const go = root.querySelector('.settings__add [data-add="go"]');
  go.disabled = !canWrite || chosen.length === 0;
  go.textContent =
    chosen.length === 1
      ? `Add ${POOL_KINDS[chosen[0]].label}`
      : chosen.length > 1
        ? `Add ${chosen.length} pools`
        : "Add a pool";
  go.title =
    running.size >= KIND_IDS.length
      ? "The league already runs every pool there is"
      : "Adds them for everyone in the league";
}

/**
 * Removing a pool and deleting the league, each in two taps: the first turns
 * the button into a question, the second acts and shuts the sheet. Each is for
 * everyone in the league and cannot be undone, which is why a question is
 * asked at all - and asked in place, in the sheet's own words, rather than in
 * a browser dialog that would look like nothing else on the board.
 */
function takeDown(root, dialog, step) {
  const { league, kind } = current;
  switch (step) {
    case "remove":
    case "delete":
      danger = step;
      paint(root);
      break;
    case "cancel":
      danger = null;
      paint(root);
      break;
    // The sheet leaves before the league does. Awaited rather than fired and
    // forgotten: removing a pool rebuilds the board underneath, and a sheet
    // still on screen while that happens is a sheet about a pool that is no
    // longer there.
    case "confirm-remove":
      danger = null;
      draft = null;
      closeDialog(dialog).then(() => current.onRemovePool(kind));
      break;
    case "confirm-delete":
      danger = null;
      draft = null;
      closeDialog(dialog).then(() => current.onDeleteLeague(league?.code));
      break;
    default:
      break;
  }
}

/**
 * Taking a pool out of the league, and taking the league down. Pinned in the
 * head with the name and the code, because all of it is about the league
 * rather than about how it is played, and because a button
 * that ends a league for everyone in it should not be something you have to go
 * looking for at the bottom of a scroll. The last pool cannot go on its own - a
 * league with no board is nothing to open - so that button waits for the
 * league to be deleted instead, and says so on itself rather than in a line
 * under the pair.
 */
function takeDownMarkup() {
  const { league, kind } = current;
  const pool = POOL_KINDS[kind];
  const name = league?.name ?? "this league";
  const last = (league?.kinds?.length ?? 1) <= 1;

  if (danger === "remove" && pool) {
    return `
    <div class="settings__danger">
      <p class="settings__danger-ask">
        Remove ${escapeHtml(pool.label)} from ${escapeHtml(name)} for everyone in it? Its
        board, and every pick on it, goes with it.
      </p>
      <div class="settings__danger-row">
        <button type="button" class="settings__btn settings__btn--danger"
                data-danger="confirm-remove">Yes, remove ${escapeHtml(pool.label)}</button>
        <button type="button" class="settings__btn settings__btn--quiet"
                data-danger="cancel">Keep it</button>
      </div>
    </div>`;
  }

  if (danger === "delete") {
    return `
    <div class="settings__danger">
      <p class="settings__danger-ask">
        Delete ${escapeHtml(name)} for everyone in it? Every pool and every pick goes
        with it, and its code stops working.
      </p>
      <div class="settings__danger-row">
        <button type="button" class="settings__btn settings__btn--danger"
                data-danger="confirm-delete">Yes, delete the league</button>
        <button type="button" class="settings__btn settings__btn--quiet"
                data-danger="cancel">Keep it</button>
      </div>
    </div>`;
  }

  return `
    <div class="settings__danger">
      <div class="settings__danger-row">
        <button type="button" class="settings__btn settings__btn--quiet" data-danger="remove"
                ${last || !pool ? "disabled" : ""}
                title="${last ? "A league keeps its last pool: deleting the league is what takes it down" : `Remove ${escapeHtml(pool?.label ?? "this pool")} from the league, for everyone in it`}"
                >Remove ${escapeHtml(pool?.label ?? "this pool")}</button>
        <button type="button" class="settings__btn settings__btn--danger" data-danger="delete"
                title="Delete the league for everyone in it">Delete league</button>
      </div>
    </div>`;
}

/**
 * The sheet's fields, from the draft.
 *
 * The body is patched rather than rebuilt (ui/patch.js), but only just: a
 * group whose number changed is replaced whole, because a stepper is four
 * nodes and not worth diffing. Every group is always there (ruleGroups); what
 * the keys buy is the one thing that has to be watched rather than replaced -
 * the buy back weeks' pills, which come and go with the run - so each can
 * arrive and leave on its own motion instead of blinking in and out of the
 * sheet.
 *
 * `keep` is the control that was just used, and focus is put back on its
 * replacement afterwards. Without it a keyboard or switch user stepping picks
 * a week up would find their focus back at the top of the document, and every
 * subsequent choice would need the sheet navigated again from the start.
 */
function paint(root, keep = null) {
  const { board, canWrite, league } = current;

  const name = root.querySelector(".settings__name");
  // Not while it is being typed in: a render landing between keystrokes would
  // put the stored name back and take the edit with it.
  if (document.activeElement !== name) name.value = league?.name ?? "";
  name.disabled = !canWrite;
  root.querySelector(".settings__code").textContent = league
    ? formatCode(league.code)
    : "not shared";
  root.querySelector(".settings__copy").disabled = !league;
  root.querySelector(".settings__pool").hidden = canWrite;

  const rules = draft ?? onlyEditable(board.rules);
  // The whole calendar, and the run of it this pool plays. The run is the
  // draft's rather than the board's, so the weeks on offer follow the start
  // and end being chosen instead of the ones last saved.
  const season = board.seasonWeeks;
  const weeks = season.filter((week) => week >= rules.startWeek && week <= rules.endWeek);

  // Patched rather than rebuilt (ui/patch.js). A group whose number changed is
  // replaced as it always was; the weeks group is kept while its markup holds,
  // and its pills are keyed separately below - a week ticked used to rebuild
  // every pill in the row. The rules have a box of their own inside the part
  // that scrolls, because the pools to add sit above them there and are not
  // the patch's to take away.
  const body = root.querySelector(".settings__rules");
  const open = Boolean(root.querySelector(".settings")?.open);
  const hadWeeks = body.querySelector("[data-weeks]");

  // A week by what the calendar calls it: its number, or a playoff round's
  // short name - a pool that ends at the Super Bowl ends at "SB", not at 22.
  const calendar = calendarOf(board);
  const { weekName } = calendar;

  // No control for what a pick has to do: that is the kind of pool this is,
  // fixed when the league was made and named in the title above. The buy back
  // weeks' box is empty in the markup, so ticking a week does not count as a
  // change to the group itself: the pills are put in underneath.
  reconcile(
    body,
    ruleGroups(rules, calendar, { weeks: () => `<div class="settings__weeks" data-weeks></div>` }),
  );

  // Pills come and go with the run only in a box that was already on screen:
  // a group just replaced (its buy backs going to or from none) is a new box,
  // and every pill in it would otherwise arrive at once.
  const weeksBox = body.querySelector("[data-weeks]");
  if (weeksBox) {
    paintWeeks(
      weeksBox,
      weeks,
      rules,
      open && weeksBox === hadWeeks,
      weekName,
      rules.buyBacks <= 0,
    );
  }

  paintAdd(root);
  paintTake(root, open);

  for (const control of root.querySelectorAll(".settings__rules [data-rule]")) {
    if (!canWrite) control.disabled = true;
  }
  // A list that was open is open again on its rebuilt group, before focus is
  // put back into it below (a closed list holds nothing that can take focus).
  syncDrops(body);
  // Read-only devices can read what the league runs and change none of it,
  // and that includes taking any of it down.
  for (const button of root.querySelectorAll(".settings__take [data-danger]")) {
    if (!canWrite) button.disabled = true;
  }
  root.querySelector(".settings__save").disabled = !canWrite;

  if (!keep) return;
  const { rule, value, step } = keep.dataset;
  // The same control: for a step, the one going the same way, unless it has
  // just run out of room, in which case the other; for a week, the same week.
  // Named for what they are rather than "group", which is the markup helper
  // this function calls: a const of that name here shadows it for the whole
  // of paint, and the fields would never be built at all.
  const siblings = [...root.querySelectorAll(`.settings__rules [data-rule="${rule}"]`)];
  const same = step
    ? siblings.find((control) => control.dataset.step === step && !control.disabled)
    : siblings.find((control) => control.dataset.value === value);
  (same ?? siblings.find((control) => !control.disabled) ?? siblings.at(-1))?.focus();
}

/**
 * A pool's rules after one of their controls is used: a stepper's step, a buy
 * back week's pill, a conference's pill or one of the playoffs' two
 * (`data-rule` and `data-value` on the control). The settings sheet and the
 * new-league sheet (ui/home.js) both step their drafts through here, so a rule
 * set when a league is made is held to the same bounds as one changed
 * afterwards.
 *
 * @param {object} rules The draft, as onlyEditable gives it.
 * @param {HTMLElement} control
 * @param {number[]} seasonWeeks Every week the calendar has.
 * @param {object|null} [calendar] What ruleGroups is given: with it, a draft
 *   that asks for more teams than the pool has (budgetOf) gives up doubles,
 *   latest first, until it fits.
 * @returns {object} The next draft; the one given is left alone.
 */
export function stepDraft(rules, control, seasonWeeks, calendar = null) {
  const { rule, value } = control.dataset;
  const next = { ...rules, buyBackWeeks: [...(rules.buyBackWeeks ?? [])] };

  if (rule === "buyBackWeeks") {
    const week = Number(value);
    const weeks = new Set(next.buyBackWeeks);
    if (weeks.has(week)) weeks.delete(week);
    else weeks.add(week);
    next.buyBackWeeks = [...weeks];
  } else if (rule === "conferences") {
    // A pool picks from at least one: the last one lit stays lit.
    const lit = new Set(next.conferences ?? []);
    if (!lit.has(value)) lit.add(value);
    else if (lit.size > 1) lit.delete(value);
    const order = calendar?.conferenceChoices ?? [...lit];
    next.conferences = order.filter((conference) => lit.has(conference));
  } else if (rule === "freshPlayoffs") {
    next.freshPlayoffs = value === "1";
  } else {
    next[rule] = Number(value);
  }

  // The count comes first and the weeks follow it: the weeks can only be
  // ticked once there is a buy back to cover one, so a count stepped past the weeks
  // chosen lights the earliest open weeks of the run to hold it, and the
  // pills show which. Without this a pool granting none, with no weeks lit,
  // could never be given one - the clamp below would put it straight back.
  if (rule === "buyBacks") next.buyBackWeeks = coverWeeks(next, seasonWeeks);

  // One rule bounds the next - the run of weeks decides which of them a buy
  // back can cover, and those decide how many buy backs there can be - so
  // the draft goes back through the model's own clamps rather than through a
  // second set of them written out here. A week dropped by a narrowed run is
  // dropped for good, and so is a count left with no week to spend itself in:
  // the pills and the number show what is left, so nothing is hidden.
  const merged = onlyEditable(mergeRules(next, next, seasonWeeks));

  // And the teams: two picks a week through a whole run can ask for more than
  // the pool has - a full NFL season, or a college pool narrowed to one
  // conference - so the doubles stop where the teams would run out, and the
  // stepper shows where that is. Never below one week: a pool with no room
  // for any was never offered two (ruleGroups).
  if (calendar && merged.picksPerWeek >= 2) {
    const { run, maxDoubles } = budgetOf(merged, calendar);
    const doubles = merged.doubleWeeks ?? run.length;
    if (maxDoubles >= 1 && doubles > maxDoubles) {
      merged.doubleWeeks = maxDoubles >= run.length ? null : maxDoubles;
    }
  }
  return merged;
}

/**
 * The rules as controls, for either sheet that sets a pool's rules (this one,
 * and the new-league sheet in ui/home.js), in four sets, each opened by a
 * chalk line:
 *
 *   the season   start week, end week
 *   the picks    picks a week, how many weeks take two
 *   buy backs    how many, and the weeks one can cover
 *   the teams    the conferences a college regular season picks from, and
 *                whether the playoffs carry the regular season's picks over
 *
 * The order keeps like with like: every count is a stepper and the five of
 * them run unbroken down the sheet, and every choice - the buy back weeks'
 * pills, the conferences' dropdown, the playoffs' pair - follows them. It is
 * also the order the rules lean on each other in: the run bounds the picks,
 * the picks and the run bound the buy backs, and the count of buy backs sits
 * right over the weeks it lights. The teams close the sheet, where Playoff
 * picks has been asked to stay.
 *
 * Every group is always there, so the sheet keeps one shape whatever is set: a
 * group that does not apply to the draft is greyed out and cannot be used.
 * How many weeks take two applies once a week takes two and the run has more
 * than one week; the conferences, where the run has a regular week to use
 * them in; the buy back weeks, once there is a buy back; the playoffs' slate,
 * where the run has both a regular week and a round. The one exception is a
 * season with no conferences to choose between (the NFL's), which has no
 * Conferences group at all.
 *
 * @param {object} rules The draft.
 * @param {{season:number[], weekName:(week:number)=>string, totalTeams:number,
 *          scope?:string, playoffWeeks?:number[], conferenceChoices?:string[]|null,
 *          conferenceTeams?:Object<string,number>|null}} calendar `scope` keys
 *   the groups apart where one sheet holds the rules of more than one pool.
 * @param {{weeks?:(run:number[], off:boolean)=>string}} [options] The buy back
 *   weeks' control. Plain pills by default (the new-league sheet); this sheet
 *   puts an empty box there and keys and animates its pills itself.
 */
export function ruleGroups(rules, calendar, { weeks } = {}) {
  const { season, weekName = String, scope = "" } = calendar;
  const { run, maxPicks, maxDoubles } = budgetOf(rules, calendar);
  const rounds = new Set(calendar.playoffWeeks ?? []);
  const hasRegular = run.some((week) => !rounds.has(week));
  const hasRound = run.some((week) => rounds.has(week));
  const choices = calendar.conferenceChoices ?? null;
  const weeksControl =
    weeks ??
    ((days, off) => `<div class="settings__weeks">${weekPills(days, rules, weekName, off)}</div>`);
  // A pool taking one a week has no two-pick weeks; a one-week run that takes
  // two has nothing to split, so all of it does.
  const singles = rules.picksPerWeek < 2;
  const noDoubles = singles || run.length <= 1;
  const noWeeks = rules.buyBacks <= 0;
  const conferencesKey = `${scope}conferences`;

  return `${group({
    key: `${scope}startWeek`,
    legend: "Start week",
    controls: stepper("startWeek", rules.startWeek, {
      min: season[0] ?? rules.startWeek,
      max: rules.endWeek,
      format: weekName,
    }),
  })}
    ${group({
      key: `${scope}endWeek`,
      legend: "End week",
      controls: stepper("endWeek", rules.endWeek, {
        min: rules.startWeek,
        max: season.at(-1) ?? rules.endWeek,
        format: weekName,
      }),
    })}
    ${group({
      key: `${scope}picksPerWeek`,
      legend: "Picks a week",
      opens: true,
      controls: stepper("picksPerWeek", rules.picksPerWeek, {
        min: 1,
        // A pool that is already taking two keeps the step down to one, even
        // where the teams it has left would not offer two afresh.
        max: Math.max(maxPicks, Math.min(rules.picksPerWeek, MAX_PICKS_PER_WEEK)),
      }),
    })}
    ${group({
      key: `${scope}doubleWeeks`,
      legend: "Two-pick weeks",
      off: noDoubles,
      // Counted from the start of the run; the rest take one. The whole run
      // reads as "All", which is what the rule stores as no count - and a pool
      // taking one a week has none.
      controls: stepper("doubleWeeks", singles ? 0 : (rules.doubleWeeks ?? run.length), {
        min: 1,
        max: Math.max(1, Math.min(run.length, maxDoubles)),
        format: (count) => (count >= run.length ? "All" : String(count)),
        off: noDoubles,
      }),
    })}
    ${group({
      key: `${scope}buyBacks`,
      legend: "Buy backs",
      opens: true,
      // As many as the run has weeks to spend them in: stepping the count up
      // lights weeks as it goes (stepDraft), so the weeks already chosen are
      // not the ceiling here the way they are in the model.
      controls: stepper("buyBacks", rules.buyBacks, {
        min: 0,
        max: Math.min(MAX_BUY_BACKS, run.length),
      }),
    })}
    ${group({
      key: `${scope}buyBackWeeks`,
      legend: "Buy Back Weeks",
      stack: true,
      off: noWeeks,
      controls: weeksControl(run, noWeeks),
    })}
    ${
      choices
        ? group({
            key: conferencesKey,
            legend: "Conferences",
            opens: true,
            off: !hasRegular,
            // Listed A to Z; the rules keep the plan's own order (stepDraft).
            controls: dropdown(
              "conferences",
              [...choices].sort((a, b) => a.localeCompare(b)).map((conference) => ({
                value: conference,
                label: conference,
                on: (rules.conferences ?? choices).includes(conference),
              })),
              { key: conferencesKey, legend: "Conferences", off: !hasRegular },
            ),
          })
        : ""
    }
    ${group({
      key: `${scope}freshPlayoffs`,
      legend: "Playoff picks",
      stack: true,
      // The teams' set opens here where there are no conferences to choose.
      opens: !choices,
      off: !(hasRegular && hasRound),
      controls: pills(
        "freshPlayoffs",
        [
          { value: "0", label: "No repeats", on: !rules.freshPlayoffs },
          { value: "1", label: "Fresh slate", on: Boolean(rules.freshPlayoffs) },
        ],
        !(hasRegular && hasRound),
      ),
    })}`;
}

/** The weeks a buy back can cover, as pills: lit where the draft has one. */
export function weekPills(weeks, rules, weekName = String, off = false) {
  return weeks
    .map(
      (week) => `
      <button type="button" class="settings__week" data-rule="buyBackWeeks" data-key="${week}"
              data-value="${week}" ${off ? "disabled" : ""}
              aria-pressed="${rules.buyBackWeeks.includes(week)}">${escapeHtml(weekName(week))}</button>`,
    )
    .join("");
}

/** A row of pills that are words rather than weeks: lit where `on`. */
function pills(rule, entries, off = false) {
  return `<div class="settings__choices">${entries
    .map(
      ({ value, label, on }) => `
      <button type="button" class="settings__week" data-rule="${rule}" data-value="${escapeHtml(value)}"
              ${off ? "disabled" : ""} aria-pressed="${on}">${escapeHtml(label)}</button>`,
    )
    .join("")}</div>`;
}

/* The dropdown's chevron, the scoreboard's own (ui/league-bar.js), and the
   tick in a box that is ticked. */
const DROP_CHEVRON = `<svg class="settings__drop-chevron" viewBox="0 0 24 24" aria-hidden="true">
    <path d="m6 9 6 6 6-6" />
  </svg>`;
const DROP_TICK = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m5 12.5 4.5 4.5L19 7.5" /></svg>`;

/**
 * The dropdowns that are open, by their group's key: which way each list hangs
 * ("down", or "up" where there was no room under it) and how far down it was
 * scrolled. In the module rather than on the page because a tick re-plans the
 * draft and the group it is in is built again (ui/patch.js replaces a group
 * whose markup changed), so open has to be something the markup says, and the
 * list put back where it was, or every tick would shut the list it was made in
 * or throw it back to its top. Cleared when the sheet shuts (bindDrops).
 *
 * @type {Map<string, {way:"down"|"up", scroll:number}>}
 */
const openDrops = new Map();

/**
 * What a dropdown's key says is chosen: "All", the one or two names, or past
 * that how many of how many - eleven conferences' names do not fit a key the
 * width of a stepper, and three of them cut off after the second read as two.
 */
function dropSummary(entries) {
  const chosen = entries.filter((entry) => entry.on);
  if (chosen.length === entries.length) return "All";
  if (chosen.length <= 2) return chosen.map((entry) => entry.label).join(", ");
  return `${chosen.length} of ${entries.length}`;
}

/**
 * A choice of several from a list, as a dropdown: a key that says what is
 * chosen (dropSummary) and, on a tap, the list with a box to tick on each row.
 * It stays open while the boxes are ticked, so choosing two is two taps and
 * not four; a tap anywhere else, Esc, or the key again puts it away. The last
 * one ticked stays ticked (stepDraft), so a pool always picks from somewhere.
 *
 * The list is a popover, in the top layer over the whole sheet rather than
 * inside the part that scrolls: laid over the rules there, a list of eleven
 * made the sheet scroll to show it, and was cut off by the sheet's edges until
 * it did. Up there it hangs from its key at a height of its own and scrolls
 * inside itself, and it stands on top of the key instead where the rules have
 * no room under it (placeDrop).
 *
 * The key and its list are one width. Under the key, hidden and no height at
 * all, lies a copy of the list's rows (settings__drop-ghost), so the key is
 * laid out as wide as the widest of them; placeDrop then gives the list the
 * key's width.
 *
 * @param {string} rule
 * @param {{value:string, label:string, on:boolean}[]} entries
 * @param {{key:string, legend:string, off?:boolean}} options `key` is the
 *   group's, scope and all, which is what keeps it open across a rebuild.
 */
function dropdown(rule, entries, { key, legend, off = false }) {
  const open = !off && openDrops.has(key);
  const up = open && openDrops.get(key).way === "up";
  const summary = dropSummary(entries);
  const named = entries
    .filter((entry) => entry.on)
    .map((entry) => entry.label)
    .join(", ");
  const id = `drop-${key}`;
  return `
    <div class="settings__drop${open ? " is-open" : ""}${up ? " settings__drop--up" : ""}"
         data-drop="${escapeHtml(key)}">
      <button type="button" class="settings__drop-toggle" aria-expanded="${open}"
              aria-controls="${escapeHtml(id)}"
              aria-label="${escapeHtml(`${legend}: ${summary === "All" ? summary : named}`)}"
              ${off ? "disabled" : ""}>
        <span class="settings__drop-summary">${escapeHtml(summary)}</span>
        ${DROP_CHEVRON}
      </button>
      <span class="settings__drop-ghost" aria-hidden="true">${entries
        .map(
          ({ label }) =>
            `<span class="settings__drop-option"><span class="settings__drop-box"></span><span class="settings__drop-label">${escapeHtml(label)}</span></span>`,
        )
        .join("")}</span>
      <div class="settings__drop-menu" id="${escapeHtml(id)}" role="group"
           aria-label="${escapeHtml(legend)}" popover="manual">
        ${entries
          .map(
            ({ value, label, on }) => `
        <button type="button" class="settings__drop-option" role="checkbox" data-rule="${rule}"
                data-value="${escapeHtml(value)}" aria-checked="${on}" ${off ? "disabled" : ""}>
          <span class="settings__drop-box" aria-hidden="true">${DROP_TICK}</span>
          <span class="settings__drop-label">${escapeHtml(label)}</span>
        </button>`,
          )
          .join("")}
      </div>
    </div>`;
}

/**
 * The dropdowns' own behaviour, for a form that holds rule groups: the key
 * opens and shuts its list, and the list shuts on Esc, on a tap or a focus
 * anywhere outside it, and with the sheet - never on a scroll. A tick inside it is the form's own
 * business - it is a `data-rule` control like any other and goes through
 * stepDraft - and the list is still open after the repaint because openDrops
 * says so.
 *
 * @param {HTMLFormElement} form
 */
export function bindDrops(form) {
  form.addEventListener("click", (event) => {
    const toggle = event.target.closest(".settings__drop-toggle");
    if (!toggle) return;
    const drop = toggle.closest("[data-drop]");
    setDrop(drop, !openDrops.has(drop.dataset.drop));
  });

  // Esc puts the list away and leaves the sheet where it is: the key's press
  // is answered here, so the dialog never hears it as a request to close.
  // Whatever has focus, on the document rather than the dialog - Safari does
  // not focus a button that is tapped, and a tick rebuilds the option that had
  // it, so the press can come from the body as well as from inside the sheet.
  form.ownerDocument.addEventListener(
    "keydown",
    (event) => {
      if (event.key !== "Escape" || !form.closest("dialog")?.open) return;
      const drop = form.querySelector(".settings__drop.is-open");
      if (!drop) return;
      event.preventDefault();
      event.stopPropagation();
      setDrop(drop, false, { refocus: true });
    },
    true,
  );

  // A tap or a focus anywhere but the list (and its key) puts it away; the
  // tap itself still lands. A tap, not a press: a finger that comes down to
  // scroll the rules presses too, and the list is to stay out while they move.
  // A drag never ends in a click.
  const outside = (event) => {
    for (const drop of form.querySelectorAll(".settings__drop.is-open")) {
      if (!drop.contains(event.target)) setDrop(drop, false);
    }
  };
  form.ownerDocument.addEventListener("click", outside, true);
  form.ownerDocument.addEventListener("focusin", outside, true);

  // The list hangs in the top layer, fixed to the screen, so it follows its
  // key by hand: as the rules under it scroll, as the sheet travels to a new
  // height (resizeAround in the new-league sheet), and as the screen turns -
  // which places it afresh. A scroll inside the list itself is only
  // remembered, for the rebuild a tick brings (syncDrops).
  const follow = (fresh) => {
    for (const drop of form.querySelectorAll(".settings__drop.is-open")) {
      placeDrop(drop, { measure: fresh, fresh });
    }
  };
  form.addEventListener(
    "scroll",
    (event) => {
      const list = event.target;
      if (list?.matches?.(".settings__drop-menu")) {
        const state = openDrops.get(list.closest("[data-drop]")?.dataset.drop);
        if (state) state.scroll = list.scrollTop;
        return;
      }
      follow(false);
    },
    true,
  );
  form.ownerDocument.defaultView?.addEventListener("resize", () => follow(true));
  const dialog = form.closest("dialog");
  if (dialog && typeof ResizeObserver === "function") {
    new ResizeObserver(() => follow(false)).observe(dialog);
  }

  // Shut with the sheet, so it opens again with every list put away.
  dialog?.addEventListener("close", () => {
    for (const drop of form.querySelectorAll(".settings__drop.is-open")) {
      setDrop(drop, false, { now: true });
    }
  });
}

/**
 * Put back every list a repaint rebuilt while it was open: shown again on its
 * new group, where it was, scrolled as far as it had been. Called by either
 * sheet straight after it patches its rules and before it puts focus back,
 * because focus can only go back into a list that is showing.
 *
 * @param {HTMLElement|null} scope What was patched.
 */
export function syncDrops(scope) {
  for (const drop of scope?.querySelectorAll(".settings__drop.is-open") ?? []) {
    const menu = drop.querySelector(".settings__drop-menu");
    if (!menu || showing(menu) || !drop.closest("dialog")?.open || !showMenu(menu)) continue;
    placeDrop(drop, { measure: true });
    menu.scrollTop = openDrops.get(drop.dataset.drop)?.scroll ?? 0;
  }
}

/**
 * Open or shut one dropdown where it stands, without a repaint: nothing about
 * the rules has changed. The list fades out of its key on the way in and back
 * into it on the way out (drop-enter, menu-exit in motion.css), and leaves the
 * top layer once it has gone.
 *
 * @param {HTMLElement} drop
 * @param {boolean} open
 * @param {{refocus?:boolean, now?:boolean}} [options]
 */
function setDrop(drop, open, { refocus = false, now = false } = {}) {
  const key = drop.dataset.drop;
  const toggle = drop.querySelector(".settings__drop-toggle");
  const menu = drop.querySelector(".settings__drop-menu");
  if (open && toggle.disabled) return;
  drop.classList.toggle("is-open", open);
  toggle.setAttribute("aria-expanded", String(open));
  if (refocus) toggle.focus();

  if (open) {
    menu.classList.remove("is-closing");
    openDrops.set(key, { way: "down", scroll: 0 });
    if (!showing(menu) && !showMenu(menu)) return;
    menu.scrollTop = 0;
    placeDrop(drop, { measure: true, fresh: true });
    playOnce(menu, ["is-opening"], { subtree: false });
    return;
  }
  openDrops.delete(key);
  if (now || !showing(menu) || prefersReducedMotion()) {
    hideMenu(menu);
    return;
  }
  menu.classList.remove("is-opening");
  menu.classList.add("is-closing");
  afterMotion(menu, { subtree: false }).then(() => {
    menu.classList.remove("is-closing");
    // Opened again while it was on its way out: leave it showing.
    if (!openDrops.has(key)) hideMenu(menu);
  });
}

/** The gap between a key and its list, and the least a list keeps off the edges of the rules. */
const DROP_GAP = 6;
const DROP_EDGE = 8;
/** How far past a list's box its shadow (--shadow-lift) reaches, which a cut leaves alone. */
const DROP_SHADE = 64;

/** What placeDrop measured of each open list, by its menu node: a scroll moves the key, not the list. */
const dropSizes = new WeakMap();

/**
 * Hang an open list from its key, as wide as the key (the ghost under the key
 * made the key as wide as the list's rows). Under it where the rules have room
 * for the whole list or more room than over it, on top of it otherwise, and
 * never taller than the room on its side: past that it scrolls inside itself,
 * to the height the stylesheet caps it at (--drop-max) or less. The side and
 * the height are decided as it opens (`fresh`) and kept after.
 *
 * A scroll of the rules moves the list with its key and never puts it away:
 * what the scroll carries past the edges of the part the rules scroll in is
 * cut off there, so the list slides under the sheet's head and foot as the
 * rules do, and comes back with its key.
 *
 * @param {HTMLElement} drop
 * @param {{measure?:boolean, fresh?:boolean}} [options] `measure` takes the
 *   list's own size again, which only a rebuild or a new screen can change.
 */
function placeDrop(drop, { measure = false, fresh = false } = {}) {
  const state = openDrops.get(drop.dataset.drop);
  const toggle = drop.querySelector(".settings__drop-toggle");
  const menu = drop.querySelector(".settings__drop-menu");
  if (!state || !menu || !showing(menu)) return;

  const key = toggle.getBoundingClientRect();
  let size = dropSizes.get(menu);
  if (measure || !size) {
    size = { port: scrollerOf(drop) };
    menu.style.width = `${key.width}px`;
    menu.style.maxHeight = "";
    size.tall = menu.offsetHeight;
    dropSizes.set(menu, size);
  }

  // Where the rules show: the part they scroll in, as much of it as is on screen.
  const screen = drop.ownerDocument.documentElement;
  const port = size.port?.getBoundingClientRect();
  const top = Math.max(port?.top ?? 0, 0);
  const bottom = Math.min(port?.bottom ?? Infinity, screen.clientHeight);

  if (fresh || state.room === undefined) {
    const below = bottom - key.bottom - DROP_GAP - DROP_EDGE;
    const above = key.top - top - DROP_GAP - DROP_EDGE;
    if (fresh) state.way = size.tall <= below || below >= above ? "down" : "up";
    state.room = Math.max(0, Math.floor(state.way === "up" ? above : below));
  }
  drop.classList.toggle("settings__drop--up", state.way === "up");

  const height = Math.min(size.tall, state.room);
  const y = state.way === "up" ? key.top - DROP_GAP - height : key.bottom + DROP_GAP;
  menu.style.maxHeight = height < size.tall ? `${height}px` : "";
  menu.style.left = `${Math.max(
    Math.min(key.left, screen.clientWidth - DROP_EDGE - key.width),
    DROP_EDGE,
  )}px`;
  menu.style.top = `${y}px`;

  const cutTop = top - y;
  const cutFoot = y + height - bottom;
  menu.style.clipPath =
    cutTop > 0 || cutFoot > 0
      ? `inset(${cutTop > 0 ? cutTop : -DROP_SHADE}px ${-DROP_SHADE}px ${
          cutFoot > 0 ? cutFoot : -DROP_SHADE
        }px)`
      : "";
}

/** The nearest box round a dropdown that scrolls, or null. */
function scrollerOf(drop) {
  let box = drop.parentElement;
  while (box && !/(auto|scroll)/.test(getComputedStyle(box).overflowY)) box = box.parentElement;
  return box;
}

/** Whether a list is up in the top layer. */
function showing(menu) {
  try {
    return menu.matches(":popover-open");
  } catch {
    return false;
  }
}

/** Into the top layer; false where the browser has no popovers or would not show it. */
function showMenu(menu) {
  try {
    menu.showPopover();
    return true;
  } catch {
    return false;
  }
}

/** Out of the top layer, where it is in it. */
function hideMenu(menu) {
  if (!showing(menu)) return;
  try {
    menu.hidePopover();
  } catch {
    /* already gone with its group */
  }
}

/**
 * What a run asks of the teams it picks from, and so how far the steps go.
 *
 * No team twice is the one rule that is not negotiable here, so a pool taking
 * more picks than it has teams to spend runs out before its run does: the last
 * weeks hold fewer picks than the rules ask for and the season probability
 * collapses. So the steps simply stop there. Eighteen NFL weeks at two a week
 * needs thirty-six teams and the league has thirty-two - which is why a full
 * NFL season can take two for at most fourteen weeks of it, and why shortening
 * the run, or the doubles, is what makes room.
 *
 * The teams are the season's, narrowed to the conferences the draft picks
 * from, and only the regular season is counted against them: a playoff round
 * picks from whoever is in the bracket, which no count of the roster can say -
 * the college playoff's is half other conferences' teams.
 *
 * @returns {{run:number[], teams:number, maxPicks:number, maxDoubles:number}}
 *   `maxDoubles` is how many weeks from the start can take two (the run's
 *   length for all of them), or 0 where not even one can.
 */
function budgetOf(rules, { season, totalTeams, playoffWeeks = [], conferenceTeams = null }) {
  const run = season.filter((week) => week >= rules.startWeek && week <= rules.endWeek);
  const teams =
    conferenceTeams && Array.isArray(rules.conferences)
      ? rules.conferences.reduce(
          (total, conference) => total + (conferenceTeams[conference] ?? 0),
          0,
        )
      : totalTeams;
  if (!teams || run.length === 0) {
    return { run, teams, maxPicks: MAX_PICKS_PER_WEEK, maxDoubles: run.length };
  }
  const rounds = new Set(playoffWeeks);
  const spending = run.filter((week) => !rounds.has(week));
  const need = (doubleWeeks) =>
    spending.reduce(
      (total, week) => total + picksFor({ ...rules, picksPerWeek: 2, doubleWeeks }, week),
      0,
    );
  let maxDoubles = 0;
  for (let count = 1; count <= run.length; count += 1) {
    if (need(count >= run.length ? null : count) > teams) break;
    maxDoubles = count;
  }
  return { run, teams, maxPicks: maxDoubles >= 1 ? MAX_PICKS_PER_WEEK : 1, maxDoubles };
}

/**
 * What ruleGroups and stepDraft need to know about a board's season: its
 * calendar and what its weeks are called, and the facts that bound a pool's
 * rules (seasonFacts in core/plan.js).
 */
function calendarOf(board) {
  return {
    season: board.seasonWeeks,
    weekName: (week) => board.weekNames?.[week]?.short ?? String(week),
    totalTeams: board.totalTeams,
    playoffWeeks: board.playoffWeeks ?? [],
    conferenceChoices: board.conferenceChoices ?? null,
    conferenceTeams: board.conferenceTeams ?? null,
  };
}

/**
 * The weeks a buy back can cover, as pills.
 *
 * Keyed by week, so narrowing the pool's run takes the weeks that fell off the
 * end out and widening it puts them back, each settling in or out on its own
 * rather than the whole row being repainted. A pill on its way out keeps its
 * place in the row until it has gone, so the ones beside it do not shuffle
 * under the thumb that is still stepping the run.
 *
 * @param {HTMLElement} box
 * @param {number[]} weeks The run, in order.
 * @param {object} rules The draft.
 * @param {boolean} animate
 */
function paintWeeks(box, weeks, rules, animate, weekName = String, off = false) {
  const before = new Set([...box.children].map((pill) => pill.dataset.key));
  const gone = animate
    ? [...box.children].filter((pill) => !weeks.some((week) => String(week) === pill.dataset.key))
    : [];

  reconcile(box, weekPills(weeks, rules, weekName, off));

  if (!animate) return;

  // Back where it was, to leave from there. Without its key, so the next paint
  // builds a fresh pill for that week rather than reviving this one.
  for (const pill of gone) {
    const week = Number(pill.dataset.key);
    delete pill.dataset.key;
    const after = [...box.children].find((node) => Number(node.dataset.key) > week);
    box.insertBefore(pill, after ?? null);
    pill.classList.add("is-leaving");
    afterMotion(pill, { subtree: false }).then(() => pill.remove());
  }

  [...box.children]
    .filter((pill) => pill.dataset.key !== undefined && !before.has(pill.dataset.key))
    .forEach((pill, index) => {
      pill.style.setProperty("--i", String(index));
      pill.classList.add("is-entering");
      afterMotion(pill, { subtree: false }).then(() => pill.classList.remove("is-entering"));
    });
}

/**
 * The take-down pair, and the question either of them turns into.
 *
 * The words and the buttons swap in the same box: the old go out over the new
 * coming in and the box travels between the two heights (swapContents in
 * ui/motion.js), because the question is twice the height of the pair it
 * replaces and everything under it used to jump by that much. Focus follows
 * the swap - the button that asked the question has gone with it, and a
 * keyboard user left on a node that is on its way out has nowhere to answer
 * from.
 *
 * The same question with another answer in it - a pool picked in the add
 * question - is written over in place rather than swapped: one pill lighting
 * up is not a new box, and a cross-fade of the whole of it read as one. Focus
 * stays on the control that was used.
 *
 * @param {HTMLElement} root
 * @param {boolean} animate False while the sheet is being filled in to open,
 *   where there is nothing on screen yet to swap out of.
 */
function paintTake(root, animate) {
  const box = root.querySelector(".settings__take");
  const html = takeDownMarkup();
  if (takeShowing.get(box) === html) return;

  const had = Boolean(box.firstElementChild);
  const focused = box.contains(document.activeElement) ? document.activeElement : null;
  const same = takeAsking.get(box) === danger;
  takeShowing.set(box, html);
  takeAsking.set(box, danger);

  if (!animate || !had || same || prefersReducedMotion()) {
    box.innerHTML = html;
  } else {
    swapContents(box, html);
  }
  if (!focused) return;
  // The new contents only: a swap keeps the old in the box while it leaves.
  const controls = [...box.querySelectorAll("[data-danger]:not(:disabled)")].filter(
    (control) => !control.closest(".motion-leaving"),
  );
  const again = same
    ? controls.find(
        (control) =>
          control.dataset.danger === focused.dataset.danger &&
          control.dataset.kind === focused.dataset.kind,
      )
    : null;
  (again ?? controls[0])?.focus();
}

/**
 * One rule: its name and its control beside it. A group that needs the width -
 * the weeks - stacks instead. One that does not apply to the draft (`off`) is
 * greyed out whole, its name with it. One that `opens` a new set of rules
 * (ruleGroups) is ruled off from the set above it.
 */
export function group({ legend, controls, key, stack = false, off = false, opens = false }) {
  const classes = [
    "settings__group",
    stack ? "settings__group--stack" : "",
    opens ? "settings__group--opens" : "",
    off ? "is-off" : "",
  ].filter(Boolean);
  return `
    <div class="${classes.join(" ")}"
         role="group" data-key="${escapeHtml(key)}" aria-label="${escapeHtml(legend)}"
         ${off ? 'aria-disabled="true"' : ""}>
      <span class="settings__legend">${escapeHtml(legend)}</span>
      <div class="settings__control">${controls}</div>
    </div>`;
}

/**
 * A count with a step either side, like a scoreboard: the number, large, and
 * a minus and a plus that go grey at the ends of the range, or both at once
 * where the count does not apply (`off`). A zero is shown as one, like every
 * other count on a board.
 */
function stepper(rule, value, { min, max, format = String, off = false }) {
  const shown = format(value);
  // Each step stops only at its own end: a count already past the other one -
  // doubles the teams no longer have room for - can always be stepped back.
  const step = (to, direction, words) => `
        <button type="button" class="settings__step" data-rule="${rule}" data-step="${direction}"
                data-value="${to}" aria-label="${escapeHtml(words)}"
                ${off || (direction === "down" ? to < min : to > max) ? "disabled" : ""}>${direction === "down" ? "−" : "+"}</button>`;
  return `
    <div class="settings__stepper">
      ${step(value - 1, "down", "Fewer")}
      <output class="settings__count" aria-live="polite">${escapeHtml(shown)}</output>
      ${step(value + 1, "up", "More")}
    </div>`;
}
