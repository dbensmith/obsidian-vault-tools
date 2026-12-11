# Run headless sync

Headless setup installs a systemd user timer that lints changed notes, then runs one `ob sync` per vault. It never uses continuous sync.

## Timer and interval

- Units: `obsidian-vault-tools-sync.service` and `obsidian-vault-tools-sync.timer`, installed to `~/.config/systemd/user/` by `mise run setup` (headless role only).
- Schedule: 2 minutes after boot, then every `headless.syncInterval` from `config/sync.config.json` (default `3min`). The timer is persistent, so missed runs catch up after downtime.
- Each run lints notes changed since the last successful run with the vault's own Linter plugin, then syncs once. A note that cannot be linted is logged by its vault-relative path and does not block sync. The run exits non-zero only when a sync fails.

## Linger

User units run without a login only if linger is enabled. Setup detects linger being off and prints the command; it never runs `sudo` itself. Run it once:

```text
sudo loginctl enable-linger <user>
```

`mise run setup:check` reports linger being off as drift.

## Manual run and logs

```text
mise run sync:headless        # lint changed notes, then sync every vault once
mise run sync:headless:dry    # lint check only; no sync, no state update
journalctl --user -u obsidian-vault-tools-sync.service -f
systemctl --user list-timers obsidian-vault-tools-sync.timer
```

If setup reports that systemd is not running (for example on WSL), it skips the timer. Enable systemd (`[boot] systemd=true` in `/etc/wsl.conf` on WSL), then re-run `mise run setup`.
