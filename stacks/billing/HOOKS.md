# Alert hooks: code-ready, not deployed

Named alert hooks turn monitor webhooks into one Rat King message per alert. The first source is an Axiom monitor with a custom webhook notifier. A hook mails one fixed recipient, wakes it for a firing critical or high alert, and sends everything else quietly.

Billing is untouched. Hooks run as a second Worker, `hook-alert-ingress`, built from `apps/billing-ingress/hook-worker.ts`. It reuses billing's SQLite queue, replay rules, 64 KB body cap and constant-time secret comparison.

No Cloudflare credentials, provider calls, deploys, routes or secrets were created for this change.

## Public contract

Each hook has an id matching `^[a-z][a-z0-9-]{0,31}$`, for example `egghead-web`. The id is the URL path segment and selects the hook's own secret binding, `HOOK_SECRET_<ID>` (uppercase, `-` becomes `_`).

| Request | Required header | Result |
| --- | --- | --- |
| `POST /hooks/<id>` | `Authorization: Bearer <that hook's secret>` | 200 after durable insert; 401 for a missing, wrong or other hook's secret; 429 when throttled; 413 above 65,536 bytes; 400 for invalid JSON |
| `GET /hooks/<id>/pull` | `Authorization: Bearer <pull token>` | 200 JSON array, at most 20 alerts; 401 without the token |
| `POST /hooks/<id>/ack` | `Authorization: Bearer <pull token>` | 200 for `{ "ids": [...] }`; 400 for invalid input; 401 without the token |

An id with no configured secret, or any other path, returns 404. A known path with the wrong method returns 405 and `Allow`. The 404 check runs before auth, so a caller can tell configured hook ids apart; the ids are not secret. Auth runs before any Durable Object stub is obtained. Every credential must be distinct: if two hooks share a secret value, or a hook secret equals the pull token, the Worker refuses auth with every colliding credential (401), and the plan refuses to deploy, naming the bindings but never the values. Each hook has its own Durable Object queue, keyed by id. The rate limit is 30 requests per 60 seconds per hook, on namespace 1002 (billing uses 1001).

Replays dedupe as billing does: the alert id is the SHA-256 of the first top-level `alert_id`, `notification_id` or `id`, or else of the exact body. Axiom's default template has no notification id, so a retried identical body dedupes and a later firing with a new timestamp does not.

## Axiom notifier

Create a custom webhook notifier with URL `https://<hostname>/hooks/<id>`. Put `Authorization: Bearer <secret>` under **Webhook secret headers**. The default body template works unchanged. To add a monitor name or severity, extend the template, for example `"name": {{jsonString .Name}}` and `"labels": {{jsonArray .Labels}}`.

The relay reads these fields, under `event` (default template) or at the top level (flat templates): `action` (`Open` or `Closed`, required, at the top level or under `event`; `event` wins if both are present), `name`, `title`, `monitorID`, `value`, `timestamp`, `labels`, `severity`, `body`, `description`, `monitorURL`, `queryURL`. A label is a string or an object with a string `name`. Each field is decoded on its own: a valid value under `event` wins, then a valid top-level value, and an invalid value anywhere is ignored rather than failing the whole payload. A junk top-level `action` cannot mask a valid one under `event`.

Before any text is built, the relay redacts credential-shaped values with Rat King's outbound secret guard (`findSecret`). A string the guard flags becomes `[redacted]`, as does any non-null value, including whole arrays and objects, under a key that names a credential (authorization, cookie, password, secret, token, API key, private key). After the mail is built, the guard scans the summary and body again; if anything still matches, the text is replaced by a withheld notice that keeps the alert id and receipt time. The wake decision is unchanged.

A body without a valid `action` still mails, quietly, with a summary of `<id>: unrecognized alert payload` and a raw excerpt capped at 4,000 characters.

## Severity and wake

Severity is one of `critical`, `high`, `warn`, `info`. The relay picks the first that applies:

1. The hook's `severity.monitors` entry for the monitor id, then for the monitor name.
2. The highest `severity.labels` entry matching any of the alert's labels.
3. A `severity` field in the payload (case-insensitive).
4. The hook's `severity.default`, or `warn`.

Config wins over the payload, so a template cannot promote itself past a configured mapping. An `Open` alert at `critical` or `high` wakes the recipient. A resolved alert, `warn`, `info` or an unrecognized payload is quiet: the payload carries `quiet: true` and the send intent is `quiet`, not woken.

The summary is one line, at most 280 characters: `<id> <severity>: <monitor> <firing|resolved>, value <value>, <time> PT`. The time is Axiom's `timestamp` converted to Pacific, or the ingress receipt time when it is missing or unreadable. The body lists the same fields, Axiom's detail and links, then the full payload, capped at 24,000 characters.

## Relay

`nest hook-relay` takes no arguments. It reads the `hooks` section of the stage file named by `RAT_KING_STAGE_CONFIG`:

```json
{
  "hooks": {
    "origin": "https://hooks.example.invalid",
    "journal": "/example/state/hook-relay",
    "identity": "rat_king_script_hook-alerts_identity",
    "notify": "example/ops-desk",
    "routes": [
      {
        "id": "example-web",
        "to": "example/example-desk",
        "cc": ["example/observer"],
        "secret": "example_hook_secret_name",
        "severity": {
          "default": "warn",
          "monitors": { "API 5xx rate": "critical" },
          "labels": { "page": "high" }
        }
      }
    ]
  }
}
```

Stage loading refuses two routes that name the same webhook secret. The recipient and copies come only from the route; a payload that names anyone else changes nothing. `secret` names the webhook secret in the secret store; only the deploy reads it. `notify` is required: it receives refusal notices. `identity` defaults to `rat_king_script_hook-alerts_identity`. The pull token comes from `HOOK_PULL_CREDENTIAL` with agent-secrets, or the systemd slot named by `RAT_KING_HOOK_PULL_SLOT`.

For each route, one pass pulls `/hooks/<id>/pull` and relays each alert in order. Sealing happens once per alert: one encrypted envelope for the recipient, then one per copy, from the same payload. The journal (`<journal>/<id>/<alert id>.json`, mode 600, directory mode 700, outside the checkout) holds the alert, the envelopes, each envelope's state and the wake decision, fsynced before any send. On every start the relay creates the journal root and each hook directory if missing, then fsyncs every directory from the hook directory up to the filesystem root before writing anything into it. Because this runs every time, a relay killed mid-create makes the new directories durable on its next start, and a host crash cannot lose a saved envelope and force a new seal. Every directory on the path must be readable by the relay user. Sends happen in process with an explicit intent: `to` and woken, or `quiet`, for the recipient; `cc` and not woken for copies. A copy is sent only after the recipient's envelope is accepted. Journal entries carry a version. An entry written before the redaction rules above (no version) is migrated on reload so that no pre-redaction envelope is ever sent and a settled primary is never resent. If its primary is recorded as pending, the entry is discarded and the alert is resealed; if that primary had in fact been accepted before a crash, the desk can get the alert twice. If its primary is sent or refused, the primary stays exactly as recorded, a refusal stays terminal, and any pending copies are marked `dropped`. The retention sweep reads both versions. On reload, a pending copy whose recipient is no longer in the route's `cc` is marked `dropped` and never sent.

Outcomes follow billing's relay. Accepted marks that envelope sent. An uncertain send keeps the same envelope for the next pass, so a replay hits Rat King's admission dedupe instead of making a new message. A refused primary is terminal, and never silent. Nothing reports a refusal before it is durable: the relay saves `refused` and the exit code for it in the journal, marks its unsent copies `dropped`, and only then sends a notice to the stage's `notify` name: the hook, the alert digest and the refusal code. After the notice is accepted, it acks the alert so the hook's queue keeps moving. It never resends a refused alert, including on later passes that reload the entry. If the notice fails, the alert stays unacked and the next pass retries the notice, not the alert. Notices are at least once by design. They are deduped per hook per Pacific day (`refusal-notice-YYYY-MM-DD`) by a marker file in the hook's journal, written after the notice is accepted. A crash between acceptance and the marker, or an ack that fails until the next Pacific day, sends the notice again. The notice is an alarm, so a rare duplicate is acceptable and there is no second dedupe. Later refusals the same day are journaled and logged without another notice. The relay logs each step when it happens: `refused, recorded` after the save, `refusal notice sent` after the notice (or, when the hook already had one today, `refusal notice for hook <id> already sent today`, naming this alert as not noticed separately), then `acked` after the ack. The notice itself says only that the refusal is recorded and that the ack follows the notice. A refused copy is saved as refused, then logged, and the alert is acked once the primary is in. A crash after send and before the journal write replays identical bytes; a crash after the write retries only ack. Exit 0 means every route finished, 3 means at least one send will retry, 2 means a refusal or a failed pass. One failing route does not stop the others.

One relay runs at a time. Each run holds an exclusive SQLite transaction on `<journal>/.hook-relay.lock.sqlite` (`BEGIN EXCLUSIVE` with no busy wait). The kernel holds the underlying file lock, so a second relay is refused at once, and the lock is released when the holder exits or is killed. There is no stale-lock takeover to race. The file stays in place between runs.

## Deploy

The stack mirrors billing's. Inputs:

- `ALCHEMY_TELEMETRY_DISABLED=1`, `RAT_KING_STATE_DIR` (external).
- `RAT_KING_HOOKS_HOSTNAME`, a validated hostname.
- `RAT_KING_HOOK_IDS`, comma-separated hook ids. Each id needs `HOOK_SECRET_<ID>`; the Worker also needs `HOOK_PULL_CREDENTIAL`. All are `Config.Redacted` and Worker `secret_text`.
- `RAT_KING_HOOKS_OFFLINE_PLAN` defaults to `true`. `RAT_KING_HOOKS_DEPLOY_APPROVED=true` is required for a network plan, deploy or destroy.

```sh
state=$(mktemp -d)
ALCHEMY_TELEMETRY_DISABLED=1 \
RAT_KING_STATE_DIR="$state" \
RAT_KING_HOOKS_HOSTNAME=hooks.example.invalid \
RAT_KING_HOOK_IDS=example-web \
node stacks/billing/hooks-cli.ts plan
```

Offline, the secret inputs fall back to distinct placeholders, so values supplied in the environment are still checked for collisions. The offline plan is a hypothetical fresh-account create, as with billing: one new Worker with the queue, rate limit, pull token and one secret per hook. Before a live deploy, obtain a network-read plan with real external state and check it shows only that Worker, with no delete or replace.

Adding a hook later means a new route in the stage file, a new id in `RAT_KING_HOOK_IDS`, a new secret, and a redeploy of the same Worker. Rollback: disable the Axiom notifier and stop the relay job, keeping queue and journal data. Removing one hook is a redeploy without its id. Deleting the Worker needs an inspected destroy plan and its own approval.

## Not qualified

Axiom's live retry behavior and whether its retries reuse the body byte for byte; workerd at runtime; live DNS and certificates; delivery to a real reader; the relay against a live mailbox; and concurrent relay processes. After deploy, prove one test notification arrives once, an unauthenticated POST returns 401, another hook's secret returns 401, and a replayed body delivers once.
