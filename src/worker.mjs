import { createServer } from "node:http";
import { DurableObject, env } from "cloudflare:workers";
import { httpServerHandler } from "cloudflare:node";

import loginHtml from "../views/login.html?raw";
import registerHtml from "../views/register.html?raw";
import dashboardHtml from "../views/dashboard.html?raw";

import appModule from "../app.js";

const { app, setHtmlViews } = appModule;

// Register HTML views bundled by Vite so authenticated view routes work without local fs
setHtmlViews({
  "login.html": loginHtml,
  "register.html": registerHtml,
  "dashboard.html": dashboardHtml,
});

// Ensure Cloudflare Worker bindings/secrets are mirrored to process.env for legacy modules
function syncWorkerEnvToProcessEnv(workerEnv) {
  if (!workerEnv || typeof workerEnv !== "object") return;
  for (const [key, value] of Object.entries(workerEnv)) {
    if (typeof value === "string" && process.env[key] === undefined) {
      process.env[key] = value;
    }
  }
}

syncWorkerEnvToProcessEnv(env);

// Stateful Durable Object hosts Express + Mongoose so Atlas TCP connections persist safely across requests
export class XComposerApp extends DurableObject {
  constructor(ctx, workerEnv) {
    super(ctx, workerEnv);
    syncWorkerEnvToProcessEnv(workerEnv);
    this.server = createServer(app);
    this.handler = httpServerHandler(this.server);
  }

  async fetch(request) {
    syncWorkerEnvToProcessEnv(this.env);
    return this.handler.fetch(request, this.env, this.ctx);
  }
}

export default {
  async fetch(request, requestEnv) {
    const id = requestEnv.X_COMPOSER_DO.idFromName("x-composer-primary");
    const stub = requestEnv.X_COMPOSER_DO.get(id);
    return stub.fetch(request);
  },
};
