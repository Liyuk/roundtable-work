# Running SoloSteward 7x24

> Legacy note: SoloSteward was previously named Roundtable (`roundtable-work` / `rtd`). The legacy v0.2 line is preserved on the `release/roundtable-v0.2` branch.

This guide explains how to keep the SoloSteward (`solosteward`) daemon running all the time. It covers three targets:

- a cloud server (recommended), using a Linux systemd user unit;
- a macOS machine, using a launchd LaunchAgent;

## Terminal multiplexers are not supervisors

Running `solosteward` inside tmux or screen keeps it alive only while the session exists. A multiplexer does not
restart `solosteward` after a crash, a reboot, or a logout. Use one of the supervisors below (systemd, launchd, or
Docker restart policy) for 7x24 operation. A multiplexer may still be useful for watching logs by hand.

## Common inputs

`solosteward install` requires these options (all are paths or values you supply; do not commit them):

| Option | Meaning |
| --- | --- |
| `--workspace <dir>` | Workspace root; per-project config is `.solosteward.yml` and runtime state lives in `~/.solosteward` (or `<dir>/.solosteward`). |
| `--env-path <file>` | Environment file read by the service. Keep secrets only here. |
| `--handler <file>` | Handler module passed to `solosteward`. |
| `--providers <file>` | Providers module passed to `solosteward`. |
| `--routing <file>` | Routing file passed to `solosteward`. |
| `--alert-issue <ref>` | Issue used for alerts. |

Optional: `--unit-dir <dir>` overrides the default install directory, and `--dry-run` prints what would be
written without writing anything.

Before `solosteward install`, write the config files with `solosteward init`: run it in a terminal to answer prompts, or pass
`--yes` with flags for a scripted run. It
writes only the existing config files, never secret values, and re-running with the same input changes
nothing. Then check the result with `npm run doctor` and `solosteward doctor --workspace <dir>`.

## Linux systemd quickstart (`solosteward systemd-unit`)

For 7x24 hosting on Linux using `systemd --user` and `solosteward supervise`:

1. Create the user unit directory and log directory, then generate `~/.config/systemd/user/solosteward.service`:

   ```sh
   mkdir -p ~/.config/systemd/user ~/.local/state/solosteward/logs
   solosteward systemd-unit --global --log-dir ~/.local/state/solosteward/logs \
     > ~/.config/systemd/user/solosteward.service
   ```

   Pass `--releases <dir>` if your pinned releases live outside the default `~/.local/share/solosteward/releases` (`$XDG_DATA_HOME/solosteward/releases`).

2. Reload systemd and enable and start the unit:

   ```sh
   systemctl --user daemon-reload
   systemctl --user enable --now solosteward.service
   ```

3. Enable lingering so the user service starts at boot and stays up after logout:

   ```sh
   loginctl enable-linger "$USER"
   ```

4. Check service status and logs:

   ```sh
   systemctl --user status solosteward.service
   tail -f ~/.local/state/solosteward/logs/supervisor.out.log
   ```

## Cloud server (recommended, Linux)

1. Install and sign in to the GitHub CLI and the harness CLIs for the user that will run `solosteward`.
2. Preview the units:

   ```sh
   solosteward install --dry-run --workspace <workspace> --env-path <env-file> \
     --handler <handler.mjs> --providers <providers.mjs> --routing <routing.json> \
     --alert-issue <issue>
   ```

3. Write the units. Without `--unit-dir`, they go to `$XDG_CONFIG_HOME/systemd/user`
   (or `~/.config/systemd/user`):

   ```sh
   solosteward install --workspace <workspace> --env-path <env-file> \
     --handler <handler.mjs> --providers <providers.mjs> --routing <routing.json> \
     --alert-issue <issue>
   ```

   `solosteward install` writes `solosteward.service`, `solosteward-watchdog.service`, `solosteward-watchdog.timer`, and a manifest
   file. It refuses to overwrite existing unit files. It does not run the commands it prints.

4. Enable and start the units as printed by `solosteward install`:

   ```sh
   systemctl --user daemon-reload
   systemctl --user enable --now solosteward.service
   systemctl --user enable --now solosteward-watchdog.timer
   ```

5. If `solosteward` must keep running after the user logs out, enable lingering for that user with
   `loginctl enable-linger <user>`. `solosteward install` does not do this.

The service uses `Restart=always`, so systemd restarts `solosteward` after a crash. The unit has no `[Install]`
section, so it does not start automatically at boot; start it with the `enable --now` commands above.

## macOS (launchd)

1. Install and sign in to the GitHub CLI and the harness CLIs.
2. Preview the LaunchAgent with `solosteward install --dry-run ...` using the same options as above.
3. Write it. By default the plist goes to `~/Library/LaunchAgents/io.solosteward.supervisor.plist`:

   ```sh
   solosteward install --workspace <workspace> --env-path <env-file> \
     --handler <handler.mjs> --providers <providers.mjs> --routing <routing.json> \
     --alert-issue <issue>
   ```

4. Load it as printed by `solosteward install`:

   ```sh
   launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/io.solosteward.supervisor.plist
   ```

Notes:

- The LaunchAgent has `RunAtLoad` and `KeepAlive`, so launchd starts `solosteward` at login and restarts it if it exits.
- launchd does not load the env file. Put non-secret variables under `EnvironmentVariables` in the plist yourself.
- The machine must not sleep while `solosteward` runs (for example, run `caffeinate -i` or change the Energy settings).
- For a foreground run, `solosteward run --keep-awake` runs `solosteward` under `caffeinate -i`. It is off by default and macOS only; on other platforms it is a usage error.

## Docker

- `restart: unless-stopped` restarts the container after a crash or a host reboot, unless you stopped it
  yourself.
- The repository is mounted read-only. Only `.solosteward` (or `~/.solosteward`) is writable.
- Handler, providers, and routing files are mounted from the directory set by `SOLOSTEWARD_CONFIG_DIR` (default
  `./config`) at `/config`. The default container paths are `/config/handler.mjs`, `/config/providers.mjs`,
  and `/config/routing.json`; override them with `SOLOSTEWARD_HANDLER`, `SOLOSTEWARD_PROVIDERS`, and `SOLOSTEWARD_ROUTING`.

Start it from the repository root:

```sh
docker compose -f deploy/docker/compose.yaml up -d
docker compose -f deploy/docker/compose.yaml ps
```

## Checking a running install

`solosteward doctor` runs read-only checks and prints one `PASS` or `FAIL` line per check, each failure with a fix
hint:

```sh
solosteward doctor --workspace <workspace> --repo <owner>/<repo>
```

It checks GitHub auth, the harness CLIs, repository access, the state directory, free disk space, the
service state (systemd or launchd), and heartbeat age. Options: `--json`, `--min-free-mb`, and
`--max-heartbeat-age-ms`. It exits 0 when all checks pass, 1 when any check fails, and 2 on bad options.

## Removing the units

`solosteward uninstall` removes the unit files listed in the install manifest. Stop the service first:

```sh
systemctl --user disable --now solosteward-watchdog.timer solosteward.service    # Linux
launchctl bootout gui/$(id -u)/io.solosteward.supervisor                         # macOS
solosteward uninstall
```

`solosteward uninstall` accepts `--unit-dir` if you installed with a custom directory. If there is no manifest in
that directory, it exits with an error and removes nothing.
