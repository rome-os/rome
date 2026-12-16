const stateKey = Symbol.for("rome.unit-worker-state");
const globals = globalThis as typeof globalThis & {
  [stateKey]?: {
    environment: NodeJS.ProcessEnv;
    values: NodeJS.ProcessEnv;
    fetch: typeof fetch;
  };
};
const state = (globals[stateKey] ??= {
  environment: process.env,
  values: { ...process.env },
  fetch: globalThis.fetch,
});

// A replacement object disconnects process.env writes from native APIs such as os.homedir.
process.env = state.environment;
for (const name of Object.keys(process.env)) {
  if (!Object.hasOwn(state.values, name)) delete process.env[name];
}
Object.assign(process.env, state.values);
globalThis.fetch = state.fetch;

export {};
