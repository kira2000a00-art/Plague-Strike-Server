# Capacity planner provisioning rate limits

## Finding

The fleet planner enforces global and regional server-count ceilings and serializes its decisions with a PostgreSQL advisory transaction lock. It previously had no rolling-window limit on newly created provisioning intents. Each matchmaking worker cycle can invoke the planner, so sustained queue demand and multiple worker replicas could cause provisioning intents to be created rapidly until a fleet ceiling was reached.

## Change

The planner now enforces two rolling one-minute limits while holding the existing global advisory transaction lock:

- global maximum newly created provisioning intents per minute;
- regional maximum newly created provisioning intents per minute.

Every intent created during the window counts, regardless of its current status. This includes intents that later fail or enter dead-letter. Retries reuse the same durable operation and do not create another intent, so they do not consume another creation slot.

Defaults when capacity planning is enabled:
- 6 new intents globally per minute;
- 3 new intents per region per minute.

Operator overrides:
- `CAPACITY_PLANNER_MAX_NEW_INTENTS_PER_MINUTE_GLOBAL` (1–60);
- `CAPACITY_PLANNER_MAX_NEW_INTENTS_PER_MINUTE_REGION` (1–60, not greater than global).

The planner returns `provisioning_rate_limited` when either rolling limit is reached. Existing fleet-count caps remain independent and continue to apply.

## Limits of this protection

This is a provisioning-rate guard, not a monetary budget. It cannot calculate actual spend without a selected provider, machine price catalogue, billing currency/tax rules, and provider billing/usage data. Provider-specific budget enforcement and spend alerts must be added after the provider is selected. It also does not replace provider account quotas or an operator's global fleet ceiling.
