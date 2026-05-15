import { app, RESOURCE_SERVER } from "./app.js";

let initPromise;

export default {
  async fetch(request, env, ctx) {
    if (RESOURCE_SERVER && !initPromise) initPromise = RESOURCE_SERVER.initialize();
    if (initPromise) ctx.waitUntil(initPromise);
    return app.fetch(request, env, ctx);
  },
};
