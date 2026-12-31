# Observability Schema

Agent-facing cheatsheet for Rome's observability stack. Use it
to write ClickHouse SQL queries by hand. There is no query-layer CLI
wrapper — agents reach the ClickHouse HTTP endpoint directly, with URLs
discovered from environment variables.

For the pipeline shape and invariants (why telemetry looks this way), see
[`../architecture/observability.md`](../architecture/observability.md).

## Endpoints

Two unrelated env groups: one that points the *collector* at a ClickHouse
target (used at boot, mounted into the collector container), and one that
points *queries* at a ClickHouse target (used by agents, scripts, and ad-hoc
SQL). They can be — and in prod almost always are — the same target.

### Collector → ClickHouse (boot)

Read by `infra/observability/otel-collector-config.yaml` via `${env:VAR}`
substitution. **Set in `.env.collector` — never in the shared `.env`.**
The Rome service uses `env_file: .env` and would otherwise pick up these
secrets too. The separate file is what enforces the credential boundary.

`.env.collector` location:

- Prod: sibling of `docker-compose.yml`.
- Dev: worktree root (referenced from `infra/observability/compose.yml` as `../../.env.collector`).

Both files are covered by `.gitignore`'s `.env.*` rule.

| Variable              | Notes                                              |
|-----------------------|----------------------------------------------------|
| `CLICKHOUSE_ENDPOINT` | e.g. `https://<host>.clickhouse.cloud:8443`        |
| `CLICKHOUSE_USERNAME` | default: `default`                                 |
| `CLICKHOUSE_PASSWORD` | secret                                             |
| `CLICKHOUSE_DATABASE` | default: `default`                                 |

Missing or unreachable values fail-close: the collector container
crash-loops at boot. See [`../architecture/observability.md`](../architecture/observability.md#invariants).

### Query target (ad-hoc SQL)

`scripts/dev-up.sh` writes `.obs/env` at the worktree root on every
`pnpm dev:all`. The file is shell-exportable:

```
export $(cat .obs/env | xargs)
# PANTHEON_SLUG, ROME_URL, OBS_UI_URL, ROME_OBS_QUERY_URL,
# ROME_OBS_AUTH_TOKEN (empty in dev) are now set.
```

| Variable              | Dev value                                  | Prod source                  |
|-----------------------|--------------------------------------------|------------------------------|
| `PANTHEON_SLUG`       | unset → telemetry id `unknown` (shared)    | Rome-Cloud-injected            |
| `ROME_URL`            | `http://<slug>.rome.localhost:3000`        | tenant DNS                   |
| `OBS_UI_URL`          | `http://obs.rome.localhost:3000`           | central stack UI URL         |
| `ROME_OBS_QUERY_URL`  | `http://clickhouse.rome.localhost:3000`    | central stack query URL      |
| `ROME_OBS_AUTH_TOKEN` | empty                                      | Rome-Cloud-injected            |

In dev, `ROME_OBS_QUERY_URL` points at the local HyperDX bundle (still
running for offline use). The backend does not write there by default —
its OTLP goes through the central collector defined above. To query the
data Rome actually emitted, point queries at `CLICKHOUSE_ENDPOINT` with
`CLICKHOUSE_USERNAME`:`CLICKHOUSE_PASSWORD` and filter on
`ResourceAttributes['service.instance.id'] = $PANTHEON_SLUG` (`unknown` in dev —
PANTHEON_SLUG is unset, so all worktrees share it and the filter cannot isolate one).

`deployment.environment` is derived from `NODE_ENV`, not a separate var.
`<slug>` is the worktree basename (DNS-label-sanitized) — see
`scripts/worktree-slug.sh`.

## Stack operations (dev)

```
docker compose -f compose.dev.yml stop                       # stop the worktree's Rome
docker compose -f compose.dev.yml down -v                    # wipe worktree volumes (not telemetry)
docker compose -f compose.dev.yml restart <service>          # bounce one Rome service
docker compose -f compose.dev.yml logs -f <service>          # tail logs
docker compose -f infra/observability/compose.yml logs -f    # tail the obs singleton
./r pnpm test                                                # run a command inside rome
```

## Identity (on every span, log, metric)

| Attribute                | Dev value            | Prod value           |
|--------------------------|----------------------|----------------------|
| `service.name`           | `rome`               | `rome`               |
| `service.instance.id`    | `unknown` (no slug)  | tenant slug          |
| `deployment.environment` | `development`        | `production`         |
| `service.version`        | absent (no release)  | release, e.g. `1.1.233` |

**Scoping rule**: programmatic queries MUST filter by `service.instance.id`
to isolate to one instance's telemetry. The helper in `@rome-os/app-runtime`
injects this filter automatically so the coding agent cannot accidentally
read another instance's data.

## Spans

Every span carries the identity attributes above, plus:

| Attribute              | Type   | When present                           |
|------------------------|--------|----------------------------------------|
| `session.id`           | string | When in a Rome session                 |
| `rome.app.name`        | string | When span runs inside an app           |
| `rome.session.branch`  | string | Dev only — worktree git branch         |

v1 span names:

| Name                     | Emitted by                                |
|--------------------------|-------------------------------------------|
| `model.call`             | `AnthropicProvider` — one per model call  |
| `agent:{name}`           | `AgentRunner` — one per agent turn        |
| `summon:{child}`         | Subagent-spawn action                     |
| `action:{name}`          | Action registry (already present)         |
| `channel:{name}.handle`  | Channel inbound ports, per message heard  |
| `hook:{name}`            | Hook registry, per hook fire              |
| `sdk:{method}`           | `@rome-os/app-runtime` SDK entrypoints       |
| `db.transaction`         | A `rome.db` transaction that waited for or held the write lock at least 1 second, or failed because the database was locked |

Common `model.call` attributes:

| Attribute              | Type   | Example                   |
|------------------------|--------|---------------------------|
| `model.id`             | string | `claude-sonnet-5`         |
| `model.input_tokens`   | int    | `4321`                    |
| `model.output_tokens`  | int    | `128`                     |
| `model.cost_usd`       | float  | `0.0431`                  |
| `model.stop_reason`    | string | `end_turn`, `tool_use`    |

`db.transaction` attributes:

| Attribute                 | Type   | Notes                                                   |
|---------------------------|--------|---------------------------------------------------------|
| `db.lock.waited_ms`       | int    | Time before the transaction got the write lock          |
| `db.lock.held_ms`         | int    | Time from getting the lock to commit or rollback; 0 when it never got the lock |
| `db.transaction.duration_ms` | int | A deferred transaction's whole duration, in place of the two lock times: it may take the lock late or never |
| `db.transaction.behavior` | string | `immediate` unless the caller asked for another         |
| `code.stacktrace`         | string | Up to 8 frames that called `db.transaction()`           |
| `rome.app.id`             | string | The app whose installed code is in those frames, when there is one, decoded from its folder name |

The span's parent is the span that was active, such as the `action:{name}` span that ran the transaction. A long `db.lock.held_ms` names the code that made other writers wait. A failed span names a writer that gave up.

## Logs

`createLogger(component)` writes a JSON line to container stdout (so
`docker compose -f compose.dev.yml logs rome | jq` still works) and
mirrors the same event to OTLP. Each call lands in `otel_logs` with the
schema below:

| Field                  | Type       | Notes                                          |
|------------------------|------------|------------------------------------------------|
| `Timestamp`            | DateTime64 | Event time                                     |
| `SeverityText`         | string     | `debug`, `info`, `warn`, `error`               |
| `Body`                 | string     | Human-readable message                         |
| `LogAttributes`        | Map        | `component`, `session.id` when present, any data fields |
| `ResourceAttributes`   | Map        | Includes `service.instance.id`                 |
| `TraceId`, `SpanId`    | string     | Auto-attached when emitted inside a span       |

Core loggers stamp `LogAttributes['rome.log.source']` as `rome` for platform
code or `rome-apps` for app-owned code. App-owned records also carry
`LogAttributes['rome.app.id']`. Both sources run in the Rome process and retain
the resource-level `ServiceName = 'rome'`. `ScopeName` mirrors the log source so
raw ClickHouse queries can distinguish them without parsing component names.

`LOG_LEVEL` (default `info`) gates both stdout and OTLP — sub-threshold
calls are dropped before either sink sees them. Non-primitive `data`
fields are JSON-stringified when serialised to `LogAttributes`. `Error`
instances are flattened to their stack.

## Metrics

All metrics are prefixed `rome_`. Common series:

| Metric                          | Type      | Key attributes                     |
|---------------------------------|-----------|-------------------------------------|
| `rome_model_tokens_total`       | counter   | `model`, `kind`, `session.id`       |
| `rome_model_cost_usd_total`     | counter   | `model`, `session.id`               |
| `rome_action_duration_ms`       | histogram | `action`, `session.id`              |
| `rome_hook_duration_ms`         | histogram | `hook`, `session.id`                |
| `rome_session_duration_ms`      | histogram | `session.id`                        |

## ClickHouse tables

HyperDX v2 lays out OTEL signals in the `default` database with these
table shapes:

| Table                                  | Holds                        |
|----------------------------------------|------------------------------|
| `otel_logs`                            | Log records                  |
| `otel_traces`                          | Span records                 |
| `otel_metrics_sum`                     | Counter metric points        |
| `otel_metrics_gauge`                   | Gauge metric points          |
| `otel_metrics_histogram`               | Histogram metric points      |
| `otel_metrics_exponential_histogram`   | Exponential histograms       |
| `otel_metrics_summary`                 | Summary metric points        |

Every row has a `ResourceAttributes` Map(String,String) column holding the
identity attributes. Filter by
`ResourceAttributes['service.instance.id'] = '<slug>'` to scope to one
instance.

## Query Examples

Generic shape — POST SQL to the query endpoint.

Dev / prod against the central ClickStack target (where the collector
actually writes):

```
curl -fsS -u "$CLICKHOUSE_USERNAME:$CLICKHOUSE_PASSWORD" \
  -X POST --data "<SQL>" "$CLICKHOUSE_ENDPOINT"
```

Dev against the local HyperDX bundle (only meaningful if you have overridden
`OTEL_EXPORTER_OTLP_ENDPOINT` back to `rome-obs:4318`):

```
curl -fsS -u "default:" -X POST --data "<SQL>" "$ROME_OBS_QUERY_URL/"
```

Prod via the Rome-Cloud-fronted query endpoint (bearer-token auth):

```
curl -fsS -H "Authorization: Bearer $ROME_OBS_AUTH_TOKEN" \
  -X POST --data "<SQL>" "$ROME_OBS_QUERY_URL/"
```

A query helper in `@rome-os/app-runtime` (follow-up) will hide the auth-scheme
difference so callers write one SQL string that works in both.

### Session timeline

```sql
SELECT Timestamp, SpanName, Duration, SpanAttributes
FROM default.otel_traces
WHERE ResourceAttributes['service.instance.id'] = '$PANTHEON_SLUG'
  AND SpanAttributes['session.id'] = 'sess-abc'
ORDER BY Timestamp ASC
FORMAT JSONEachRow
```

### Subagent summon tree

```sql
SELECT TraceId, SpanId, ParentSpanId, SpanName,
       SpanAttributes['rome.app.name'] AS app
FROM default.otel_traces
WHERE ResourceAttributes['service.instance.id'] = '$PANTHEON_SLUG'
  AND SpanAttributes['session.id'] = 'sess-abc'
  AND (SpanName LIKE 'agent:%' OR SpanName LIKE 'summon:%')
ORDER BY Timestamp ASC
FORMAT JSONEachRow
```

Walk `ParentSpanId` client-side to rebuild the tree.

### Slow spans dominating a session

```sql
SELECT SpanName, Duration, SpanAttributes
FROM default.otel_traces
WHERE ResourceAttributes['service.instance.id'] = '$PANTHEON_SLUG'
  AND SpanAttributes['session.id'] = 'sess-abc'
ORDER BY Duration DESC
LIMIT 20
FORMAT JSONEachRow
```

### Recent errors across components

```sql
SELECT Timestamp, LogAttributes['component'] AS component, Body
FROM default.otel_logs
WHERE ResourceAttributes['service.instance.id'] = '$PANTHEON_SLUG'
  AND SeverityText = 'error'
  AND Timestamp > now() - INTERVAL 15 MINUTE
ORDER BY Timestamp DESC
LIMIT 100
FORMAT JSONEachRow
```

### Session cost

```sql
SELECT
  SpanAttributes['model.id'] AS model,
  sum(toFloat64OrZero(SpanAttributes['model.cost_usd'])) AS cost_usd,
  sum(toUInt64OrZero(SpanAttributes['model.input_tokens'])) AS input_tokens,
  sum(toUInt64OrZero(SpanAttributes['model.output_tokens'])) AS output_tokens
FROM default.otel_traces
WHERE ResourceAttributes['service.instance.id'] = '$PANTHEON_SLUG'
  AND SpanAttributes['session.id'] = 'sess-abc'
  AND SpanName = 'model.call'
GROUP BY model
FORMAT JSONEachRow
```

### Cross-instance platform view (prod)

Drop the `service.instance.id` filter to aggregate across all tenants:

```sql
SELECT
  ResourceAttributes['service.instance.id'] AS instance,
  count() AS error_count
FROM default.otel_logs
WHERE SeverityText = 'error'
  AND Timestamp > now() - INTERVAL 1 HOUR
GROUP BY instance
ORDER BY error_count DESC
FORMAT JSONEachRow
```

### Per-model latency p95 (from histogram buckets)

```sql
SELECT
  Attributes['model'] AS model,
  quantileBFloat16(0.95)(Value) AS p95_ms
FROM default.otel_metrics_histogram
WHERE ResourceAttributes['service.instance.id'] = '$PANTHEON_SLUG'
  AND MetricName = 'rome_model_duration_ms'
  AND TimeUnix > now() - INTERVAL 5 MINUTE
GROUP BY model
FORMAT JSONEachRow
```

### Deprecated app SDK symbols

Each time an app uses a symbol the app SDK keeps only as deprecated, the host
adds one to the counter `rome.app_sdk.deprecated_uses`, so a symbol is deleted
once no app uses it. The counter has two attributes: `rome.app_sdk.symbol`
names the symbol, such as `personMappingRepo.findByChannelUser`, and
`rome.app.id` names the app. The identity attributes above tell the Romes
apart. The counter holds no arguments, message content or sender ids. The host
counts in
[`../../packages/core/src/app-host/deprecated-app-ports.ts`](../../packages/core/src/app-host/deprecated-app-ports.ts).

The main process and each action worker count in their own process and export
every 15 seconds, and a worker exports what is left when it exits. A process
that crashes loses the uses since its last export.

The host counts a use that reaches it at run time:

| `rome.app_sdk.symbol` | Counted when an app |
|---|---|
| `people.guardian` | calls `deps.people.guardian()` in an action |
| `personMappingRepo.<method>` | calls any method of `deps.personMappingRepo` in an action, one symbol per method |
| `strangerPersonId` | reads `deps.strangerPersonId` in an action, or copies `deps`, such as `{ ...deps }`, which reads it too |
| `policyEngine.evaluate` | calls `deps.policyEngine.evaluate()` in an action |
| `APPROVAL_TYPES.person_mapping` | creates an approval of type `person_mapping` in an action |
| `ThreadContext.senderBondLevel` | passes it to `agentRunner.run()` or `agentRunner.runForked()`, in an action, a turn hook or an `app-started` hook |
| `ChatStopInput.service`, `ChatStopInput.senderId` | passes it to `deps.chatStop()` in a channel message hook |
| `hooks.channel-message` | declares a `channel-message` hook, once each time the host loads it |
| `ChannelMessageHookDeps.unsafeTestOnlyBypassesInbox` | calls `deps.unsafeTestOnlyBypassesInbox()` in a channel message hook |
| `repositories.guardianProfile.write` | calls it from an action, the app's API, a turn hook or an `app-started` hook |
| `connector:connector_github_subscribe`, `connector:connector_github_unsubscribe`, `core:github_subscribe`, `core:github_unsubscribe` | runs the action. A call the Connector passes on to core counts once, for the app that called the Connector. A call an agent, a routine, a webhook or a `channel-message` hook makes itself is not counted, but leaves an `action:{name}` span |

It cannot count a use that never reaches it:

- Types an app compiles against: `ChannelMessageHookDeps`, `ChannelMessageHook`, `BondLevel`, `SaidSender`, `ChannelMappingRecord`, `PersonRecord`, `PeopleService`, `PersonMappingRepository`, `PolicyEngine`, `PolicyRule`, `PolicyContext`, `GuardianProfileRepository` and `GuardianProfileWrite`.
- Reads of fields the host leaves unset: `SaidInboundEvent.sender`, and `senderBondLevel` read from a thread context the host gives.
- `ChatStopStatus` `"forbidden"` and `chatStopReceipt("forbidden")`, which the host never answers and the app computes alone.
- The web SDK's `people` page, which runs in the browser.

The counter lands in `otel_metrics_sum` under its own name. It is cumulative:
each point holds the total since its process started (`StartTimeUnix`), and
every process, told apart by `process.pid` and `host.name`, is its own series.
The uses in a window are, per series, its last value less its value at the
window's start, summed over the series. Uses per symbol, app and Rome over
the last 30 days:

```sql
WITH now64(9) - INTERVAL 30 DAY AS since
SELECT symbol, app, instance, sum(uses) AS uses
FROM (
  SELECT
    Attributes['rome.app_sdk.symbol'] AS symbol,
    Attributes['rome.app.id'] AS app,
    ResourceAttributes['service.instance.id'] AS instance,
    argMax(Value, TimeUnix)
      - if(StartTimeUnix < since, argMin(Value, TimeUnix), 0) AS uses
  FROM default.otel_metrics_sum
  WHERE MetricName = 'rome.app_sdk.deprecated_uses'
    AND TimeUnix > since
  GROUP BY symbol, app, instance,
    ResourceAttributes['host.name'], ResourceAttributes['process.pid'], StartTimeUnix
)
GROUP BY symbol, app, instance
ORDER BY symbol, app, instance
FORMAT JSONEachRow
```

A process that started before the window counts from its first point inside
it, so up to one export interval of its uses is missed.

The counter writes no point until its first use, so a symbol with no rows
looks the same as a Rome that does not count it. A Rome counts a symbol only
from the release that added it to the table above. Its `service.version`
names its release, so the Romes that count and still export metrics are:

```sql
SELECT ResourceAttributes['service.version'] AS version,
  uniqExact(ResourceAttributes['service.instance.id']) AS romes
FROM default.otel_metrics_sum
WHERE TimeUnix > now() - INTERVAL 1 DAY
GROUP BY version
ORDER BY version
```

No rows for a symbol mean no use only across the Romes on a release that
counts it.

## Local copy

`telemetry.db` in the profile directory (`~/.rome/<profile>/telemetry.db`) holds one instance's recent logs and its slow or failed spans. What it keeps and for how long is in [the architecture doc](../architecture/observability.md#local-copy). An agent on the instance queries it with `system:read_telemetry`: one read-only `SELECT` or `WITH` in its own process, at most 500 rows and 100,000 characters, killed after 10 seconds. Times are milliseconds since the epoch. `attributes` is a JSON object of the fields that have no column of their own. Read it with SQLite's JSON functions, such as `attributes ->> '$.error'`.

`logs`:

| Column        | Notes                                                    |
|---------------|----------------------------------------------------------|
| `timestamp`   | Event time                                               |
| `severity`    | `debug`, `info`, `warn`, `error`                         |
| `body`        | Human-readable message                                   |
| `component`   | The `createLogger` component                             |
| `app_id`      | `rome.app.id` for app-owned records                      |
| `session_id`  | `session.id` when present                                |
| `trace_id`, `span_id` | Set when emitted inside a span                   |
| `process`     | `main`, `worker` or `daemon`                             |
| `attributes`  | The other `LogAttributes`, with strings cut at 4,000 characters. Attributes that hold what a person wrote or a model was given (`text`, `promptPreview`, `input`, `output`, `html`, `subject`) keep only their length, such as `[hidden: 15 characters]` |

`spans`:

| Column           | Notes                                                 |
|------------------|-------------------------------------------------------|
| `start_time`     | Span start                                            |
| `duration_ms`    | Span duration                                         |
| `name`           | Span name, such as `action:<app>:<action>`            |
| `kind`           | `internal`, `server`, `client`, `producer`, `consumer` |
| `status`         | `error`, `ok` or `unset`                              |
| `status_message` | The error message for a failed span                   |
| `trace_id`, `span_id`, `parent_span_id` | Span identity                  |
| `app_id`, `session_id` | From the span's attributes                      |
| `process`        | `main`, `worker` or `daemon`                          |
| `attributes`     | The other span attributes                             |
| `events`         | JSON array of exception events, or null               |

### Errors by message in the last day

```sql
SELECT severity, component, app_id, body, count(*) AS n, max(timestamp) AS last
FROM logs
WHERE severity IN ('warn', 'error') AND timestamp > (unixepoch() - 86400) * 1000
GROUP BY severity, component, app_id, body
ORDER BY n DESC
LIMIT 20;
```

### Slowest spans in the last day

```sql
SELECT name, app_id, process, round(duration_ms) AS ms, datetime(start_time / 1000, 'unixepoch') AS started
FROM spans
WHERE start_time > (unixepoch() - 86400) * 1000
ORDER BY duration_ms DESC
LIMIT 20;
```

## Human UI

HyperDX at `$OBS_UI_URL` (dev: `http://obs.rome.localhost:3000`). Same
tables, same attributes, same filters — the UI exposes a search form over
the SQL you would write here. Slice by `service.instance.id` to scope to one
worktree (dev) or tenant (prod).

Curated agent-trace dashboards are defined as code in
[`../../infra/observability/dashboards/`](../../infra/observability/dashboards/)
and applied with `pnpm obs:dashboards`.

Add new recipes to this file as they come up. Resist adding CLI
subcommands — raw SQL + this cheatsheet is the contract.
