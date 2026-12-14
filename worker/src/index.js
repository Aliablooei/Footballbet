import { handle } from "./api.js";
import { runTick } from "./jobs/scheduler.js";

export default {
  fetch(request, env, ctx) { return handle(request, env, ctx); },
  // Cron Trigger: a single, lock-protected, quota- and query-budgeted tick (see jobs/scheduler.js).
  async scheduled(event, env, ctx) { ctx.waitUntil(runTick(env, env.DB)); },
};
