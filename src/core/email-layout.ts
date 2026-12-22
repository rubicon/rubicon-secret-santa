// SPDX-License-Identifier: AGPL-3.0-only

/** Escape text for an HTML text node or a double-quoted attribute value. */
export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** True only for an absolute https URL with no whitespace or control characters. */
export function isHttpsLink(value: string): boolean {
  return /^https:\/\/[^\s\u0000-\u001f\u007f]+$/.test(value);
}

const FONT = "-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif";

/** A clickable segment of a paragraph. Rendered as an anchor only if `href` is https. */
export interface LayoutLink {
  href: string;
  label: string;
}

/** One paragraph: plain-text runs (a "\n" becomes a line break) and link segments. */
export type LayoutParagraph = Array<string | LayoutLink>;

function renderRun(run: string | LayoutLink): string {
  if (typeof run === "string") return escapeHtml(run).replace(/\r?\n/g, "<br>");
  const label = escapeHtml(run.label);
  if (!isHttpsLink(run.href)) return label;
  return `<a href="${escapeHtml(run.href)}" style="color:#b3202a;">${label}</a>`;
}

/**
 * The fixed, app-controlled HTML email layout: table-based, inline styles, no remote assets.
 *
 * Takes plain data only and escapes everything itself: `appName`, every text run and every
 * link label and href. No argument is ever treated as HTML.
 */
export function renderLayout(appName: string, paragraphs: LayoutParagraph[]): string {
  const name = escapeHtml(appName);
  const rows = paragraphs
    .map(
      (p) =>
        `<tr><td style="padding:0 32px 16px 32px;font-family:${FONT};font-size:16px;line-height:24px;color:#1f2933;">${p.map(renderRun).join("")}</td></tr>`,
    )
    .join("");
  return (
    `<!doctype html><html><head><meta charset="utf-8">` +
    `<meta name="viewport" content="width=device-width,initial-scale=1">` +
    `<title>${name}</title></head>` +
    `<body style="margin:0;padding:0;background-color:#f4f1ec;">` +
    `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color:#f4f1ec;">` +
    `<tr><td align="center" style="padding:24px 12px;">` +
    `<table role="presentation" width="600" cellpadding="0" cellspacing="0" border="0" style="width:100%;max-width:600px;background-color:#ffffff;border-radius:8px;">` +
    `<tr><td style="padding:24px 32px 16px 32px;font-family:${FONT};font-size:20px;font-weight:bold;color:#b3202a;">${name}</td></tr>` +
    rows +
    `<tr><td style="padding:8px 32px 24px 32px;font-family:${FONT};font-size:12px;line-height:18px;color:#6b7280;">Sent by ${name}</td></tr>` +
    `</table></td></tr></table></body></html>`
  );
}
