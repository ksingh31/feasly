# Community narratives — free-tier pacing and failure reasons (#759, #1022)

`community-narrative-timer` ticks daily (`COMMUNITY_NARRATIVE_SCHEDULE`,
09:00 UTC). On the run day (`COMMUNITY_NARRATIVE_RUN_DAY`, default the last
day of the month) it generates next month's narrative for every covered
community. The following `COMMUNITY_NARRATIVE_RETRY_DAYS` ticks retry what is
still missing. If any community is still missing after the last retry day, one
ops alert fires ("Narrative worker is failing"). Service:
`apps/api/src/services/community-narrative.service.ts`.

## Free-tier arithmetic

The LLM runs on free tiers (`NARRATIVE_MODELS` = Gemini Flash, then the Groq
fallback). Each has a **daily request quota**. In December 2026 the job got
**~21–22 successes per tick**, then every remaining row failed fast (#1022).

| Input | Value |
|---|---|
| Covered communities | ~173 |
| Successes per daily tick (observed) | ~22 |
| Ticks needed | ceil(173 / 22) = **8** |
| Ticks available | 1 run day + `COMMUNITY_NARRATIVE_RETRY_DAYS` |
| Default `COMMUNITY_NARRATIVE_RETRY_DAYS` | **9** → 10 ticks ≈ 220 capacity |
| Max allowed by config | 10 |

`COMMUNITY_NARRATIVE_MAX_PER_RUN` (default 400) is a cost guard, not the
pacing control. On the free tier the provider quota runs out first, and the
quota stop below handles it.

Retry ticks still regenerate the period being served. Until a community's new
narrative lands, reports keep showing its previous month's text (or the static
guide if it has none).

If covered communities grow past ~220, or the daily quota drops, even 10 ticks
won't cover the month. A paid tier is a spend decision for Karan
(`needs:karan`). Don't raise the cap to work around it.

## Quota stop

When the provider chain ends on a quota response (HTTP 429 or
`RESOURCE_EXHAUSTED` from the last configured target, after every earlier
target was tried), the tick stops. That row counts as `failed` (category `quota_429`).
Every row not yet attempted counts as `deferred`, gets no failed row, and is
picked up by the next tick. The result carries `stoppedEarly: "quota_exhausted"`.

## Telemetry

Each tick writes one `community_narrative.run` JSON trace and one
`community-narrative-timer: tick complete (...)` trace. Both include failures
by category. The categories hold only the sanitized reason, never narrative
text, prompts, keys or URLs. The full sanitized message is stored on the row
(`community_narratives.last_error`, admin status page).

| Category | Meaning |
|---|---|
| `quota_429` | Chain ended on HTTP 429 / `RESOURCE_EXHAUSTED` / quota or rate-limit message |
| `timeout` | Request timed out (HTTP 408 or a transport timeout) |
| `provider_error` | Other provider failure (5xx, 4xx, bad key, truncated completion) |
| `validation` | LLM output failed `validateCommunityNarrative()` twice |
| `synthetic` | Log provider in use (no LLM configured) |
| `internal_error` | Anything else (e.g. a DB write failure) |

```kql
AppTraces | where TimeGenerated > ago(7d)
| where Message contains 'community-narrative-timer: tick complete'
| project TimeGenerated, Message
```
