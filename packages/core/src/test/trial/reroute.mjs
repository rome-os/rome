// Preload for the trial: calls to Google, Telegram and the model reach the
// stand-ins of ./world.ts. Rome's own code is not changed.

import { createRequire } from "node:module";

const world = new URL(process.env.TRIAL_WORLD ?? "http://localhost:4700");
const HOSTS = new Set(["gmail.googleapis.com", "api.telegram.org"]);

const realFetch = globalThis.fetch;
globalThis.fetch = (input, init) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (!HOSTS.has(url.hostname)) return realFetch(input, init);
  const local = new URL(`/${url.hostname}${url.pathname}${url.search}`, world);
  return realFetch(input instanceof Request ? new Request(local, input) : local, init);
};

const require = createRequire(import.meta.url);
const http = require("node:http");
const https = require("node:https");
const realRequest = https.request;
https.request = (options, ...rest) => {
  const host = options?.hostname ?? options?.host;
  if (!HOSTS.has(host)) return realRequest(options, ...rest);
  const path = `/${host}${options.path ?? options.pathname ?? "/"}`;
  const { agent: _agent, ...kept } = options;
  return http.request(
    {
      ...kept,
      protocol: "http:",
      hostname: world.hostname,
      host: world.hostname,
      port: world.port,
      path,
    },
    ...rest,
  );
};
