// SPDX-License-Identifier: AGPL-3.0-only
import { route } from "./web/router";

export { Drawing } from "./objects/drawing";
export { Organizer } from "./objects/organizer";
export { Registry } from "./objects/registry";

export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    return route(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
