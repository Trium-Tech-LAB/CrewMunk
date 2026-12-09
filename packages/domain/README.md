# @crewmunk/domain

The workflow domain the API uses:

- `core.ts`: workflow errors, canonical hashing, dependency checks (`assertAcyclic`), decision
  votes and their status, and the rules that let a question block a task;
- `queue.ts`: the durable job queue on PostgreSQL (`pg-boss`), its queue and schema names.

`pnpm --filter @crewmunk/domain test` runs its unit tests.
