// SPDX-License-Identifier: AGPL-3.0-only
export { Drawing } from "./objects/drawing";
export { Organizer } from "./objects/organizer";
export { Registry } from "./objects/registry";

export default {
  async fetch(request: Request): Promise<Response> {
    const { pathname } = new URL(request.url);
    if (pathname === "/") {
      return new Response("ok");
    }
    return new Response("Not found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;
