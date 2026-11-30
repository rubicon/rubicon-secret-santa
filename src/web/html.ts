// SPDX-License-Identifier: AGPL-3.0-only

const ESCAPES: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

/** Escape text for an HTML element body or a quoted attribute value. */
export function escapeHtml(s: string): string {
  return String(s).replace(/[&<>"']/g, (c) => ESCAPES[c]!);
}

const TRUSTED: unique symbol = Symbol("trusted markup");

/** Markup built only by the `html` template below; anything else interpolated into it is escaped. */
export interface SafeHtml {
  readonly [TRUSTED]: true;
  readonly markup: string;
}

/** What may be interpolated into `html`: text (escaped), markup from `html`, lists, or nothing. */
export type Fragment = SafeHtml | string | number | null | undefined | false | readonly Fragment[];

function isSafe(value: unknown): value is SafeHtml {
  return typeof value === "object" && value !== null && TRUSTED in value;
}

function render(value: Fragment): string {
  if (value === null || value === undefined || value === false) return "";
  if (Array.isArray(value)) return (value as readonly Fragment[]).map(render).join("");
  if (isSafe(value)) return value.markup;
  return escapeHtml(String(value));
}

/**
 * A tagged template that escapes every interpolated value unless it is itself markup from this
 * template. The literal parts are the only raw HTML, so no data reaches a page unescaped.
 */
export function html(strings: TemplateStringsArray, ...values: Fragment[]): SafeHtml {
  let markup = strings[0]!;
  values.forEach((value, i) => {
    markup += render(value) + strings[i + 1]!;
  });
  return { [TRUSTED]: true, markup };
}

export type NavKind = "public" | "organizer" | "none";

export interface LayoutOptions {
  /** The configured display name of this deployment. */
  appName: string;
  title: string;
  main: SafeHtml;
  nav?: NavKind;
  /** A script under public/, loaded from the app's own origin. */
  script?: "/match.js";
}

function navLinks(kind: NavKind): SafeHtml {
  if (kind === "none") return html``;
  const links: Array<[string, string]> =
    kind === "organizer"
      ? [
          ["/organizer", "Your drawings"],
          ["/organizer/people", "Saved people"],
          ["/organizer/profile", "Your name"],
          ["/privacy", "Privacy"],
        ]
      : [
          ["/privacy", "Privacy"],
          ["/organizer", "Organizer sign-in"],
        ];
  return html`<nav class="masthead-links" aria-label="Main">${links.map(
    ([href, label]) => html`<a href="${href}">${label}</a>`,
  )}</nav>`;
}

/**
 * The one page layout. Semantic and readable without the stylesheet; the stylesheet and the
 * optional script are the app's own files, so the CSP (`'self'` only) holds with no exceptions.
 */
export function layout(o: LayoutOptions): string {
  const page = html`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${o.title} · ${o.appName}</title>
<link rel="stylesheet" href="/style.css">
${o.script === undefined ? "" : html`<script src="${o.script}" defer></script>`}
</head>
<body>
<a class="jump-to-content" href="#main">Skip to content</a>
<header class="masthead">
<div class="masthead-inner">
<a class="wordmark" href="/">${o.appName}</a>
${navLinks(o.nav ?? "public")}
</div>
</header>
<main class="sheet" id="main">
${o.main}
</main>
<footer class="colophon">
<p>${o.appName} · free and open source · no ads, no tracking · <a href="/privacy">How your data is handled</a></p>
</footer>
</body>
</html>
`;
  return page.markup;
}

const HTML_TYPE = { "Content-Type": "text/html; charset=utf-8" };

export function htmlResponse(body: string, status = 200): Response {
  return new Response(body, { status, headers: HTML_TYPE });
}
