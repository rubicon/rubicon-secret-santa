// SPDX-License-Identifier: AGPL-3.0-only

export const MAX_NAME_LENGTH = 60;
export const MAX_BUDGET_LENGTH = 60;
export const MAX_EMAIL_LENGTH = 254;
export const HARD_MAX_PARTICIPANTS = 100;

/** How the app shows a date: in UTC, the zone the server keeps. */
export const DATE_FORMAT = new Intl.DateTimeFormat("en-US", { timeZone: "UTC", year: "numeric", month: "long", day: "numeric" });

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

/**
 * Every problem with `draft`. With `deleteAt`, the drawing's deletion time, an exchange date on or
 * after the deletion date (in UTC, as dates are shown) is refused (review M5).
 */
export function validateDraft(draft: DrawingDraft, maxParticipants: number, deleteAt?: number): ValidationError[] {
  const errors: ValidationError[] = [];
  const add = (field: string, message: string) => errors.push({ field, message });
  const cap = Math.min(maxParticipants, HARD_MAX_PARTICIPANTS);

  // Callers may pass unparsed JSON, so every field is checked at runtime and nothing here throws.
  if (typeof draft !== "object" || draft === null) {
    add("draft", "The drawing must be an object.");
    return errors;
  }

  if (typeof draft.name !== "string") add("name", "Give the drawing a name.");
  else {
    const name = draft.name.trim();
    if (name.length === 0) add("name", "Give the drawing a name.");
    else if (name.length > MAX_NAME_LENGTH) {
      add("name", `The name can be at most ${MAX_NAME_LENGTH} characters.`);
    }
  }

  if (draft.budget !== null) {
    if (typeof draft.budget !== "string") add("budget", "The budget must be text.");
    else if (draft.budget.length > MAX_BUDGET_LENGTH) {
      add("budget", `The budget can be at most ${MAX_BUDGET_LENGTH} characters.`);
    }
  }

  if (draft.exchangeDate !== null) {
    if (typeof draft.exchangeDate !== "string" || !isRealDate(draft.exchangeDate)) {
      add("exchangeDate", "The exchange date must be a real date in YYYY-MM-DD form.");
    } else if (deleteAt !== undefined && draft.exchangeDate >= new Date(deleteAt).toISOString().slice(0, 10)) {
      add("exchangeDate", `The exchange date must be before the deletion date, ${DATE_FORMAT.format(deleteAt)}.`);
    }
  }

  if (draft.mode !== "private") add("mode", "Only Private mode is available.");

  if (typeof draft.allowMutual !== "boolean") {
    add("allowMutual", "The pairs setting must be true or false.");
  }

  const people: unknown = draft.participants;
  let count: number | null = null;
  if (!Array.isArray(people)) {
    add("participants", "Participants must be a list.");
  } else {
    count = people.length;
    const minimum = draft.allowMutual === false ? 3 : 2;
    if (count < minimum) {
      add("participants", `A drawing needs at least ${minimum} participants.`);
    } else if (count > cap) {
      add("participants", `A drawing can have at most ${cap} participants.`);
    }

    const emails = new Set<string>();
    const identities = new Set<string>();
    people.forEach((p: unknown, i: number) => {
      if (typeof p !== "object" || p === null) {
        add(`participants[${i}]`, "Each participant needs a name and an email address.");
        return;
      }
      const { name, label, email } = p as Record<string, unknown>;

      if (typeof email !== "string") {
        add(`participants[${i}].email`, "Enter a valid email address.");
      } else {
        const normalized = normalizeEmail(email);
        if (!isWellFormedEmail(normalized)) {
          add(`participants[${i}].email`, "Enter a valid email address.");
        } else if (emails.has(normalized)) {
          add(`participants[${i}].email`, "This email address is already in the drawing.");
        } else {
          emails.add(normalized);
        }
      }

      // The create form's rules (buildDraft), so the Drawing object enforces them too (review M8).
      const nameOk = typeof name === "string";
      if (!nameOk || name.trim().length === 0) add(`participants[${i}].name`, "Enter a name.");
      else if (name.trim().length > MAX_NAME_LENGTH) {
        add(`participants[${i}].name`, `The name can be at most ${MAX_NAME_LENGTH} characters.`);
      }
      const labelOk = label === null || label === undefined || typeof label === "string";
      if (!labelOk) add(`participants[${i}].label`, "The label must be text.");
      else if (typeof label === "string" && label.trim().length > MAX_NAME_LENGTH) {
        add(`participants[${i}].label`, `The label can be at most ${MAX_NAME_LENGTH} characters.`);
      }
      if (nameOk && labelOk) {
        const identity = displayIdentity({ name, label: (label as string | null | undefined) ?? null });
        if (identities.has(identity)) {
          add(
            `participants[${i}].label`,
            "Two participants share a name; give this one a distinguishing label.",
          );
        } else {
          identities.add(identity);
        }
      }
    });
  }

  if (!Array.isArray(draft.exclusions)) {
    add("exclusions", "Exclusions must be a list.");
  } else {
    (draft.exclusions as unknown[]).forEach((entry, k) => {
      if (!Array.isArray(entry) || entry.length !== 2) {
        add(`exclusions[${k}]`, "An exclusion must name two participants.");
        return;
      }
      const [a, b] = entry as unknown[];
      const valid = (x: unknown) =>
        typeof x === "number" && Number.isInteger(x) && x >= 0 && (count === null || x < count);
      if (!valid(a) || !valid(b)) {
        add(`exclusions[${k}]`, "An exclusion must name participants in this drawing.");
      } else if (a === b) {
        add(`exclusions[${k}]`, "A participant cannot be excluded from themselves.");
      }
    });
  }

  return errors;
}
