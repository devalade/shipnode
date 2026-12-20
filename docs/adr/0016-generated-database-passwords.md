# Generated database passwords: `postgres('database')` just works

## Context

After ADR 0015 a safe Postgres still took three decisions from the user: invent a password, put it in `.env` as `DB_PASSWORD` on every machine that deploys, and remember `.database()` so apps are not superuser. The owner asked for this to be simpler and "magic".

## Decision

`postgres('database')` with no `.password()` is complete:

```ts
const db = postgres('database');
const api = backend('api').connect(db);
export default defineConfig([api]);
```

- **The server owns the password.** On deploy, ShipNode reads `/etc/shipnode/secrets/<accessory>` on the accessory's server over SSH, creating it with 24 random bytes (mode 600, root) the first time. The value is used in memory to compile `DATABASE_URL` and is never written on the deploying machine. Any laptop or CI runner with SSH access gets the same password, so nothing has to be shared.
- **Apps are not superuser by default.** Without `.database()` or `.databasePerApp()`, a generated-password Postgres behaves as `.database(<accessory name>)`: one non-superuser role and database shared by the connected apps.
- **Only commands that need the value fetch it.** `deploy` and `backup setup|run` resolve secrets. Everything else compiles with a placeholder and never connects for it. `validate`, `plan` and `deploy --dry-run` stay offline.
- **Fail safe.** The placeholder is a fixed marker. Writing an ecosystem file or starting an accessory with the marker in it is refused, so an unresolved secret can never reach a server.
- **Explicit still works.** `.password(value)` keeps ADR 0015 behaviour unchanged, including the superuser default, so existing deployments are untouched. `.password(undefined)` is still the "needs a password" error: it means an environment variable is missing, not "generate one".
- `shipnode init` writes the short form, with no `DB_PASSWORD` step.

## Consequences

Moving from `.password(env)` to the short form generates a new password and switches apps to the new role and database on the next deploy; rotation (ADR 0015) keeps logins working, but data in the old `postgres` database must be moved by hand. The password can be read on the server with `sudo cat /etc/shipnode/secrets/<accessory>`.
