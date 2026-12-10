/**
 * A league's own sheet: its name, its code, and the rules it runs on.
 *
 * The gear beside the league picker opens a modal `<dialog>` holding
 * everything about a league that is not a pick. The code and the link to join
 * by are at the top, because handing those out is the most common reason to
 * open it, and the name is edited in place there; adding a pool, and taking a
 * pool or the league down, sit with them, since all of it is about the league
 * itself rather than about how it is played. Those stay put. Only the rules scroll -
 * which weeks of the season it runs over, how many picks a week and for how
 * many of those weeks, which conferences a college season picks from, how many
 * buy backs, which weeks a buy back can cover, and whether the playoffs carry
 * the regular season's picks over. Native dialog, so the focus
 * trap, the backdrop, Esc and the top layer are the platform's rather than
 * three hundred lines of ours.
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
 * Which question the league's box is asking: "add" (which pool to add),
 * "remove" or "delete" (each waiting on its second tap), or null for none.
 */
let danger = null;
/** The pool picked in the add question; null until one is tapped (chosenToAdd). */
let adding = null;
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
 * @param {(kind:string) => void} [handlers.onAddPool] Add a pool the league
 *   does not run yet, for everyone in it. Picked here before it is called.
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
    onAddPool,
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
    onAddPool: onAddPool ?? (() => {}),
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
        <div class="settings__body"></div>
        <div class="settings__foot">
          <button type="button" class="settings__btn settings__btn--quiet settings__cancel">Cancel</button>
          <button type="button" class="settings__btn settings__btn--go settings__save">Save rules</button>
        </div>
      </form>
    </dialog>`;

  const dialog = root.querySelector(".settings");
  const form = root.querySelector(".settings__form");
  const name = root.querySelector(".settings__name");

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
    adding = null;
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
  // pinned head and the rules in the part that scrolls, and both are rebuilt
  // by the same paint.
  form.addEventListener("click", (event) => {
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
    adding = null;
  });
}

/**
 * Adding a pool, removing one and deleting the league, each in two taps: the
 * first turns the button into a question, the second acts and shuts the sheet.
 * Each is for everyone in the league, which is why a question is asked at all -
 * and asked in place, in the sheet's own words, rather than in a browser dialog
 * that would look like nothing else on the board. The add question is also
 * which pool: a tap on one picks it (`pick`), and the go button says which.
 */
function takeDown(root, dialog, step, picked = null) {
  const { league, kind } = current;
  switch (step) {
    case "add":
    case "remove":
    case "delete":
      danger = step;
      adding = null;
      paint(root);
      break;
    case "pick":
      adding = picked;
      paint(root);
      break;
    case "cancel":
      danger = null;
      adding = null;
      paint(root);
      break;
    // A board for the new pool opens once the sheet has gone, like a removal.
    case "confirm-add": {
      const chosen = chosenToAdd();
      danger = null;
      adding = null;
      draft = null;
      if (chosen) closeDialog(dialog).then(() => current.onAddPool(chosen));
      break;
    }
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

/** The pools a league could add: every kind it does not run yet, in the registry's order. */
function poolsToAdd(league) {
  const running = new Set(league?.kinds ?? []);
  return KIND_IDS.filter((id) => !running.has(id));
}

/**
 * The pool the add question has picked: the one tapped, or until one is, the
 * other season played the same way as the pool on the board - an NFL winners
 * league adding college is adding College winners far more often than it is
 * adding NFL losers - and failing that the first there is.
 */
function chosenToAdd() {
  const missing = poolsToAdd(current?.league);
  if (missing.includes(adding)) return adding;
  const objective = POOL_KINDS[current?.kind]?.objective;
  return missing.find((id) => POOL_KINDS[id].objective === objective) ?? missing[0] ?? null;
}

/**
 * Adding a pool, taking a pool out of the league, and taking the league down.
 * Pinned in the head with the name and the code, because all of it is about
 * the league rather than about how it is played, and because a button that
 * ends a league for everyone in it should not be something you have to go
 * looking for at the bottom of a scroll. The last pool cannot go on its own - a
 * league with no board is nothing to open - so that button waits for the
 * league to be deleted instead, and says so on itself rather than in a line
 * under the pair; a league already running every pool has none to add, and
 * that button says so the same way.
 */
function takeDownMarkup() {
  const { league, kind } = current;
  const pool = POOL_KINDS[kind];
  const name = league?.name ?? "this league";
  const last = (league?.kinds?.length ?? 1) <= 1;
  const missing = poolsToAdd(league);
  const chosen = chosenToAdd();

  if (danger === "add" && chosen) {
    return `
    <div class="settings__danger">
      <p class="settings__danger-ask">
        Add a pool to ${escapeHtml(name)}, for everyone in it.
      </p>
      <div class="settings__choices settings__choices--pools" role="group" aria-label="Pool to add">
        ${missing
          .map(
            (id) => `
        <button type="button" class="settings__week" data-danger="pick" data-kind="${id}"
                aria-pressed="${id === chosen}">${escapeHtml(POOL_KINDS[id].label)}</button>`,
          )
          .join("")}
      </div>
      <div class="settings__danger-row">
        <button type="button" class="settings__btn settings__btn--go"
                data-danger="confirm-add">Add ${escapeHtml(POOL_KINDS[chosen].label)}</button>
        <button type="button" class="settings__btn settings__btn--quiet"
                data-danger="cancel">Not now</button>
      </div>
    </div>`;
  }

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
        <button type="button" class="settings__btn settings__btn--quiet" data-danger="add"
                ${missing.length ? "" : "disabled"}
                title="${missing.length ? "Add a pool to the league, for everyone in it" : "The league already runs every pool there is"}"
                >Add a pool</button>
      </div>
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
  // every pill in the row.
  const body = root.querySelector(".settings__body");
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

  paintTake(root, open);

  for (const control of root.querySelectorAll(".settings__body [data-rule]")) {
    if (!canWrite) control.disabled = true;
  }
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
  const siblings = [...root.querySelectorAll(`.settings__body [data-rule="${rule}"]`)];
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
 * and the new-league sheet in ui/home.js): the run and the counts as steppers
 * - start week, end week, picks a week, how many weeks take two, buy backs -
 * and as pills the conferences a college regular season picks from, the weeks
 * a buy back can cover and, last, whether the playoffs carry the regular
 * season's picks over.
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
    ${
      choices
        ? group({
            key: `${scope}conferences`,
            legend: "Conferences",
            stack: true,
            off: !hasRegular,
            controls: pills(
              "conferences",
              choices.map((conference) => ({
                value: conference,
                label: conference,
                on: (rules.conferences ?? choices).includes(conference),
              })),
              !hasRegular,
            ),
          })
        : ""
    }
    ${group({
      key: `${scope}buyBacks`,
      legend: "Buy backs",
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
    ${group({
      key: `${scope}freshPlayoffs`,
      legend: "Playoff picks",
      stack: true,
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
  // A pool to add that has since been added from another phone leaves the
  // question with nothing to ask.
  if (danger === "add" && !chosenToAdd()) danger = null;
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
 * greyed out whole, its name with it.
 */
export function group({ legend, controls, key, stack = false, off = false }) {
  return `
    <div class="settings__group${stack ? " settings__group--stack" : ""}${off ? " is-off" : ""}"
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
