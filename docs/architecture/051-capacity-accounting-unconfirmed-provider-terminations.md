# Capacity accounting for unconfirmed provider terminations

## Finding

The server registry transitions an idle drained server to `terminated` in the same transaction that creates a durable `provider_operations` termination task. This prevents new heartbeats and makes the server unavailable to matchmaking, but it does not prove that the cloud VM has been deleted.

The capacity planner previously counted non-terminated `server_instances` and provisioning intents, but did not count outstanding provider termination operations. It could therefore treat the old VM as free capacity and provision a replacement while the old VM was still deleting or while deletion was in an uncertain/dead-letter state.

## Change

The planner now counts every registry row with status `terminated` unless a corresponding `terminate_server` provider operation is `completed`. This includes pending, processing, and dead-letter operations, and also conservatively counts legacy/orphaned terminated rows that have no provider operation record. Capacity is released only after the provider worker records a confirmed completion.

The count is added to the existing server and provisioning-intent totals while the global capacity-planner advisory transaction lock is held, preserving the existing serialized fleet-cap decision.

## Validation

A PostgreSQL integration test:
1. creates a terminated server registry row and a pending provider termination operation;
2. creates matchmaking demand for a replacement;
3. verifies that the planner returns `fleet_limit_reached` and creates no provisioning intent;
4. marks provider deletion completed;
5. verifies that the planner can then create the replacement intent.

This test uses PostgreSQL 19 and database fixtures. It does not verify real cloud deletion semantics or provider billing latency.
