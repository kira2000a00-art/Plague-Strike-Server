# Provisioning intent rate limits

## Purpose

Fleet-size caps bound the number of known server resources, but they do not bound how quickly the control plane can request new resources. A high-demand queue combined with multiple matchmaking workers could otherwise create provisioning intents as quickly as workers reach the capacity planner.

## Control

The capacity planner enforces a database-backed rolling 60-second creation window:
- global default: at most 6 new provisioning intents per minute;
- per-region default: at most 3 new provisioning intents per minute;
- operator-configurable limits are bounded to 1–60, and the regional limit cannot exceed the global limit.

The check and intent insertion execute while holding the existing global PostgreSQL advisory transaction lock. This serializes the rate decision across worker instances and regions. The planner returns `provisioning_rate_limited` without inserting a new intent when either limit is reached.

The window counts every newly-created durable intent regardless of its later state, including completed, cancelled, and dead-letter rows. This prevents create/cancel or fail/retry churn from resetting the rate budget. Existing retries operate on the same durable operation and do not create a new intent.

Environment variables:
- `CAPACITY_PLANNER_MAX_NEW_INTENTS_PER_MINUTE_GLOBAL` (default `6`)
- `CAPACITY_PLANNER_MAX_NEW_INTENTS_PER_MINUTE_REGION` (default `3`)

The migration adds timestamp indexes for the global and regional rolling-window counts.

## Limits and operational notes

These are request-rate guards, not a monetary budget. They do not know provider-specific hourly prices, taxes, discounts, storage/network charges, or account quotas. A hard spend ceiling still requires a provider-specific cost model and enforcement at the provider/account boundary.

The defaults are conservative software guardrails, not validated optimal production values. Tune them only after provider quotas, provisioning latency, desired scale-up time, and budget have been established. The rolling window is shared by all planner instances using the same PostgreSQL database.

No provider resource is created by the planner itself; it commits a durable intent for a separate worker. Provider-side resource creation remains subject to the idempotency and termination contracts.
