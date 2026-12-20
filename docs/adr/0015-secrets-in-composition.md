# Secrets in composition: masking, read-only commands, rotation and app roles

## Context

`postgres(name).password(value)` had four problems. `shipnode config show` printed the password inside `DATABASE_URL`. Every command failed without the password, including ones that only read logs or status. Changing the password broke the app, because Postgres reads `POSTGRES_PASSWORD` only when the data volume is first created. Every connected app logged in as the `postgres` superuser on the `postgres` database.

## Decision

- **Masking.** `shipnode config show` hides passwords: the password part of any URL, and any value whose key looks like a secret (`PASSWORD`, `SECRET`, `TOKEN`, `KEY`). `--reveal` prints them.
- **Read-only commands do not need secrets.** `loadConfig` takes `{ secrets: 'required' | 'optional' }` and defaults to `required`, so a command nobody classified fails safe. `logs`, `status`, `graph`, `monitor`, `metrics`, `doctor`, `unlock`, `config show`, `config path`, `user list`, `accessory status|logs|health` and `backup status|list` load with `optional`: a missing password is not an error and compiles to an empty value. `validate`, `plan`, `deploy`, `setup` and everything that writes stay `required`.
- **Rotation.** After a Postgres accessory is healthy, every deploy sets the `postgres` user's password to the configured one through the container's local socket (`docker exec … psql`). It is idempotent, so no state is tracked and changing `.password()` just works on the next deploy.
- **App roles.** `postgres(name).database('shop')` creates database `shop` owned by a non-superuser role `shop`, and connected apps get a URL for that role and database. `postgres(name).databasePerApp()` gives each connected app its own role and database named after the app. Role passwords are derived (`HMAC-SHA256(password, 'shipnode-role:' + role)`), so there is no extra secret and rotating `.password()` rotates them. The same post-start step creates and updates roles and databases.
- **Compatibility.** Without `.database()` or `.databasePerApp()`, apps keep the `postgres` user and database, so existing deployments keep their data. `shipnode init` writes `.database(<app>)` for new projects.
- **Backups.** `.backup()` dumps the database named by `.database()`. It is rejected with `.databasePerApp()`, which has several.

## Not in this decision

Redis still has no password and relies on the deploy-time firewall rules.
