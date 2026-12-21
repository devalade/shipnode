# 0030: CLI cleanup

Date: 2026-12-21. Status: accepted.

## Decision

- **`shipnode migrate` is removed.** It moved everything in `remotePath` into a release folder. Since 3.x every app lives in `remotePath/<app>`, so it would have moved live apps away. It now prints why and exits with code 1.
- **Duplicates are deprecated, not removed.** `config validate` (use `validate`) and `metrics` (use `monitor`) still work, are hidden from help, and print one line on stderr. They go in the next major version.
- **Help is generated from the commands**, in groups. The hand-written page had missed seven commands. A test fails when a visible command is in no group. `shipnode`, `shipnode help` and `shipnode --help` print the same page, and `shipnode help <command>` works.
- **A mistyped command** gets a suggestion.
- **`shipnode rollback` needs `--app` only when the config has several apps.**

`graph`, `plan` and `deploy --dry-run` stay: `graph` shows resources, `plan` is for scripts, and `--dry-run` previews the deploy you are about to run.
