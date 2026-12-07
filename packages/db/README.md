# @crewmunk/db

The PostgreSQL schema and data access, with Drizzle and the `pg` driver.

- `src/*-schema.ts`: the tables for accounts and sessions, projects and requests, the private
  workshop, workflows and chat;
- `migrations/`: the SQL migrations, generated with `pnpm db:generate` and applied in order by
  `migrateDatabase` (`src/migrate.ts`); `src/migrate-release.ts` is the release migrator: it applies only the migrations after the
  database's known history and refuses a divergent one;
- `src/index.ts`: `createDatabase`, which refuses an instance database unless allowed, and
  `prepareSoloDatabase` for the local solo mode.

`pnpm --filter @crewmunk/db test` runs the unit tests; those that need a database skip themselves
without one. `pnpm smoke:postgres` needs `CREWMUNK_TEST_DATABASE_URL` pointing at a disposable
PostgreSQL **18** database named `crewmunk_test`. It checks the server version and runs a read-only
`SELECT 1` through Drizzle. Errors exit non-zero without printing the URL or the password. The
reproducible environment and its limits are described in `infra/README.md`.
