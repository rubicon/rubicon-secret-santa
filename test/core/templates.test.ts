// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from "vitest";
import { renderLayout } from "../../src/core/email-layout";
import {
  ALLOWED_TOKENS,
  DEFAULT_TEMPLATES,
  SUBJECT_FORBIDDEN,
  renderEmail,
  validateTemplate,
  type TemplateKind,
} from "../../src/core/templates";

const KINDS: TemplateKind[] = ["santa", "draw_private", "all_sent"];
const LINK = "https://santa.example.com/m#0123.abcd";

const SANTA_VALUES = {
  participant_name: "Alex",
  recipient_name: "Jordan",
  drawing_name: "Family 2026",
  exchange_date: "Dec 24",
  budget: "$25",
  match_link: LINK,
  organizer_name: "Pat",
};

describe("ALLOWED_TOKENS", () => {
  it("gives Santa emails every token except the organizer-only ones", () => {
    expect([...ALLOWED_TOKENS.santa].sort()).toEqual(
      [
        "budget",
        "drawing_name",
        "exchange_date",
        "match_link",
        "organizer_name",
        "participant_name",
        "recipient_name",
      ].sort(),
    );
  });

  it("gives both organizer confirmations the Private set", () => {
    const expected = [
      "budget",
      "drawing_name",
      "exchange_date",
      "organizer_name",
      "participant_count",
      "sent_count",
    ];
    expect([...ALLOWED_TOKENS.draw_private].sort()).toEqual(expected);
    expect([...ALLOWED_TOKENS.all_sent].sort()).toEqual(expected);
  });

  it("forbids assignment and link tokens in subjects", () => {
    expect([...SUBJECT_FORBIDDEN].sort()).toEqual(["match_link", "pairing_list", "recipient_name"]);
  });
});

describe("validateTemplate", () => {
  it("accepts every default template", () => {
    for (const kind of KINDS) {
      expect(validateTemplate(kind, DEFAULT_TEMPLATES[kind])).toEqual([]);
    }
  });

  it("refuses recipient_name in a subject", () => {
    const errors = validateTemplate("santa", { subject: "For {{recipient_name}}", body: "" });
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatch(/subject/i);
    expect(errors[0]).toContain("recipient_name");
  });

  it("refuses match_link in a subject", () => {
    const errors = validateTemplate("santa", { subject: "Open {{match_link}}", body: "" });
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatch(/subject/i);
  });

  it("refuses sent_count in a Santa body", () => {
    const errors = validateTemplate("santa", { subject: "Hi", body: "{{sent_count}} sent" });
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain("sent_count");
  });

  it("refuses pairing_list in a draw_private body", () => {
    const errors = validateTemplate("draw_private", { subject: "Hi", body: "{{pairing_list}}" });
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain("pairing_list");
  });

  it("refuses an unknown token", () => {
    const errors = validateTemplate("santa", { subject: "Hi", body: "{{foo}}" });
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain("foo");
  });

  it("refuses anything that looks like a token but is not exactly {{lowercase_name}}", () => {
    for (const body of ["{{ drawing_name }}", "{{Drawing_name}}", "{{drawing-name}}", "{{}}", "{{drawing_name2}}"]) {
      expect(validateTemplate("santa", { subject: "Hi", body }), body).not.toEqual([]);
    }
  });

  it("allows allowed tokens in a body and in an allowed subject", () => {
    expect(
      validateTemplate("santa", { subject: "{{drawing_name}} {{participant_name}}", body: "{{recipient_name}} {{match_link}}" }),
    ).toEqual([]);
  });

  it("reports one error per offending token occurrence kind and location", () => {
    const errors = validateTemplate("santa", {
      subject: "{{recipient_name}}",
      body: "{{sent_count}} {{foo}}",
    });
    expect(errors).toHaveLength(3);
  });

  it("refuses a line break in the subject", () => {
    const errors = validateTemplate("santa", { subject: "Hi\nBcc: x@example.com", body: "" });
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatch(/subject/i);
  });
});

describe("renderEmail escaping", () => {
  it("escapes substituted values in html and leaves them raw in text", () => {
    const out = renderEmail(
      "santa",
      { subject: "{{drawing_name}}", body: "Name: {{drawing_name}}" },
      { drawing_name: "<script>alert(1)</script>" },
      "Secret Santa",
    );
    expect(out.html).toContain("&lt;script&gt;");
    expect(out.html).not.toContain("<script");
    expect(out.text).toContain("<script>alert(1)</script>");
  });

  it("escapes all five special characters", () => {
    const out = renderEmail(
      "santa",
      { subject: "x", body: "{{drawing_name}}" },
      { drawing_name: `a&b<c>d"e'f` },
      "Secret Santa",
    );
    expect(out.html).toContain("a&amp;b&lt;c&gt;d&quot;e&#39;f");
  });

  it("escapes the template's own literal text in html", () => {
    const out = renderEmail("santa", { subject: "x", body: "<b>hi</b> & bye" }, {}, "Secret Santa");
    expect(out.html).toContain("&lt;b&gt;hi&lt;/b&gt; &amp; bye");
    expect(out.html).not.toContain("<b>");
    expect(out.text).toContain("<b>hi</b> & bye");
  });

  it("escapes the app name in the layout", () => {
    const out = renderEmail("santa", DEFAULT_TEMPLATES.santa, SANTA_VALUES, "<i>Santa</i> & Co");
    expect(out.html).toContain("&lt;i&gt;Santa&lt;/i&gt; &amp; Co");
    expect(out.html).not.toContain("<i>");
  });

  it("does not re-expand token markers inside substituted values", () => {
    const out = renderEmail(
      "santa",
      { subject: "x", body: "{{participant_name}}" },
      { participant_name: "{{recipient_name}}", recipient_name: "Jordan" },
      "Secret Santa",
    );
    expect(out.text).toBe("{{recipient_name}}");
    expect(out.html).toContain("{{recipient_name}}");
  });
});

describe("renderEmail subject", () => {
  it("removes CR and LF from substituted subject values", () => {
    const out = renderEmail(
      "santa",
      { subject: "Your match for {{drawing_name}}", body: "x" },
      { drawing_name: "Fam\r\nBcc: x@example.com" },
      "Secret Santa",
    );
    expect(out.subject).not.toMatch(/[\r\n]/);
    expect(out.subject).toBe("Your match for Fam Bcc: x@example.com");
  });

  it("leaves no CR or LF even if an unvalidated template subject carries one", () => {
    const out = renderEmail("santa", { subject: "a\r\nb", body: "x" }, {}, "Secret Santa");
    expect(out.subject).not.toMatch(/[\r\n]/);
  });

  it("does not substitute tokens that are forbidden in subjects", () => {
    const out = renderEmail(
      "santa",
      { subject: "For {{recipient_name}}", body: "x" },
      { recipient_name: "Jordan" },
      "Secret Santa",
    );
    expect(out.subject).not.toContain("Jordan");
  });

  it("keeps the subject raw, not HTML-escaped", () => {
    const out = renderEmail("santa", { subject: "{{drawing_name}}", body: "x" }, { drawing_name: "A & B" }, "Secret Santa");
    expect(out.subject).toBe("A & B");
  });
});

describe("renderEmail blank values", () => {
  it("omits a line whose only token is empty, in text and html", () => {
    const out = renderEmail(
      "santa",
      DEFAULT_TEMPLATES.santa,
      { ...SANTA_VALUES, budget: "" },
      "Secret Santa",
    );
    expect(out.text).not.toContain("Budget");
    expect(out.html).not.toContain("Budget");
    expect(out.text).toContain("Exchange date: Dec 24");
    expect(out.text).not.toContain("{{");
    expect(out.html).not.toContain("{{");
  });

  it("treats a missing or whitespace-only value as empty", () => {
    const missing = { ...SANTA_VALUES } as Record<string, string | undefined>;
    delete missing.budget;
    expect(renderEmail("santa", DEFAULT_TEMPLATES.santa, missing, "App").text).not.toContain("Budget");
    expect(renderEmail("santa", DEFAULT_TEMPLATES.santa, { ...SANTA_VALUES, budget: "  " }, "App").text).not.toContain(
      "Budget",
    );
  });

  it("renders an empty value as an empty string on a line with several tokens", () => {
    const out = renderEmail(
      "santa",
      { subject: "x", body: "{{participant_name}} / {{budget}}" },
      { participant_name: "Alex", budget: "" },
      "App",
    );
    expect(out.text).toBe("Alex / ");
  });

  it("drops a paragraph that becomes empty", () => {
    const out = renderEmail(
      "santa",
      { subject: "x", body: "Hello\n\nBudget: {{budget}}\n\nBye" },
      { budget: "" },
      "App",
    );
    expect(out.text).toBe("Hello\n\nBye");
  });

  it("keeps the line when the value is present", () => {
    const out = renderEmail("santa", DEFAULT_TEMPLATES.santa, SANTA_VALUES, "App");
    expect(out.text).toContain("Budget: $25");
  });
});

describe("renderEmail match_link", () => {
  it("renders an https link as an anchor with the escaped link as href and text in html", () => {
    const link = "https://santa.example.com/m?a=1&b=2#frag";
    const out = renderEmail("santa", DEFAULT_TEMPLATES.santa, { ...SANTA_VALUES, match_link: link }, "App");
    const escaped = "https://santa.example.com/m?a=1&amp;b=2#frag";
    expect(out.html).toContain(`<a href="${escaped}"`);
    expect(out.html).toContain(`>${escaped}</a>`);
    expect(out.text).toContain(link);
  });

  it("does not make an anchor from a non-https value", () => {
    for (const bad of ["javascript:alert(1)", "http://santa.example.com/m", "https://x.example.com/ \"onmouseover=\"x"]) {
      const out = renderEmail("santa", DEFAULT_TEMPLATES.santa, { ...SANTA_VALUES, match_link: bad }, "App");
      expect(out.html, bad).not.toContain("<a ");
      expect(out.html, bad).not.toContain('"onmouseover="');
    }
  });

  it("escapes a non-https link as plain text", () => {
    const out = renderEmail("santa", DEFAULT_TEMPLATES.santa, { ...SANTA_VALUES, match_link: "<x>" }, "App");
    expect(out.html).toContain("&lt;x&gt;");
  });
});

describe("renderEmail token handling", () => {
  it("leaves a token not allowed for the kind as literal text", () => {
    const out = renderEmail(
      "draw_private",
      { subject: "x", body: "{{recipient_name}}" },
      { recipient_name: "Jordan" },
      "App",
    );
    expect(out.text).toBe("{{recipient_name}}");
    expect(out.html).not.toContain("Jordan");
  });

  it("leaves a malformed token as literal text", () => {
    const out = renderEmail("santa", { subject: "x", body: "{{ drawing_name }}" }, { drawing_name: "X" }, "App");
    expect(out.text).toBe("{{ drawing_name }}");
  });

  it("normalizes CRLF in the body and splits paragraphs on blank lines", () => {
    const out = renderEmail("santa", { subject: "x", body: "a\r\nb\r\n\r\nc" }, {}, "App");
    expect(out.text).toBe("a\nb\n\nc");
    expect(out.html).toContain("a<br>b");
  });

  it("renders the Stage 1 organizer templates", () => {
    const values = { drawing_name: "Family 2026", sent_count: "3", participant_count: "8" };
    const priv = renderEmail("draw_private", DEFAULT_TEMPLATES.draw_private, values, "App");
    expect(priv.subject).toBe("Family 2026: names drawn");
    expect(priv.text).toContain("3 of 8 emails sent so far");
    const done = renderEmail("all_sent", DEFAULT_TEMPLATES.all_sent, values, "App");
    expect(done.subject).toBe("Family 2026: all emails sent");
    expect(done.text).toBe("All 8 participants in Family 2026 have been emailed.");
  });

  it("produces html with no remote assets or scripts", () => {
    const out = renderEmail("santa", DEFAULT_TEMPLATES.santa, SANTA_VALUES, "App");
    expect(out.html).not.toMatch(/<img|<script|<link|<style|@import|url\(|src=/i);
    expect(out.html).toMatch(/^<!doctype html>/i);
  });
});

describe("renderLayout", () => {
  it("wraps paragraphs in a table layout with the escaped app name", () => {
    const html = renderLayout("A&B", [["one"]]);
    expect(html).toContain("<table");
    expect(html).toContain("A&amp;B");
  });

  it("escapes script markup in a text run", () => {
    const html = renderLayout("App", [["hi <script>alert(1)</script>"]]);
    expect(html).toContain("&lt;script&gt;");
    expect(html).not.toContain("<script");
  });

  it("escapes script markup in a link label and href", () => {
    const html = renderLayout("App", [
      [{ href: "https://santa.example.com/?a=1&b=2", label: "<script>alert(1)</script>" }],
    ]);
    expect(html).toContain('href="https://santa.example.com/?a=1&amp;b=2"');
    expect(html).toContain("&lt;script&gt;");
    expect(html).not.toContain("<script");
  });

  it("renders a non-https link as plain escaped text", () => {
    const html = renderLayout("App", [[{ href: "javascript:alert(1)", label: "Go <b>" }]]);
    expect(html).not.toContain("<a ");
    expect(html).not.toContain("javascript:");
    expect(html).toContain("Go &lt;b&gt;");
  });

  it("turns a newline in a text run into a line break", () => {
    expect(renderLayout("App", [["a\nb"]])).toContain("a<br>b");
  });
});
