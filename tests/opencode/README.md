# OpenCode isolation probe

Run on Node 24 in this directory:

```sh
npm ci --ignore-scripts --no-audit --no-fund
node --test isolation.test.mjs
```

The probe pins the SDK outside the production workspace. Each case runs in a
temporary home and work directory. The SDK sends model requests to a local
function that returns a fixed event stream. No model account is needed.

The parent consumes an empty directory before starting a worker. Only a worker
that reports an empty inbox, closes the host and exits successfully earns
another start. The crash case then runs an unguarded control on that same
database. A second request without a second prompt proves why the check must
precede host creation.

Tool tests check the exact names the model sees and attempt the same call even
when no tools were offered. One case revokes permission after the request and
before the callback.

This tests the SDK contract, not production recovery. A durable owner in Rome
must also account for pending external effects, background jobs and machine
failure. The marker assumes a private directory and process failure only.
