// SPDX-License-Identifier: AGPL-3.0-only
// The match page (spec section 8). The private link's secret is in the URL fragment, which the
// browser never sends to the server. This script reads it once, removes it from the address bar and
// rewrites this page's session-history entry without it (history.replaceState affects session
// history only; the browser's own history list may still hold the address as first opened), and
// sends it only in the body of a POST to this app. Everything shown is written with textContent,
// so nothing from a response is ever parsed as HTML.
(function () {
  "use strict";

  var fragment = location.hash.length > 1 ? location.hash.slice(1) : "";
  if (location.hash.length > 0) {
    // Cleared before any request, so the secret is not left in the address bar or session history.
    history.replaceState(null, "", location.pathname);
  }

  function byId(id) {
    return document.getElementById(id);
  }

  function say(id, text) {
    byId(id).textContent = text;
  }

  var DATE = new Intl.DateTimeFormat(undefined, { timeZone: "UTC", year: "numeric", month: "long", day: "numeric" });

  function formatDate(value) {
    var d = new Date(value + "T00:00:00Z");
    return isNaN(d.getTime()) ? value : DATE.format(d);
  }

  function post(path) {
    return fetch(path, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ fragment: fragment }),
      credentials: "omit",
      cache: "no-store",
      referrerPolicy: "no-referrer",
    });
  }

  var NOT_FOUND =
    "This link no longer works. It may have been replaced by a newer email, or the drawing may have been deleted. Ask the organizer to send it again.";

  function show(match) {
    say("match-drawing", match.drawingName);
    say("match-recipient", match.recipientName);
    if (typeof match.exchangeDate === "string" && match.exchangeDate.length > 0) {
      say("match-date", formatDate(match.exchangeDate));
      byId("match-date-row").hidden = false;
    }
    if (typeof match.budget === "string" && match.budget.length > 0) {
      say("match-budget", match.budget);
      byId("match-budget-row").hidden = false;
    }
    byId("match-status").hidden = true;
    byId("match-result").hidden = false;
  }

  function resend() {
    var button = byId("match-resend");
    button.disabled = true;
    say("match-resend-status", "Sending…");
    post("/api/match/resend")
      .then(function (res) {
        if (res.status === 202) {
          say("match-resend-status", "Done. A new email is on its way to the address the organizer has for you. This link keeps working until it arrives.");
        } else if (res.status === 429) {
          say("match-resend-status", "This email has been sent again many times today, so no more can be sent for now.");
        } else {
          say("match-resend-status", NOT_FOUND);
        }
      })
      .catch(function () {
        say("match-resend-status", "The request did not reach the app. Check your connection and press the button again.");
        button.disabled = false;
      });
  }

  if (fragment.length === 0) {
    say("match-status", "This page opens from the private link in your Secret Santa email. Open that link again to see your match.");
    return;
  }

  post("/api/match")
    .then(function (res) {
      if (res.status !== 200) {
        say("match-status", NOT_FOUND);
        return null;
      }
      return res.json();
    })
    .then(function (match) {
      if (match !== null) {
        show(match);
        byId("match-resend").addEventListener("click", resend);
      }
    })
    .catch(function () {
      say("match-status", "The page could not reach the app. Check your connection, then open the link from your email again.");
    });
})();
