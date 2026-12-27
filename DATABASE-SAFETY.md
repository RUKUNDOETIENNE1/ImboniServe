# Database Safety & Environment Guardrails (G2-A)

Fail-closed database protection for development, tests, and scripts. Added after
a real incident: `prisma db push` briefly connected to **production** because
`DATABASE_URL` was overridden but the Prisma datasource `directUrl`
(`DIRECT_URL`) still resolved production credentials from `.env`.

## The rule

> Development/test/rehearsal tooling must prove "definitely safe", never
> assume "probably local".

Only a **LOCAL_DISPOSABLE** target (loopback host **and** a recognised
disposable database name) is trusted unconditionally. Everything else fails
closed or requires the explicit confirmation flow below.

## Database environments

| Environment | Where configured | Target | Access |
|---|---|---|---|
| Local dev | `.env` (untracked) | whatever the developer sets | dev server / scripts |
| Disposable rehearsal | `.env.test` → `TEST_DATABASE_URL` | `127.0.0.1:5544/imboni_rehearsal` | Jest + sim harnesses |
| Production | Vercel env vars + `.env` on this machine ⚠ | Supabase Postgres | app runtime only |
| Worker | Railway env vars | same production DB | worker runtime |

⚠ The production credential in `.env` is **compromised** (printed into session
output during G1). It must be rotated by the operator and ideally removed from
`.env` — use `DATABASE_URL`/`DIRECT_URL` pointing at a local DB for daily work.

## Prisma `url` vs `directUrl`

`prisma/schema.prisma` declares both:

```prisma
datasource db {
  url       = env("DATABASE_URL")   // runtime client connection (pooler)
  directUrl = env("DIRECT_URL")     // used by Prisma CLI: db push / migrate
}
```

Overriding only `DATABASE_URL` does **not** protect you — the CLI falls back to
`.env`'s `DIRECT_URL`. The guard always checks **both** variables and refuses
when they point at different databases.

## Environment resolution

Precedence (what a script/Prisma CLI actually sees):

1. `process.env` (shell-exported vars) — wins
2. `.env` in repo root (Prisma CLI also reads `prisma/.env`)
3. Jest only: `.env.test` → `TEST_DATABASE_URL` (never `.env`)

The guard (`scripts/safety/db-guard.js`) resolves the same way, so it judges
the exact target the tool would hit.

## Safe commands

```bash
npm run db:which   # redacted classification + fingerprint of resolved target
npm run db:check   # exit 0 only if target is a disposable local DB
```

`db:push`, `db:studio`, `seed`, `db:seed`, `seed:qr-templates`, `plans:update`
are wrapped with `db:check` — they refuse non-disposable targets.

All DB-writing scripts (`scripts/**`, seeds, migration helpers) begin with a
`db-safety-guard` import/require that refuses before Prisma/pg connects.
SQL writer files carry a `DO $dbguard$` block with the same rule in-database.

## Legitimate remote/production work (deliberate only)

Two-factor explicit confirmation:

```bash
node scripts/safety/db-guard.js --which
# → fingerprint (fp=XXXXXXXXXX) of the resolved target

# staging-like or non-disposable local:
IMBONI_DB_CONFIRM=<fp> node scripts/safety/db-guard.js --require-confirmed

# production-like ALSO requires:
IMBONI_DB_CONFIRM=<fp> IMBONI_ALLOW_PRODUCTION_DB=YES <command>
```

Scripts using `require-confirmed-db` (recovery/migration tools) accept this.
For hand-run `.sql` files, confirm the exact database name inside the session:

```bash
PGOPTIONS="-c app.confirm_db_name=<db_name>" psql -f <file>.sql
```

## Jest behaviour

`tests/utils/setup.ts` resolves the DB target before any suite runs:

- `TEST_DATABASE_URL` (env or `.env.test`) → must be disposable, else the
  suite throws immediately.
- `DATABASE_URL` disposable → used with a warning note.
- Otherwise → `DATABASE_URL`/`DIRECT_URL` are **poisoned** to an unroutable
  loopback URL: real connections fail fast instead of falling through to
  `.env`/production. Mocked suites are unaffected.

## Disposable rehearsal database

Local PostgreSQL cluster on `127.0.0.1:5544`, database `imboni_rehearsal`
(initialized under `.tmp/pg5544`, gitignored). To recreate:

```powershell
pg_ctl -D .tmp\pg5544 -o "-p 5544" start
createdb -h 127.0.0.1 -p 5544 -U postgres imboni_rehearsal
DATABASE_URL=... DIRECT_URL=... npm run db:push   # guarded, disposable OK
```

## Prohibited locally

- `npx prisma db push` / `migrate dev` / `migrate reset` / `db seed` **bare**
  against a non-disposable target (use the npm scripts — they are guarded).
- Hand-editing `.env` to point tooling at production for "a quick check".
- Printing `DATABASE_URL`, `DIRECT_URL`, or `.env` contents (diagnostics must
  stay redacted — use `npm run db:which`).

## Files

- `scripts/safety/db-guard.js` — classifier, resolver, CLI (single source)
- `scripts/safety/require-safe-db.js` — disposable-only guard (side-effect import)
- `scripts/safety/require-confirmed-db.js` — fingerprint-confirmed guard
- `tests/utils/setup.ts` — Jest fail-closed wiring
- `tests/safety/` — unit + coverage tests (any new unguarded writer fails CI)
- `next.config.js` — redacted dev-mode warning when target is non-local
