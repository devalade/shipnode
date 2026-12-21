# 0029: DigitalOcean is the second built-in provider

Date: 2026-12-21. Status: accepted. Follows ADR 0024.

## Decision

`digitalocean({ size, region, sshKeys, image?, vpc?, user?, identityFile? })` implements the provider contract next to `hetzner()`. DigitalOcean was chosen because it is widely used and differs from Hetzner where the contract could have been too Hetzner-shaped: it has flat tags instead of key/value labels, SSH keys are given by id, and create answers before the server has an address.

- **Ownership** is one tag, `shipnode:fleet:<project>:<fleet>`. Pending is `shipnode:pending`; the dead-pass count is `shipnode:silent:<n>`. The `fleet:` part keeps a project called `silent` from spelling the count tag.
- **Names** must be lowercase letters, digits, `-` or `_`. DigitalOcean treats `Shop` and `shop` as the same tag, so other names are refused before any request.
- **The token** is `DIGITALOCEAN_ACCESS_TOKEN`, the variable `doctl` uses.
- **A private address** is reported only with `vpc`, like `network` at Hetzner. Every droplet has one, but a balancer outside that VPC could not reach it.

The contract did not have to change.

## Verified

Unit tests with a fake API, and the built CLI against a local stand-in API: missing and wrong token, dry run, creating three servers, a shrink refused without `--yes`. The real API was only asked with an invalid token, which confirmed the address and the error format.

Not verified: creating, setting up and deleting a real droplet.
