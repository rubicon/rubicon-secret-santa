// SPDX-License-Identifier: AGPL-3.0-only
import {
  HARD_MAX_PARTICIPANTS,
  MAX_BUDGET_LENGTH,
  MAX_NAME_LENGTH,
  normalizeEmail,
  type DrawingDraft,
} from "../core/validate";
import type { Delivery, OrganizerView } from "../objects/drawing";
import type { DrawingIndexEntry, SavedPerson } from "../objects/organizer";
import { html, layout, type Fragment, type SafeHtml } from "./html";

/** Field key -> message. A key is a form field name, or `form` for a message about the whole form. */
export type FieldErrors = Map<string, string>;

export interface Notice {
  tone: "ok" | "problem";
  text: string;
}

// ---------------------------------------------------------------------------------------------
// Shared pieces

const DATE_FORMAT = new Intl.DateTimeFormat("en-US", { timeZone: "UTC", year: "numeric", month: "long", day: "numeric" });

/** A timestamp as a `<time>` element; dates are shown in UTC, the zone the server keeps. */
function dateOf(ms: number): SafeHtml {
  const d = new Date(ms);
  return html`<time datetime="${d.toISOString().slice(0, 10)}">${DATE_FORMAT.format(d)}</time>`;
}

/** A stored `YYYY-MM-DD` exchange date as a `<time>` element. */
function calendarDate(value: string): SafeHtml {
  const d = new Date(`${value}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return html`${value}`;
  return html`<time datetime="${value}">${DATE_FORMAT.format(d)}</time>`;
}

function displayName(name: string, label: string | null): string {
  return label === null ? name : `${name} (${label})`;
}

function csrfField(csrf: string): SafeHtml {
  return html`<input type="hidden" name="csrf" value="${csrf}">`;
}

function errorFor(errors: FieldErrors, key: string): SafeHtml {
  const message = errors.get(key);
  return message === undefined ? html`` : html`<p class="field-error" id="e-${key}">${message}</p>`;
}

/** `aria-invalid` and `aria-describedby` for a field that has a message. */
function invalid(errors: FieldErrors, key: string): SafeHtml {
  return errors.has(key) ? html` aria-invalid="true" aria-describedby="e-${key}"` : html``;
}

function noticeBox(notice: Notice | undefined): SafeHtml {
  if (notice === undefined) return html``;
  return html`<p class="notice notice-${notice.tone}" role="status">${notice.text}</p>`;
}

function organizerPage(appName: string, title: string, main: SafeHtml): string {
  return layout({ appName, title, main, nav: "organizer" });
}

// ---------------------------------------------------------------------------------------------
// Public pages

export function homePage(appName: string): string {
  return layout({
    appName,
    title: "Home",
    main: html`<section class="lede">
<p class="kicker">A Secret Santa drawing that keeps the secret</p>
<h1>${appName}</h1>
<p>An organizer adds the people, the app draws names, and each person gets one email with the
name of the person they are buying for and a private link to look it up again. No sign-up for
participants, no ads, and everything in a drawing is deleted from the app 90 days after it is
created.</p>
<p class="actions"><a class="button-main" href="/organizer">Organizer sign-in</a>
<a class="button-quiet" href="/privacy">How your data is handled</a></p>
</section>
<section class="panel-row">
<article class="panel">
<h2>The organizer can take part</h2>
<p>In a private drawing the app never shows the organizer who gives to whom, so the organizer
can draw a name like everyone else.</p>
</article>
<article class="panel">
<h2>Deleted on a fixed date</h2>
<p>Everything in a drawing is deleted from the app 90 days after the drawing is created.</p>
</article>
<article class="panel">
<h2>Open source</h2>
<p>The code is public, so anyone can check what happens to their data, or run their own copy.</p>
</article>
</section>`,
  });
}

export function privacyPage(appName: string): string {
  return layout({
    appName,
    title: "Privacy",
    main: html`<article class="prose">
<h1>How your data is handled</h1>
<p>This page says exactly what ${appName} keeps, who can see it, and when it is gone.</p>

<h2>What is stored for each drawing</h2>
<p>For each drawing the app stores: its name, its settings (including whether two people may draw
each other), the exchange date and budget if the organizer set them, the organizer's email address
and display name, each participant's name, optional label and email address, the exclusions, who
gives to whom, and a record of each email the app sent for it (whether it was sent, failed or is
uncertain). A private link's secret is kept only until the outcome of the email that carries it
is recorded (sent, failed or uncertain); after that, only a one-way hash of it remains, which
cannot be turned back into the link. The secret sits after the <code>#</code> of the link's address, a part browsers never send
to the server, so it is never in any address the server receives.</p>

<h2>Private mode</h2>
<p>In Private mode the app never shows the organizer who gives to whom: not on any screen, in any
email, status or error message. The organizer sees names, email addresses and whether each email
was sent, and that is all.</p>
<p>This has one limit. Whoever controls the Cloudflare account this copy of the app runs on (the
account owner, or anyone allowed to deploy code to it) can technically read the app's storage,
assignments included. The app cannot hide data from the people who run it.</p>

<h2>When a drawing is deleted</h2>
<p>Everything the app stores about a drawing is deleted from the app 90 days after the drawing is
created. That date is fixed when the drawing is made and never moves. An organizer can also
delete a drawing sooner.</p>
<p>It is gone permanently within 120 days. Cloudflare keeps 30 days of point-in-time recovery
history for the storage the app uses, so for up to 30 days after deletion someone with access to
the Cloudflare account could restore it. The app never uses that recovery feature.</p>

<h2>Saved people and your organizer profile</h2>
<p>An organizer can keep a list of saved people (a name and an email address each) to pick from
when making drawings, and has a display name used in emails. These are not part of any drawing,
so the 90-day rule does not apply to them.</p>
<p>Saved people are kept until the organizer removes them; each one can be removed from the list at any time.
The organizer's profile, meaning their email address and display name, is
kept until the person running this copy of the app removes them.
The display name can be changed but not removed from within the app.</p>

<h2>Copies outside the app</h2>
<p>The deletion above covers only what the app itself stores. It does not cover emails already
delivered to participants' mailboxes, or whatever the email provider keeps in its own logs.</p>

<h2>No ads, analytics or third-party scripts</h2>
<p>The app shows no ads, has no affiliate links, runs no analytics and loads no script, font,
image or stylesheet from anyone else. Every page is served from the app itself.</p>
</article>`,
  });
}

export function matchShell(appName: string): string {
  return layout({
    appName,
    title: "Your match",
    nav: "none",
    script: "/match.js",
    main: html`<section class="match-card">
<h1>Your Secret Santa match</h1>
<p id="match-status" class="match-status" role="status">Opening your private link…</p>
<div id="match-result" hidden>
<p class="match-drawing" id="match-drawing"></p>
<p class="match-lead">You're buying for:</p>
<p class="match-recipient" id="match-recipient"></p>
<dl class="facts">
<div id="match-date-row" hidden><dt>Exchange date</dt><dd id="match-date"></dd></div>
<div id="match-budget-row" hidden><dt>Budget</dt><dd id="match-budget"></dd></div>
</dl>
<p class="actions"><button type="button" class="button-main" id="match-resend">Email this to me again</button></p>
<p id="match-resend-status" class="match-status" role="status"></p>
</div>
<noscript><p>This page needs JavaScript to read the private link from your email. The link's
secret stays in your browser and is sent only to this app.</p></noscript>
</section>`,
  });
}

export function notFoundPage(appName: string): string {
  return layout({
    appName,
    title: "Not found",
    main: html`<section class="lede"><h1>Not found</h1><p>There is nothing here.</p>
<p class="actions"><a class="button-quiet" href="/">Home</a></p></section>`,
  });
}

/** The one refusal for organizer paths. It names no one and echoes nothing from the request. */
export function forbiddenPage(appName: string): string {
  return layout({
    appName,
    title: "Not allowed",
    main: html`<section class="lede"><h1>Not allowed</h1><p>This page is only for signed-in organizers.</p>
<p class="actions"><a class="button-quiet" href="/">Home</a></p></section>`,
  });
}

/** Any unexpected error. It carries no detail of the error or the request. */
export function errorPage(appName: string): string {
  return layout({
    appName,
    title: "Something went wrong",
    main: html`<section class="lede"><h1>Something went wrong</h1><p>Please try again later.</p>
<p class="actions"><a class="button-quiet" href="/">Home</a></p></section>`,
  });
}

// ---------------------------------------------------------------------------------------------
// Organizer: profile and dashboard

function profileForm(csrf: string, value: string, errors: FieldErrors, submit: string): SafeHtml {
  return html`<form class="card form" method="post" action="/organizer/profile">
${csrfField(csrf)}
<div class="field">
<label for="f-display-name">Your name</label>
<p class="hint">Shown to participants in their emails, as the person running the drawing.</p>
<input id="f-display-name" name="displayName" maxlength="${MAX_NAME_LENGTH}" autocomplete="name" value="${value}"${invalid(errors, "displayName")}>
${errorFor(errors, "displayName")}
</div>
<p class="actions"><button type="submit" class="button-main">${submit}</button></p>
</form>`;
}

export function profilePage(o: { appName: string; csrf: string; value: string; errors: FieldErrors }): string {
  return organizerPage(
    o.appName,
    "Your name",
    html`<h1>Your name</h1>${profileForm(o.csrf, o.value, o.errors, "Save")}`,
  );
}

export function dashboardPage(o: {
  appName: string;
  csrf: string;
  displayName: string | null;
  drawings: DrawingIndexEntry[];
}): string {
  if (o.displayName === null) {
    return organizerPage(
      o.appName,
      "Welcome",
      html`<h1>Welcome</h1>
<p>Before your first drawing, tell us what to call you. Sign-in gives us your email address but no
reliable name.</p>
${profileForm(o.csrf, "", new Map(), "Continue")}`,
    );
  }
  const list =
    o.drawings.length === 0
      ? html`<p class="empty">No drawings yet.</p>`
      : html`<ul class="drawing-list">${o.drawings.map(
          (d) => html`<li class="card drawing-item">
<h2><a href="/organizer/drawings/${d.id}">${d.name}</a></h2>
<p class="meta">Created ${dateOf(d.createdAt)} · deleted automatically ${dateOf(d.deleteAt)}</p>
</li>`,
        )}</ul>`;
  return organizerPage(
    o.appName,
    "Your drawings",
    html`<h1>Your drawings</h1>
<p class="greeting">Signed in as ${o.displayName}.</p>
<p class="actions"><a class="button-main" href="/organizer/drawings/new">Create a drawing</a>
<a class="button-quiet" href="/organizer/people">Saved people</a></p>
${list}`,
  );
}

// ---------------------------------------------------------------------------------------------
// Organizer: saved people

export function peoplePage(o: {
  appName: string;
  csrf: string;
  people: SavedPerson[];
  values: { name: string; email: string };
  errors: FieldErrors;
}): string {
  const list =
    o.people.length === 0
      ? html`<p class="empty">No saved people yet.</p>`
      : html`<ul class="people-list">${o.people.map(
          (p) => html`<li class="person">
<span class="person-name">${p.name}</span> <span class="person-email">${p.email}</span>
<form method="post" action="/organizer/people/${p.id}/delete">${csrfField(o.csrf)}<button type="submit" class="button-small" aria-label="Remove ${p.name}">Remove</button></form>
</li>`,
        )}</ul>`;
  return organizerPage(
    o.appName,
    "Saved people",
    html`<h1>Saved people</h1>
<p>People you can pick when you create a drawing. They are kept until you remove them; they are
not deleted with your drawings.</p>
<section class="card">${list}</section>
<form class="card form" method="post" action="/organizer/people">
${csrfField(o.csrf)}
<h2>Add a person</h2>
<div class="field-row">
<div class="field">
<label for="f-person-name">Name</label>
<input id="f-person-name" name="name" maxlength="${MAX_NAME_LENGTH}" value="${o.values.name}"${invalid(o.errors, "name")}>
${errorFor(o.errors, "name")}
</div>
<div class="field">
<label for="f-person-email">Email address</label>
<input id="f-person-email" name="email" type="email" value="${o.values.email}"${invalid(o.errors, "email")}>
${errorFor(o.errors, "email")}
</div>
</div>
<p class="actions"><button type="submit" class="button-main">Add</button></p>
</form>`,
  );
}

// ---------------------------------------------------------------------------------------------
// Organizer: the create form

export interface PersonRow {
  name: string;
  label: string;
  email: string;
}

export interface ExclusionRow {
  a: string;
  b: string;
}

export interface DrawingForm {
  name: string;
  exchangeDate: string;
  budget: string;
  allowMutual: boolean;
  /** Saved person id -> picked, and the label typed beside it. */
  saved: Map<number, { checked: boolean; label: string }>;
  rows: PersonRow[];
  exclusions: ExclusionRow[];
}

const DEFAULT_ROWS = 6;
const DEFAULT_EXCLUSION_ROWS = 3;
/** How many blank rows "Add more rows" adds to each list. */
export const MORE_ROWS = 5;
const MAX_EXCLUSION_ROWS = 100;

function blankRows(n: number): PersonRow[] {
  return Array.from({ length: n }, () => ({ name: "", label: "", email: "" }));
}

function blankExclusions(n: number): ExclusionRow[] {
  return Array.from({ length: n }, () => ({ a: "", b: "" }));
}

export function emptyDrawingForm(): DrawingForm {
  return {
    name: "",
    exchangeDate: "",
    budget: "",
    allowMutual: false,
    saved: new Map(),
    rows: blankRows(DEFAULT_ROWS),
    exclusions: blankExclusions(DEFAULT_EXCLUSION_ROWS),
  };
}

function count(raw: string, fallback: number, max: number): number {
  if (!/^\d{1,3}$/.test(raw)) return fallback;
  return Math.min(Math.max(Number(raw), 1), max);
}

/** Read the create form. Row counts come from hidden fields and are bounded. */
export function parseDrawingForm(fd: FormData, people: SavedPerson[]): DrawingForm {
  const str = (key: string): string => {
    const value = fd.get(key);
    return typeof value === "string" ? value : "";
  };
  const picked = new Set(fd.getAll("saved").filter((v): v is string => typeof v === "string"));
  const saved = new Map<number, { checked: boolean; label: string }>();
  for (const p of people) {
    saved.set(p.id, { checked: picked.has(String(p.id)), label: str(`saved-${p.id}-label`) });
  }
  const rows = Array.from({ length: count(str("rows"), DEFAULT_ROWS, HARD_MAX_PARTICIPANTS) }, (_, i) => ({
    name: str(`p-${i}-name`),
    label: str(`p-${i}-label`),
    email: str(`p-${i}-email`),
  }));
  const exclusions = Array.from({ length: count(str("xrows"), DEFAULT_EXCLUSION_ROWS, MAX_EXCLUSION_ROWS) }, (_, k) => ({
    a: str(`x-${k}-a`),
    b: str(`x-${k}-b`),
  }));
  return {
    name: str("name"),
    exchangeDate: str("exchangeDate"),
    budget: str("budget"),
    allowMutual: fd.get("allowMutual") !== null,
    saved,
    rows,
    exclusions,
  };
}

/** The form with more blank rows in both lists, values kept. */
export function withMoreRows(form: DrawingForm): DrawingForm {
  return {
    ...form,
    rows: [...form.rows, ...blankRows(MORE_ROWS)].slice(0, HARD_MAX_PARTICIPANTS),
    exclusions: [...form.exclusions, ...blankExclusions(MORE_ROWS)].slice(0, MAX_EXCLUSION_ROWS),
  };
}

interface Slot {
  name: string;
  label: string | null;
  email: string;
  keys: { name: string; label: string; email: string };
}

export interface BuiltDraft {
  draft: DrawingDraft;
  /** Messages the form itself adds (Task 3: names and labels, which validateDraft does not check). */
  errors: FieldErrors;
  /** The form field a validateDraft `field` belongs beside. */
  keyOf(field: string): string;
}

/**
 * Turn the form into a draft. Blank rows are skipped, so a draft index is not a row number:
 * `keyOf` maps each validateDraft field back to the input it came from. Exclusions name people by
 * email address or by name (with the label, if two people share the name).
 */
export function buildDraft(form: DrawingForm, people: SavedPerson[]): BuiltDraft {
  const errors: FieldErrors = new Map();
  const add = (key: string, message: string) => {
    if (!errors.has(key)) errors.set(key, message);
  };
  const slots: Slot[] = [];
  for (const p of people) {
    const pick = form.saved.get(p.id);
    if (pick === undefined || !pick.checked) continue;
    const label = pick.label.trim();
    const labelKey = `saved-${p.id}-label`;
    if (label.length > MAX_NAME_LENGTH) add(labelKey, `The label can be at most ${MAX_NAME_LENGTH} characters.`);
    slots.push({
      name: p.name,
      label: label.length > 0 ? label : null,
      email: p.email,
      keys: { name: `saved-${p.id}`, label: labelKey, email: `saved-${p.id}` },
    });
  }
  form.rows.forEach((row, i) => {
    const name = row.name.trim();
    const label = row.label.trim();
    const email = row.email.trim();
    if (name.length === 0 && label.length === 0 && email.length === 0) return;
    const keys = { name: `p-${i}-name`, label: `p-${i}-label`, email: `p-${i}-email` };
    if (name.length === 0) add(keys.name, "Enter a name.");
    else if (name.length > MAX_NAME_LENGTH) add(keys.name, `The name can be at most ${MAX_NAME_LENGTH} characters.`);
    if (label.length > MAX_NAME_LENGTH) add(keys.label, `The label can be at most ${MAX_NAME_LENGTH} characters.`);
    slots.push({ name, label: label.length > 0 ? label : null, email, keys });
  });

  const resolve = (text: string): number | "none" | "ambiguous" => {
    const wanted = text.trim().toLowerCase();
    const byEmail = slots.flatMap((s, i) => (normalizeEmail(s.email) === wanted ? [i] : []));
    if (byEmail.length === 1) return byEmail[0]!;
    const byName = slots.flatMap((s, i) =>
      s.name.toLowerCase() === wanted || displayName(s.name, s.label).toLowerCase() === wanted ? [i] : [],
    );
    if (byName.length === 1) return byName[0]!;
    return byName.length > 1 || byEmail.length > 1 ? "ambiguous" : "none";
  };
  const exclusions: Array<[number, number]> = [];
  const exclusionKeys: string[] = [];
  form.exclusions.forEach((row, k) => {
    const a = row.a.trim();
    const b = row.b.trim();
    if (a.length === 0 && b.length === 0) return;
    const key = `x-${k}`;
    if (a.length === 0 || b.length === 0) {
      add(key, "Name both people.");
      return;
    }
    const ra = resolve(a);
    const rb = resolve(b);
    if (ra === "ambiguous" || rb === "ambiguous") {
      add(key, "More than one person has this name; use their email address instead.");
    } else if (ra === "none" || rb === "none") {
      add(key, "No one in this drawing has this name or email address.");
    } else {
      exclusions.push([ra, rb]);
      exclusionKeys.push(key);
    }
  });

  const draft: DrawingDraft = {
    name: form.name,
    mode: "private",
    allowMutual: form.allowMutual,
    exchangeDate: form.exchangeDate.trim().length > 0 ? form.exchangeDate.trim() : null,
    budget: form.budget.trim().length > 0 ? form.budget.trim() : null,
    participants: slots.map((s) => ({ name: s.name, label: s.label, email: s.email })),
    exclusions,
  };

  const keyOf = (field: string): string => {
    const participant = /^participants\[(\d+)\](?:\.(name|label|email))?$/.exec(field);
    if (participant !== null) {
      const slot = slots[Number(participant[1])];
      if (slot === undefined) return "participants";
      return slot.keys[(participant[2] as "name" | "label" | "email" | undefined) ?? "email"];
    }
    const exclusion = /^exclusions\[(\d+)\]$/.exec(field);
    if (exclusion !== null) return exclusionKeys[Number(exclusion[1])] ?? "exclusions";
    if (["name", "budget", "exchangeDate", "allowMutual", "participants", "exclusions"].includes(field)) return field;
    return "form";
  };

  return { draft, errors, keyOf };
}

/** Keys rendered at the top of the form, because they belong to no single input. */
const FORM_LEVEL_KEYS = ["form", "exclusions", "mode"];

export function newDrawingPage(o: {
  appName: string;
  csrf: string;
  people: SavedPerson[];
  form: DrawingForm;
  errors: FieldErrors;
}): string {
  const { form, errors } = o;
  const formLevel = FORM_LEVEL_KEYS.filter((k) => errors.has(k));
  const summary =
    errors.size === 0
      ? html``
      : html`<div class="notice notice-problem" role="alert">
<p>Nothing was created. Please fix the ${errors.size === 1 ? "problem" : "problems"} marked below.</p>
${formLevel.map((k) => errorFor(errors, k))}
</div>`;

  const saved =
    o.people.length === 0
      ? html``
      : html`<fieldset class="card">
<legend>From your saved people</legend>
<ul class="pick-list">${o.people.map((p) => {
          const pick = form.saved.get(p.id) ?? { checked: false, label: "" };
          const labelKey = `saved-${p.id}-label`;
          return html`<li class="pick">
<input type="checkbox" id="f-saved-${p.id}" name="saved" value="${p.id}"${pick.checked ? html` checked` : ""}>
<label for="f-saved-${p.id}">${p.name} <span class="person-email">${p.email}</span></label>
<label class="pick-label" for="f-${labelKey}">Label (optional)</label>
<input id="f-${labelKey}" name="${labelKey}" maxlength="${MAX_NAME_LENGTH}" value="${pick.label}"${invalid(errors, labelKey)}>
${errorFor(errors, labelKey)}
${errorFor(errors, `saved-${p.id}`)}
</li>`;
        })}</ul>
</fieldset>`;

  const rows = form.rows.map((row, i) => {
    const k = { name: `p-${i}-name`, label: `p-${i}-label`, email: `p-${i}-email` };
    return html`<fieldset class="person-row">
<legend>Person ${i + 1}</legend>
<div class="field"><label for="f-${k.name}">Name</label>
<input id="f-${k.name}" name="${k.name}" maxlength="${MAX_NAME_LENGTH}" value="${row.name}"${invalid(errors, k.name)}>
${errorFor(errors, k.name)}</div>
<div class="field"><label for="f-${k.label}">Label (optional)</label>
<input id="f-${k.label}" name="${k.label}" maxlength="${MAX_NAME_LENGTH}" value="${row.label}"${invalid(errors, k.label)}>
${errorFor(errors, k.label)}</div>
<div class="field"><label for="f-${k.email}">Email address</label>
<input id="f-${k.email}" name="${k.email}" type="email" value="${row.email}"${invalid(errors, k.email)}>
${errorFor(errors, k.email)}</div>
</fieldset>`;
  });

  const exclusionRows = form.exclusions.map((row, k) => {
    const key = `x-${k}`;
    return html`<fieldset class="exclusion-row">
<legend>Exclusion ${k + 1}</legend>
<div class="field"><label for="f-${key}-a">Person</label>
<input id="f-${key}-a" name="${key}-a" value="${row.a}"${invalid(errors, key)}></div>
<div class="field"><label for="f-${key}-b">and person</label>
<input id="f-${key}-b" name="${key}-b" value="${row.b}"${invalid(errors, key)}></div>
${errorFor(errors, key)}
</fieldset>`;
  });

  return organizerPage(
    o.appName,
    "Create a drawing",
    html`<p class="crumb"><a href="/organizer">Your drawings</a></p>
<h1>Create a drawing</h1>
<form class="form" method="post" action="/organizer/drawings" novalidate>
${csrfField(o.csrf)}
<input type="hidden" name="rows" value="${form.rows.length}">
<input type="hidden" name="xrows" value="${form.exclusions.length}">
${summary}
<section class="card">
<h2>The drawing</h2>
<div class="field"><label for="f-name">Name</label>
<input id="f-name" name="name" maxlength="${MAX_NAME_LENGTH}" value="${form.name}"${invalid(errors, "name")}>
${errorFor(errors, "name")}</div>
<div class="field-row">
<div class="field"><label for="f-exchange-date">Exchange date (optional)</label>
<input id="f-exchange-date" name="exchangeDate" type="date" value="${form.exchangeDate}"${invalid(errors, "exchangeDate")}>
${errorFor(errors, "exchangeDate")}</div>
<div class="field"><label for="f-budget">Budget (optional)</label>
<input id="f-budget" name="budget" maxlength="${MAX_BUDGET_LENGTH}" value="${form.budget}"${invalid(errors, "budget")}>
${errorFor(errors, "budget")}</div>
</div>
<p class="mode-note"><strong>Private mode.</strong> Assignments are hidden from you in this drawing,
so you can take part yourself.</p>
<div class="field check">
<input type="checkbox" id="f-allow-mutual" name="allowMutual"${form.allowMutual ? html` checked` : ""}${invalid(errors, "allowMutual")}>
<label for="f-allow-mutual">Allow two people to draw each other</label>
${errorFor(errors, "allowMutual")}
</div>
<p class="hint">Left off, everyone forms one chain (A gives to B, B to C, and so on back to A), which
needs at least three people.</p>
</section>
<section class="card">
<h2>Who is taking part</h2>
<p class="hint">Use a label, such as "aunt" or "from work", to tell apart two people with the same
name: each person is told their recipient by name.</p>
${errorFor(errors, "participants")}
${saved}
${rows}
</section>
<section class="card">
<h2>Exclusions (optional)</h2>
<p class="hint">Two people who must not give to each other, such as a couple. Name each one by name
or email address, as entered above.</p>
${exclusionRows}
</section>
<p class="actions"><button type="submit" class="button-main">Create drawing</button>
<button type="submit" class="button-quiet" name="more" value="1">Add more rows</button></p>
</form>`,
  );
}

// ---------------------------------------------------------------------------------------------
// Organizer: one drawing

const DELIVERY_TEXT: Record<Delivery, string> = {
  not_sent: "Not sent yet",
  sending: "Sending",
  sent: "Sent",
  failed: "Failed",
  uncertain: "Uncertain: it may not have arrived",
};

const FAILURE_TEXT: Record<string, string> = {
  E_ORGANIZER_DAILY_CAP: "your daily email limit was reached",
  E_CONFIG: "the email settings of this app are incomplete; tell the person who runs it",
  E_RELAY_REFUSED: "the address was refused",
  E_BUILD_FAILED: "the email could not be put together",
  // Spec section 10: tell the organizer to resend later, or that the address is suppressed.
  E_DAILY_LIMIT_EXCEEDED: "the daily sending limit was reached; resend later",
  E_RECIPIENT_SUPPRESSED: "this address is suppressed and cannot receive email",
};

function deliveryCell(delivery: Delivery, failure: string | null): SafeHtml {
  const reason = failure === null ? "" : (FAILURE_TEXT[failure] ?? `error ${failure}`);
  return html`<span class="status status-${delivery}">${DELIVERY_TEXT[delivery]}</span>${
    reason === "" ? "" : html` <span class="status-reason">(${reason})</span>`
  }`;
}

/**
 * `organizerEmails` (defined from spec 9, "Confirmation emails to the organizer"): the state of the
 * emails the app sends to the organizer about the current assignment (the draw confirmation and the
 * all-sent confirmation), never of the participants' emails.
 */
const ORGANIZER_EMAILS_TEXT: Record<OrganizerView["organizerEmails"], string> = {
  none: "No confirmation email has been sent to you yet.",
  all_sent: "Every confirmation email to you so far has been sent.",
  some_failed: "A confirmation email to you failed or may not have arrived.",
};

function factList(rows: Array<[string, Fragment]>): SafeHtml {
  return html`<dl class="facts">${rows.map(([term, value]) => html`<div><dt>${term}</dt><dd>${value}</dd></div>`)}</dl>`;
}

function deleteSection(csrf: string, id: string, deleteAt: number): SafeHtml {
  return html`<section class="card card-danger">
<h2>Delete now</h2>
<p>Deletes this drawing and everything in it at once, instead of on ${dateOf(deleteAt)}.</p>
<form method="post" action="/organizer/drawings/${id}/delete">${csrfField(csrf)}
<button type="submit" class="button-danger">Delete now</button></form>
</section>`;
}

export function drawingPage(o: {
  appName: string;
  csrf: string;
  id: string;
  view: OrganizerView;
  drawKey: string;
  notice?: Notice;
}): string {
  const { view, id } = o;
  const facts: Array<[string, Fragment]> = [];
  if (view.exchangeDate !== null) facts.push(["Exchange date", calendarDate(view.exchangeDate)]);
  if (view.budget !== null) facts.push(["Budget", view.budget]);
  facts.push(["Deleted automatically", dateOf(view.deleteAt)]);

  const drawForm = view.drawn
    ? html``
    : html`<section class="card card-feature">
<h2>Ready to draw</h2>
<p>Drawing picks everyone's recipient and emails each person their own, with a private link. You
will not see who anyone has.</p>
<form method="post" action="/organizer/drawings/${id}/draw">${csrfField(o.csrf)}
<input type="hidden" name="key" value="${o.drawKey}">
<button type="submit" class="button-main">Draw</button></form>
</section>`;

  const resendHead = view.drawn ? html`<th scope="col"><span class="visually-hidden">Resend</span></th>` : "";
  const rows = view.participants.map((p) => {
    const who = displayName(p.name, p.label);
    const resend = view.drawn
      ? html`<td><form method="post" action="/organizer/drawings/${id}/resend">${csrfField(o.csrf)}
<input type="hidden" name="target" value="${p.id}">
<button type="submit" class="button-small" aria-label="Resend to ${who}">Resend</button></form></td>`
      : "";
    return html`<tr><th scope="row">${who}</th><td>${p.email}</td><td>${deliveryCell(p.delivery, p.failure)}</td>${resend}</tr>`;
  });

  const afterDraw = view.drawn
    ? html`<form class="actions" method="post" action="/organizer/drawings/${id}/resend">${csrfField(o.csrf)}
<input type="hidden" name="target" value="failed">
<button type="submit" class="button-quiet">Resend all failed or uncertain</button></form>
<section class="card">
<h2>Your confirmation emails</h2>
<p>The app emails you about this drawing with counts only, never who has whom.</p>
<p class="status-line">${ORGANIZER_EMAILS_TEXT[view.organizerEmails]}</p>
</section>`
    : html``;

  return organizerPage(
    o.appName,
    view.name,
    html`<p class="crumb"><a href="/organizer">Your drawings</a></p>
<h1>${view.name}</h1>
<p class="privacy-note"><strong>Private mode.</strong> Assignments are hidden from you in this drawing.</p>
${noticeBox(o.notice)}
${factList(facts)}
${drawForm}
<section class="card">
<h2>Participants</h2>
<div class="table-wrap"><table>
<thead><tr><th scope="col">Name</th><th scope="col">Email address</th><th scope="col">Email</th>${resendHead}</tr></thead>
<tbody>${rows}</tbody>
</table></div>
${afterDraw}
</section>
${deleteSection(o.csrf, id, view.deleteAt)}`,
  );
}

/** Ruling O: an admin on another organizer's drawing sees its name, dates and Delete now only. */
export function adminDrawingPage(o: {
  appName: string;
  csrf: string;
  id: string;
  name: string;
  createdAt: number;
  deleteAt: number;
}): string {
  return organizerPage(
    o.appName,
    o.name,
    html`<p class="crumb"><a href="/organizer">Your drawings</a></p>
<h1>${o.name}</h1>
<p class="privacy-note">You are viewing another organizer's drawing as the admin. Its participants
and emails are not shown.</p>
${factList([
  ["Created", dateOf(o.createdAt)],
  ["Deleted automatically", dateOf(o.deleteAt)],
])}
${deleteSection(o.csrf, o.id, o.deleteAt)}`,
  );
}

/** An entry in the organizer's own list whose create did not finish (review I1, residual 2). */
export function notCreatedPage(o: { appName: string; csrf: string; id: string; entry: DrawingIndexEntry }): string {
  return organizerPage(
    o.appName,
    o.entry.name,
    html`<p class="crumb"><a href="/organizer">Your drawings</a></p>
<h1>${o.entry.name}</h1>
<p>This drawing could not be created. Delete it to remove it from your drawings list.</p>
${factList([
  ["Created", dateOf(o.entry.createdAt)],
  ["Deleted automatically", dateOf(o.entry.deleteAt)],
])}
${deleteSection(o.csrf, o.id, o.entry.deleteAt)}`,
  );
}

export function deleteConfirmPage(o: { appName: string; csrf: string; id: string; name: string }): string {
  return organizerPage(
    o.appName,
    "Delete drawing",
    html`<p class="crumb"><a href="/organizer/drawings/${o.id}">Back to the drawing</a></p>
<section class="card card-danger">
<h1>Delete ${o.name}?</h1>
<p>This deletes the drawing, its participants, the assignment and every private link now. It
cannot be undone. Emails already sent stay in people's mailboxes.</p>
<form method="post" action="/organizer/drawings/${o.id}/delete">${csrfField(o.csrf)}
<input type="hidden" name="confirm" value="yes">
<p class="actions"><button type="submit" class="button-danger">Yes, delete it now</button>
<a class="button-quiet" href="/organizer/drawings/${o.id}">Keep it</a></p></form>
</section>`,
  );
}
