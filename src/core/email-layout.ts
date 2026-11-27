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

/**
 * The fixed, app-controlled HTML email layout: table-based, inline styles, no remote assets.
 *
 * `paragraphs` are HTML fragments the caller has already escaped; `appName`, `link.href`
 * and `link.label` are escaped here. A `link` whose href is not https renders as plain text.
 */
export function renderLayout(
  appName: string,
  paragraphs: string[],
  link?: { href: string; label: string },
): string {
  const name = escapeHtml(appName);
  const rows = paragraphs
    .map(
      (p) =>
        `<tr><td style="padding:0 32px 16px 32px;font-family:${FONT};font-size:16px;line-height:24px;color:#1f2933;">${p}</td></tr>`,
    )
    .join("");
  let linkRow = "";
  if (link !== undefined) {
    const label = escapeHtml(link.label);
    const inner = isHttpsLink(link.href)
      ? `<a href="${escapeHtml(link.href)}" style="color:#b3202a;font-weight:bold;">${label}</a>`
      : label;
    linkRow = `<tr><td style="padding:0 32px 16px 32px;font-family:${FONT};font-size:16px;line-height:24px;">${inner}</td></tr>`;
  }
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
    linkRow +
    `<tr><td style="padding:8px 32px 24px 32px;font-family:${FONT};font-size:12px;line-height:18px;color:#6b7280;">Sent by ${name}</td></tr>` +
    `</table></td></tr></table></body></html>`
  );
}
