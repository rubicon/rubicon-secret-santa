// SPDX-License-Identifier: AGPL-3.0-only

export const MAX_NAME_LENGTH = 60;
export const MAX_BUDGET_LENGTH = 60;
export const MAX_EMAIL_LENGTH = 254;
export const HARD_MAX_PARTICIPANTS = 100;

export interface DrawingDraft {
  name: string;
  mode: "private";
  allowMutual: boolean;
  exchangeDate: string | null;
  budget: string | null;
  participants: Array<{ name: string; label: string | null; email: string }>;
  exclusions: Array<[number, number]>;
}

export type ValidationError = { field: string; message: string };

export function normalizeEmail(raw: string): string {
  return raw.trim().toLowerCase();
}

export function isWellFormedEmail(email: string): boolean {
  if (email.length === 0 || email.length > MAX_EMAIL_LENGTH) return false;
  if (/[\s\u0000-\u001f\u007f]/.test(email)) return false;
  const parts = email.split("@");
  if (parts.length !== 2) return false;
  const [local, domain] = parts as [string, string];
  if (local.length === 0) return false;
  const dot = domain.indexOf(".");
  return dot > 0 && dot < domain.length - 1;
}

function isRealDate(value: string): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!m) return false;
  const [year, month, day] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const d = new Date(Date.UTC(year, month - 1, day));
  return d.getUTCFullYear() === year && d.getUTCMonth() === month - 1 && d.getUTCDate() === day;
}

function displayIdentity(p: { name: string; label: string | null }): string {
  const label = (p.label ?? "").trim().toLowerCase();
  return JSON.stringify([p.name.trim().toLowerCase(), label]);
}

export function validateDraft(draft: DrawingDraft, maxParticipants: number): ValidationError[] {
  const errors: ValidationError[] = [];
  const add = (field: string, message: string) => errors.push({ field, message });
  const cap = Math.min(maxParticipants, HARD_MAX_PARTICIPANTS);

  const name = draft.name.trim();
  if (name.length === 0) add("name", "Give the drawing a name.");
  else if (name.length > MAX_NAME_LENGTH) {
    add("name", `The name can be at most ${MAX_NAME_LENGTH} characters.`);
  }

  if (draft.budget !== null && draft.budget.length > MAX_BUDGET_LENGTH) {
    add("budget", `The budget can be at most ${MAX_BUDGET_LENGTH} characters.`);
  }

  if (draft.exchangeDate !== null && !isRealDate(draft.exchangeDate)) {
    add("exchangeDate", "The exchange date must be a real date in YYYY-MM-DD form.");
  }

  if (draft.mode !== "private") add("mode", "Only Private mode is available.");

  const people = draft.participants;
  const minimum = draft.allowMutual ? 2 : 3;
  if (people.length < minimum) {
    add("participants", `A drawing needs at least ${minimum} participants.`);
  } else if (people.length > cap) {
    add("participants", `A drawing can have at most ${cap} participants.`);
  }

  const emails = new Set<string>();
  const identities = new Set<string>();
  people.forEach((p, i) => {
    const email = normalizeEmail(p.email);
    if (!isWellFormedEmail(email)) {
      add(`participants[${i}].email`, "Enter a valid email address.");
    } else if (emails.has(email)) {
      add(`participants[${i}].email`, "This email address is already in the drawing.");
    } else {
      emails.add(email);
    }

    const identity = displayIdentity(p);
    if (identities.has(identity)) {
      add(`participants[${i}].label`, "Two participants share a name; give this one a distinguishing label.");
    } else {
      identities.add(identity);
    }
  });

  draft.exclusions.forEach(([a, b], k) => {
    const valid = (x: number) => Number.isInteger(x) && x >= 0 && x < people.length;
    if (!valid(a) || !valid(b)) {
      add(`exclusions[${k}]`, "An exclusion must name participants in this drawing.");
    } else if (a === b) {
      add(`exclusions[${k}]`, "A participant cannot be excluded from themselves.");
    }
  });

  return errors;
}
