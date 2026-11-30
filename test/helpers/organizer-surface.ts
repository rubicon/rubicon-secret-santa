// SPDX-License-Identifier: AGPL-3.0-only
import { createExecutionContext, runInDurableObject } from "cloudflare:test";
import { drawingStub } from "../../src/objects/drawing";
import { route } from "../../src/web/router";
import { csrfToken } from "../../src/web/security";
import { accessHeaders } from "./access";

const ORIGIN = "https://santa.example.com";

/** Never the key a drawing was drawn with, so the draw action is refused and changes nothing. */
const PROBE_DRAW_KEY = "organizer-surface-probe";

/**
 * One request as the signed-in organizer `email`, through the Worker's router. With `fields`, a
 * same-origin form POST carrying the organizer's form token; without, a GET.
 */
export async function organizerRequest(
  env: Env,
  email: string,
  path: string,
  fields?: Record<string, string> | Array<[string, string]>,
): Promise<Response> {
  const headers: Record<string, string> = { ...(await accessHeaders(email)) };
  let body: URLSearchParams | undefined;
  if (fields !== undefined) {
    headers.Origin = ORIGIN;
    body = new URLSearchParams(fields);
    body.set("csrf", await csrfToken(env.CSRF_SECRET, email));
  }
  const method = fields === undefined ? "GET" : "POST";
  return route(new Request(`${ORIGIN}${path}`, { method, headers, body }), env, createExecutionContext());
}

/**
 * Every organizer-facing artifact of a drawn drawing, in a fixed order: the dashboard HTML, the
 * drawing page HTML, the JSON of `organizerView`, every organizer-addressed message (subject, text
 * and html of each draw-confirmation and all-sent record, through `buildMessage`), and the status
 * and body of the draw, resend and delete actions.
 *
 * The actions: a draw with a key that is not the drawing's (refused as busy, changing nothing);
 * "resend all failed or uncertain"; with `resendTo`, a resend to that one participant (by id); and
 * Delete now without the confirmation (the confirmation page). The two resends queue an email
 * whenever there is one to queue, so they come after everything that reads state, and a caller
 * comparing collections either settles the drawing or holds its send batch. Santa records are
 * never built, even the one addressed to the organizer when the organizer takes part: that email
 * is the organizer's own match.
 */
export async function collectOrganizerSurface(
  env: Env,
  drawingId: string,
  organizerEmail: string,
  options: { resendTo?: number } = {},
): Promise<string[]> {
  const stub = drawingStub(env, drawingId);
  if (stub === null) throw new Error("collectOrganizerSurface needs a valid drawing id");
  const view = await stub.organizerView({ email: organizerEmail, isAdmin: false });
  if (view.kind !== "view" || !view.drawn) throw new Error("collectOrganizerSurface needs a drawn drawing");

  const surface: string[] = [];
  const record = async (label: string, res: Response): Promise<void> => {
    surface.push(`${label}: ${res.status} ${res.headers.get("Location") ?? ""}`);
    surface.push(await res.text());
  };

  await record("dashboard", await organizerRequest(env, organizerEmail, "/organizer"));
  await record("drawing page", await organizerRequest(env, organizerEmail, `/organizer/drawings/${drawingId}`));
  surface.push(JSON.stringify(await stub.organizerView({ email: organizerEmail, isAdmin: false })));

  const organizerSends = await runInDurableObject(stub, (_i, state) =>
    state.storage.sql
      .exec<{ id: number }>("SELECT id FROM sends WHERE kind IN ('draw_private', 'all_sent') ORDER BY id")
      .toArray()
      .map((r) => r.id),
  );
  for (const id of organizerSends) {
    const msg = await stub.buildMessage(id);
    surface.push(msg.subject, msg.text, msg.html);
  }

  const action = (name: string, fields: Record<string, string>) =>
    organizerRequest(env, organizerEmail, `/organizer/drawings/${drawingId}/${name}`, fields);
  await record("draw", await action("draw", { key: PROBE_DRAW_KEY }));
  await record("resend failed or uncertain", await action("resend", { target: "failed" }));
  if (options.resendTo !== undefined) {
    await record(`resend to ${options.resendTo}`, await action("resend", { target: String(options.resendTo) }));
  }
  await record("delete", await action("delete", {}));
  return surface;
}
