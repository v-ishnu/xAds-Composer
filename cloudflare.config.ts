import { bindings, defineConfig, exports } from "cf/config";

export default defineConfig(({ mode }) => ({
  worker: {
    name: "x-composer",
    entrypoint: "./src/worker.mjs",
    compatibilityDate: "2026-11-27",
    compatibilityFlags: [
      "nodejs_compat",
      "no_handle_cross_request_promise_resolution",
    ],
    exports: {
      XComposerApp: exports.durableObject({ storage: "sqlite" }),
    },
    assets: {
      runWorkerFirst: [
        "/",
        "/login",
        "/register",
        "/dashboard",
        "/health",
        "/api/*",
      ],
    },
    observability: {
      enabled: true,
      logs: {
        enabled: true,
        headSamplingRate: 1,
      },
      traces: {
        enabled: true,
        headSamplingRate: 0.1,
      },
    },
    env: {
      NODE_ENV: bindings.text(mode === "development" ? "development" : "production"),
      X_OAUTH_SCOPES: bindings.text("users.read tweet.read tweet.write offline.access"),
      X_COMPOSER_DO: bindings.durableObject({
        worker: "x-composer",
        exportName: "XComposerApp",
      }),
      MONGODB_URI: bindings.secret(),
      SESSION_SECRET: bindings.secret(),
      ENCRYPTION_KEY: bindings.secret(),
      SUPER_ADMIN_NAME: bindings.secret(),
      SUPER_ADMIN_EMAIL: bindings.secret(),
      SUPER_ADMIN_PASSWORD: bindings.secret(),
      X_CLIENT_ID: bindings.secret(),
      X_CLIENT_SECRET: bindings.secret(),
      X_CALLBACK_URL: bindings.secret(),
      X_REDIRECT_URI: bindings.secret(),
      X_ADS_CONSUMER_KEY: bindings.secret(),
      X_ADS_CONSUMER_SECRET: bindings.secret(),
    },
  },
}));
