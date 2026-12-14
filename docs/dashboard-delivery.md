# Dashboard subscriptions and insight alerts

Open **Studio → Dashboards**, choose a dashboard and select **Subscribe**. The deployment owner and environment admins can create, inspect, pause, resume and remove schedules. Each schedule uses a saved dashboard revision and the default parameter values on that revision. Temporary changes made while viewing the dashboard stay in the browser.

## Choose what to send

- **Summary** sends the dashboard title, environment, revision, selected report titles and up to three numeric fields from each report's last row. Empty results say “No rows”. A report with only text in its last row shows a row count. Use a deterministic sort and put the most recent observation last. A summary is plain text. It omits row strings, parameter values, SQL, charts and attachments.
- **Alert** checks one query tile. Choose a numeric column and aggregate it with last row, minimum, maximum, average or sum. Use **Check current value** to run the saved report and check the column before scheduling. Missing, null and nonnumeric observations are invalid samples.
- **Manage** shows the last check, last successful delivery, latest valid alert value and next scheduled check. Resuming transfers responsibility to the admin who resumes the schedule. It checks at the next cron run, or at the requested start time if that is later.

Only local query tiles qualify. Cross-environment dashboards and archived boards are excluded. Choose a destination whose recipients may see the entire summary, including titles, column names and numeric identifiers. Recipients do not need a Waystone account. To limit what they see, make a dedicated aggregate report.

The scheduler runs every minute on the deployed flags Worker, after Studio synchronization. Choose an interval of 15 minutes, an hour, a day, a week or a month. The optional first check is in UTC. Weekly checks keep that weekday. A monthly schedule starting January 31 uses the last day of February and returns to March 31. After a delay the scheduler skips missed occurrences. Local development has cron disabled.

### Alert conditions

- Above and below are strict comparisons. Notify once on entering the condition. A subsequent normal observation rearms the alert.
- Percentage increase and decrease compare with the previous valid sample using the absolute prior value as the denominator. A change equal to the configured percentage qualifies. A missing or zero baseline starts a new comparison without a notification.
- Anomalies compare the observation with the mean of the preceding 5–12 samples. An alert fires when the absolute difference exceeds the configured number of population standard deviations. After a constant baseline, any different value triggers the rule. This is a rolling statistical rule without seasonal adjustment.

## Configure destinations

Apply the [delivery migration](../apps/flags/migrations/0060_dashboard_delivery.sql) with the other D1 migrations during the [flags deployment](deploy.md). Set the optional flags Worker secret `WAYSTONE_DELIVERY` to a JSON object keyed by environment, with a name for each approved destination. The example uses placeholder credentials and reserved domains.

```json
{
  "staging": {
    "team": {
      "kind": "slack",
      "url": "https://hooks.slack.com/services/REPLACE/TEAM/TOKEN"
    },
    "weekly": {
      "kind": "email",
      "url": "https://relay.example.invalid/email/weekly",
      "secret": "REPLACE_WITH_A_UNIQUE_RANDOM_SIGNING_SECRET"
    },
    "oncall": {
      "kind": "webhook",
      "url": "https://relay.example.invalid/alert",
      "secret": "REPLACE_WITH_ANOTHER_RANDOM_SIGNING_SECRET"
    }
  }
}
```

Add the exact hostnames to the existing comma-separated `WEBHOOK_HOSTS` setting, for example `hooks.slack.com,relay.example.invalid`. That list also controls release webhooks. Keep any existing required hosts. Allowed endpoints use HTTPS on its default port, without URL credentials, query parameters or fragments. Redirects fail. Invalid destinations stay hidden. The console and subscription API return names and kinds only.

Slack uses an incoming webhook for a predetermined channel. Email requires an operator-provided HTTPS relay that maps the authenticated destination to an approved recipient list and sends the message as plain text. The relay owns email delivery and bounce handling. The webhook and email variants receive the same signed JSON POST. Use a distinct random secret of at least 32 characters for each.

### Receiving a signed POST

The `Waystone-Timestamp` header is the Unix time in seconds. Verify `Waystone-Signature` as `v1=` followed by the lowercase hex HMAC-SHA256 of the timestamp, a literal period and the exact UTF-8 body, using the destination secret. Reject expired timestamps, use a constant-time comparison and check that `Waystone-Id` equals the signed body's `id`. Deduplicate using this ID before dispatching. Treat all report text as untrusted plain text.

```json
{
  "id": "2c6f1601-be30-4bff-8fd3-6b2e246dc383-1",
  "type": "dashboard.summary",
  "environment": "staging",
  "dashboard": "launch",
  "version": 3,
  "tiles": [0],
  "scheduledAt": 1780304400,
  "checkedAt": 1780304403,
  "destination": "weekly",
  "text": "Launch · staging · v3\nSignups · value = 42"
}
```

The type `insight.alert` adds `alert`, `value` and, for relative or anomaly rules, `baseline`. Tile indexes are zero-based for the named revision. Return a 2xx response within four seconds after accepting the message.

## Failure and access behavior

Saving a new board revision stops prior schedules on their next check. Create a new schedule after reviewing the new revision. The Worker checks that the creator is still an active admin or deployment owner. Changing the destination URL, integration type, signing secret or Worker unit secret invalidates the stored destination fingerprint. A missing or changed destination, revoked admin access or unsupported dashboard filters pause delivery. Pausing or removing a schedule cancels pending retries. An HTTP request already in flight may still complete.

Each check requests fresh results. Stale or truncated data blocks the entire summary and never advances the alert baseline. Failed checks and delivery attempts retry after 1, 2, 4, 8 and 16 minutes, then pause. D1 stores the exact pending outbound body across retries and clears it on completion, pause or removal. A retry uses a fresh timestamp with the original body and delivery ID. Delivery is at least once. Slack may show a duplicate after an ambiguous network failure.

The Worker claims up to four due schedules per minute, with a three-minute lease per claim and a limit of 100 schedules per environment. Each selected tile runs separately, including any warehouse scans it requires. A summary reflects each report at its own execution time. For a consistent cutoff, use the same saved end time on all reports.

## HTTP API

Use an owner or admin bearer token. `GET /v1/:environment/subscriptions` returns approved destinations and the environment's schedules. Submit a JSON object with `POST` to the same path.

```json
{
  "action": "create",
  "dashboard": "launch",
  "version": 3,
  "destination": "oncall",
  "frequency": "hour",
  "tiles": [0],
  "alert": {
    "column": "value",
    "reduction": "last",
    "comparison": "below",
    "threshold": 20
  }
}
```

Omit `alert` for a summary. Optional `start` is a Unix timestamp in seconds within the next year. Frequency accepts `quarterHour`, `hour`, `day`, `week` and `month`. The supported reductions are `last`, `sum`, `mean`, `min` and `max`. Comparison accepts `above`, `below`, `up`, `down` and `anomaly`. To manage a schedule, pass its returned `id` with `action` set to `pause`, `resume` or `remove`. Administrative mutations are recorded in the environment audit log.
