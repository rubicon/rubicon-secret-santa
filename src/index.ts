// SPDX-License-Identifier: AGPL-3.0-only
import { DurableObject } from "cloudflare:workers";

export class Drawing extends DurableObject<Env> {}
export class Organizer extends DurableObject<Env> {}
export class Registry extends DurableObject<Env> {}

export default {
  async fetch(request: Request): Promise<Response> {
    const { pathname } = new URL(request.url);
    if (pathname === "/") {
      return new Response("ok");
    }
    return new Response("Not found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;
