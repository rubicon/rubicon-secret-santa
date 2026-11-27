// SPDX-License-Identifier: AGPL-3.0-only
import { escapeHtml, isHttpsLink, renderLayout } from "./email-layout";

export type TemplateKind = "santa" | "draw_private" | "all_sent";

export interface Template {
  subject: string;
  body: string;
}

export type TokenValues = Partial<Record<string, string>>;

export const DEFAULT_TEMPLATES: Record<TemplateKind, Template> = {
  santa: {
    subject: "Your Secret Santa match for {{drawing_name}}",
    body:
      "Hi {{participant_name}},\n\nYou're buying for: {{recipient_name}}\n\n" +
      "Exchange date: {{exchange_date}}\nBudget: {{budget}}\n\n" +
      "See your match again any time: {{match_link}}\n\nFrom {{organizer_name}}",
  },
  draw_private: {
    subject: "{{drawing_name}}: names drawn",
    body:
      "The names for {{drawing_name}} have been drawn. {{sent_count}} of {{participant_count}} " +
      "emails sent so far. Assignments are hidden from you in this drawing.",
  },
  all_sent: {
    subject: "{{drawing_name}}: all emails sent",
    body: "All {{participant_count}} participants in {{drawing_name}} have been emailed.",
  },
};

const ORGANIZER_TOKENS = [
  "drawing_name",
  "exchange_date",
  "budget",
  "organizer_name",
  "sent_count",
  "participant_count",
] as const;

export const ALLOWED_TOKENS: Record<TemplateKind, ReadonlySet<string>> = {
  santa: new Set([
    "participant_name",
    "recipient_name",
    "drawing_name",
    "exchange_date",
    "budget",
    "match_link",
    "organizer_name",
  ]),
  draw_private: new Set(ORGANIZER_TOKENS),
  all_sent: new Set(ORGANIZER_TOKENS),
};

/** Tokens that never appear in a subject: no assignment and no link in an inbox preview. */
export const SUBJECT_FORBIDDEN: ReadonlySet<string> = new Set([
  "recipient_name",
  "pairing_list",
  "match_link",
]);

// Anything shaped like {{...}}; only {{lowercase_name}} is a real token.
const MARKER = /\{\{([^{}]*)\}\}/g;
const TOKEN_NAME = /^[a-z_]+$/;

function markers(text: string): string[] {
  return [...text.matchAll(MARKER)].map((m) => m[1]!);
}

/** Error messages for a template; an empty array means it may be saved. */
export function validateTemplate(kind: TemplateKind, t: Template): string[] {
  const allowed = ALLOWED_TOKENS[kind];
  const errors: string[] = [];
  const check = (where: "subject" | "body", text: string): void => {
    for (const name of markers(text)) {
      if (!TOKEN_NAME.test(name) || !allowed.has(name)) {
        errors.push(`The ${where} uses {{${name}}}, which is not an allowed token for this template.`);
      } else if (where === "subject" && SUBJECT_FORBIDDEN.has(name)) {
        errors.push(`The subject cannot use {{${name}}}; subjects never carry an assignment or a link.`);
      }
    }
  };
  check("subject", t.subject);
  check("body", t.body);
  if (/[\r\n]/.test(t.subject)) errors.push("The subject must be a single line.");
  return errors;
}

type Segment = { literal: string } | { token: string };

/** Split text into literal runs and real, allowed tokens. Anything else stays literal. */
function segments(text: string, usable: (name: string) => boolean): Segment[] {
  const out: Segment[] = [];
  let last = 0;
  for (const m of text.matchAll(MARKER)) {
    const name = m[1]!;
    if (!TOKEN_NAME.test(name) || !usable(name)) continue;
    if (m.index > last) out.push({ literal: text.slice(last, m.index) });
    out.push({ token: name });
    last = m.index + m[0].length;
  }
  if (last < text.length) out.push({ literal: text.slice(last) });
  return out;
}

function isBlank(value: string | undefined): boolean {
  return value === undefined || value.trim() === "";
}

/**
 * Render a template to a subject, a plain-text body and an HTML body.
 *
 * Subject: substituted values (and the template subject itself) have each run of CR/LF
 * replaced with one space. Body: html escapes every substituted value and the template's own
 * text; text carries raw values. A token not allowed for the kind (or forbidden in a subject)
 * is left as literal text, never substituted. A body line holding exactly one token whose value
 * is blank is omitted. A `match_link` becomes an anchor only when its value is an https URL.
 */
export function renderEmail(
  kind: TemplateKind,
  t: Template,
  values: TokenValues,
  appName: string,
): { subject: string; text: string; html: string } {
  const allowed = ALLOWED_TOKENS[kind];
  const oneLine = (s: string): string => s.replace(/[\r\n]+/g, " ");

  const subject = segments(t.subject, (n) => allowed.has(n) && !SUBJECT_FORBIDDEN.has(n))
    .map((s) => ("literal" in s ? oneLine(s.literal) : oneLine(values[s.token] ?? "")))
    .join("");

  const paragraphs = t.body
    .replace(/\r\n?/g, "\n")
    .split(/\n[ \t]*\n/)
    .map((paragraph) => {
      const textLines: string[] = [];
      const htmlLines: string[] = [];
      for (const line of paragraph.split("\n")) {
        const segs = segments(line, (n) => allowed.has(n));
        const tokens = segs.filter((s): s is { token: string } => "token" in s);
        if (tokens.length === 1 && isBlank(values[tokens[0]!.token])) continue;
        textLines.push(
          segs.map((s) => ("literal" in s ? s.literal : (values[s.token] ?? ""))).join(""),
        );
        htmlLines.push(
          segs
            .map((s) => {
              if ("literal" in s) return escapeHtml(s.literal);
              const value = values[s.token] ?? "";
              if (s.token === "match_link" && isHttpsLink(value)) {
                const href = escapeHtml(value);
                return `<a href="${href}" style="color:#b3202a;">${href}</a>`;
              }
              return escapeHtml(value);
            })
            .join(""),
        );
      }
      return { text: textLines.join("\n"), html: htmlLines.join("<br>") };
    })
    .filter((p) => p.text !== "" || p.html !== "");

  return {
    subject,
    text: paragraphs.map((p) => p.text).join("\n\n"),
    html: renderLayout(appName, paragraphs.map((p) => p.html)),
  };
}
