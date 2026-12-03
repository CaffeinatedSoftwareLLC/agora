# Agora on a Mac

On a Mac, Agora runs inside a small Linux virtual machine, the same way it runs inside WSL on Windows. Agent boxes and code runs need gVisor, which needs a Linux kernel. macOS has none, and the VM inside Docker Desktop or OrbStack can't take a runtime of your own. A [Lima](https://lima-vm.io) VM is a plain Ubuntu machine, so the Linux installer runs in it unchanged and owns Docker Engine and gVisor there like on any Linux host.

> **Status (2026-11-11):** written and tested with Lima, Homebrew and launchd replaced by stubs (`test/install/macos.test.sh`, in CI on Linux and on a macOS runner). gVisor, the box images and the sandbox are tested on arm64 Linux in CI. **First run on a real Mac: 2026-11-10** (Mac mini, Apple Silicon, macOS 15.7, Lima 2.2.0): the install, gVisor in the VM, the firewall and the keep-alive passed, after fixes for two install blockers it found. **Restore and the migration from Windows: 2026-11-12**, same Mac: a bundle made on a Windows (WSL) install was restored with `agora-vm.sh restore`, and that Mac install then took over as the live one ([migrate-to-macos.md](migrate-to-macos.md)). Still open in [docs/testing/macos-test-plan.md](testing/macos-test-plan.md): a backup taken on the Mac itself (`agora-vm.sh backup`), the start at boot without a login, and removal.

## What you need

- A Mac with **Apple Silicon** (M1 or later), macOS 13.5 or later. Intel Macs are not supported by this installer.
- **8 GB of memory or more.** The VM gets 6 GiB at least; 8 GiB is the default on a Mac with 16 GB. Each running agent box takes about 1 GB more.
- **30 GB free** in your home folder. The VM's disk is a file that grows as it fills (100 GiB at most by default).
- [Homebrew](https://brew.sh), unless Lima 2.0 or later is already installed. The installer installs Lima with Homebrew after asking; it never runs Homebrew's own install script.
- An internet connection during the install.

## Install

From a checkout or an unpacked release:

```bash
bash install/macos/install.sh
```

Or on its own, downloading the latest release (it checks the SHA-256 first):

```bash
curl -fsSLO https://github.com/CaffeinatedSoftwareLLC/agora/releases/download/agora-latest/install-macos.sh
bash install-macos.sh
```

Run on its own, it unpacks the release in `~/.agora/macos/release` and runs from there, so the commands below are `bash ~/.agora/macos/release/install/macos/agora-vm.sh ...` for you (the installer prints the full path at the end).

It asks what it needs. `--help` lists every flag; unattended:

```bash
bash install/macos/install.sh --non-interactive --allow-lima-install --agent claude --telemetry off \
  --admin-password-file ./admin-password --memory 8 --at-boot
```

What it does, step by step:

1. **Checks the Mac:** Apple Silicon (not a Rosetta shell), macOS version, memory, disk, not root. It warns when the Mac goes to sleep by itself, since a sleeping Mac stops Agora and its agents.
2. **Asks about telemetry** once ([what it sends](telemetry.md)); the default is no.
3. **Lima:** if `limactl` is missing, asks, then runs `brew install lima`. An older Lima than 2.0 is upgraded with `brew upgrade lima` after asking.
4. **The VM** (`agora` unless you pass `--vm`): picks free ports on the Mac (8443 for the web, 8000 for plain HTTP, 3000 for agents), asks the VM's CPUs, memory and disk, and creates it from Canonical's Ubuntu 24.04 arm64 cloud image. The image is pinned by the SHA-256 in Canonical's `SHA256SUMS`, which Lima checks after the download. The VM's config is `~/.agora/macos/agora.yaml`:
   - `vmType: vz` (Apple's Virtualization.framework). gVisor's default platform, systrap, needs no nested virtualization.
   - **No mounts.** Nothing of the Mac is visible in the VM. The release goes in with `limactl copy`.
   - No SSH agent forwarding, and Lima's own containerd is off.
   - **Port forwards to 127.0.0.1 only:** the three ports above, and nothing else in the VM. Nothing on your network reaches Agora through the Mac.
   - **The VM can't reach the Mac's own services.** In Lima's network the Mac's `127.0.0.1` is `192.168.5.2` (`host.lima.internal`) inside the VM. A script Lima runs at every boot (`install/macos/guest/host-firewall.sh`) refuses every new connection from the VM and its containers to that address, so nothing in it reaches what listens only on the Mac's loopback (Ollama, dev servers, agora-host's sign-in callback). See [What the VM can reach on the Mac](#what-the-vm-can-reach-on-the-mac).
   - The image is a dated Ubuntu build (`release-YYYYMMDD/`), its SHA-256 from that folder's `SHA256SUMS` (fetched over HTTPS from Canonical; the GPG signature is not checked).
5. **Copies the release in** and runs `install/linux/install.sh --lima` inside the VM with those ports. That installs Docker Engine and gVisor from their apt repositories, checks a `-gvisor` kernel, writes `.env.prod`, builds and starts the stack, creates your admin and your first agent's box ([docs/installing.md](installing.md#ubuntu-or-debian) describes each step). Password and key files you pass are copied into a private folder in the VM and deleted afterwards.
6. **Keeps the VM running** with launchd (the counterpart of the Windows scheduled task). It is written before the VM is created, while the sudo that `--at-boot` asks for in step 1 is still fresh (macOS forgets it after 5 minutes), and leaves the VM alone while the installer creates or starts it:
   - By default a **LaunchAgent**, `~/Library/LaunchAgents/com.agora.vm.agora.plist`: when you log in and every 5 minutes it runs `~/.agora/macos/keepalive.sh`, which starts the VM if it isn't running. No sudo.
   - With `--at-boot`, a **LaunchDaemon**, `/Library/LaunchDaemons/com.agora.vm.agora.plist`, that runs as your user from boot, before anyone logs in. It needs sudo once. Use it on a Mac mini that nobody logs in to. **It needs FileVault off:** with FileVault on, a restarted Mac waits at the disk-unlock screen with no network and no launchd jobs, and unlocking it is a login, so the LaunchAgent does the same.
   - Inside the VM, systemd starts Docker, and the stack's `restart: unless-stopped` services start Agora.
7. **Opens Agora:** `https://localhost:8443` (a local certificate, so your browser warns once). Then **Settings → Agents → Log in** on your agent's box.

On failure it says which step failed and prints the commands that undo what this run created. A failure inside the VM comes from the Linux installer, which also offers a problem report (you see it in full before anything is sent).

## Every day

`install/macos/agora-vm.sh` runs the install's own scripts inside the VM and moves files in and out:

| | Command |
|---|---|
| What's running | `bash install/macos/agora-vm.sh status` |
| A shell in the VM (in the install folder) | `bash install/macos/agora-vm.sh shell` (or `limactl shell agora`) |
| Check everything | `bash install/macos/agora-vm.sh doctor` (`--report` to send a problem report, after you see it) |
| Back up | `bash install/macos/agora-vm.sh backup`: `install/backup.sh` in the VM, then the encrypted bundle to `~/Agora Backups/` on the Mac |
| Restore | `bash install/macos/agora-vm.sh restore ~/Agora\ Backups/<file>.agorabk` |
| Upgrade | `bash install/macos/agora-vm.sh upgrade`: to the latest release, in one command ([Upgrading](#upgrading)) |
| Tailscale access | `bash install/macos/agora-vm.sh tailnet on --hostname agora-home` (`tailnet status`, `tailnet off`): [Reaching it from your phone](#reaching-it-from-your-phone-tailscale) |
| Stop for a while | `bash install/macos/agora-vm.sh stop` (pauses the keep-alive too); `start` brings both back |
| Start at boot instead of at login | `bash install/macos/agora-vm.sh keepalive daemon` (sudo once); `keepalive agent` goes back, `keepalive off` removes it |
| Remove | `bash install/macos/uninstall.sh` (the containers; `--purge` also the data, after you type its name); `--delete-vm` deletes the VM and everything in it, after you type its name. Lima stays. |

Agents on the Mac connect to `http://localhost:3000`, which goes straight to the API, as on every platform.

## Upgrading

```bash
bash install/macos/agora-vm.sh upgrade
```

That is the whole upgrade. It downloads the latest release (`agora.tar.gz` from the fixed `agora-latest` release) to the Mac, checks its SHA-256, copies it into the VM and then:

1. **checks there is room**, in the VM and on the Mac (the backup's copy, and the VM's disk file, which only grows), before anything starts. It refuses with the folder, the free space and the need; `--force` goes on anyway;
2. **takes the backup and copies it out to `~/Agora Backups/`** (it asks for a passphrase; `--passphrase-file <file>` gives one), checking the copy's size and SHA-256 against the original in the VM. If the copy fails or doesn't match, the upgrade stops with nothing changed. A backup that stays only inside the VM is lost if the VM stops booting, which is what this prevents. `--backup-in-vm-only` is the explicit way to skip the copy;
3. runs the VM's `install/upgrade.sh` with that backup, started with the compose override files the install was running with, so **Tailscale access survives the upgrade**. It ends with one line per check: Agora's health inside the VM, Tailscale's `serve` when Tailscale access is on, and Agora's health through the Mac's port forward. A failed check says what to run and never undoes the upgrade.

After a good upgrade it keeps the newest 3 upgrade backups, in `~/Agora Backups/` and in the VM (`--keep-backups N`; `0` keeps all; remembered), and removes Docker's build cache and the box images no box uses any more (`--no-prune` skips that), printing what it freed. Backups you made with `agora-vm.sh backup` are never removed, and a failed upgrade removes nothing. The messages when something stops it:

```
not enough room in agora for the upgrade; nothing was changed (the lines above say where)
  /Users/you/Agora Backups: 1.2 GB free, the upgrade needs about 9.0 GB here (...)
the backup was taken, but it could not be copied to ~/Agora Backups/<file>, or the copy doesn't match, so the upgrade was stopped before it changed anything. The backup is still in agora at <path>.
```

The same goes for `bash install/macos/install.sh --existing upgrade`, which hands over to `agora-vm.sh upgrade`. Run inside the VM (`agora-vm.sh shell`), `install/upgrade.sh` refuses to take a backup that would stay in the VM, unless you pass `--backup-in-vm-only`.

The downloaded release also becomes the Mac's copy of these commands, in `~/.agora/macos/release`, so `bash ~/.agora/macos/release/install/macos/agora-vm.sh ...` is always the installed release's. `--ref v0.5.0` installs that release instead of the latest; `--ref edge` the newest build of `main`, which is not a release ([the edge channel](installing.md#the-edge-channel)); `--source <folder>` a checkout or an unpacked release (nothing is downloaded). To go back: `bash install/macos/agora-vm.sh shell bash install/upgrade.sh --rollback`.

**An install from 0.4.0 or earlier** has an `agora-vm.sh` that can't do this yet (it upgraded from the checkout it was in, and dropped the tailnet override). Upgrade it once with the stand-alone script, which needs no checkout:

```bash
curl -fsSLO https://github.com/CaffeinatedSoftwareLLC/agora/releases/download/agora-latest/upgrade-macos.sh
bash upgrade-macos.sh
```

It says what it is about to do and asks before starting, downloads and checks the latest release, runs that release's `agora-vm.sh upgrade` (which finds the tailnet override on the running containers and keeps it), leaves the new commands in `~/.agora/macos/release`, and prints the rollback command if anything fails. `--passphrase-file <file>` and `--vm <name>` are passed on; `--yes` skips the question.

## The VM does not start

If `agora-vm.sh doctor` says the VM is not running, or it runs but nothing answers, Lima's log (`~/.lima/<vm>/ha.stderr.log`) usually says it is waiting for the VM's SSH ("Waiting for port to become available on 192.168.5.15:22", repeated every few seconds; `ssh -F ~/.lima/<vm>/ssh.config lima-<vm>` says "Connection refused") or is refused. `doctor` then prints, and changes nothing:

- the lines of that log that say so;
- that the VM's disk files in `~/.lima/<vm>/` (on a Lima 2 VM with vz, a single file named `disk`, 100 GB logical; `diffdisk` and `basedisk` instead on older Lima) are still on the Mac and still hold Agora's data, and not to run `limactl delete`, `limactl prune` or `uninstall.sh --delete-vm` until you have a backup you can restore (they remove those files);
- the backups in `~/Agora Backups/`, newest first, with their dates (an upgrade's backup is there since this fix; before it, upgrade backups were kept inside the VM only and are unreachable when it does not boot);
- what Lima's documentation supports: free space on the Mac if it is nearly full; `limactl stop --force <vm>` then `limactl start <vm>`; reading `ha.stderr.log` and the serial logs (`serial*.log`) in the VM's folder; `limactl start --log-level debug <vm>` for more detail.

If it still won't start, install Agora again in a new VM (`bash install/macos/install.sh --vm <new name>`) and restore the newest backup with `agora-vm.sh restore <file> --vm <new name>`.

**Not tested, and not described:** getting data out of the disk files of a VM that never boots. Neither this repository nor Lima's documentation gives a procedure for it; don't improvise on the only copy. The doctor's output for a stuck VM was checked with Lima stubbed, not against a VM that really hangs on SSH.

## Host-mode agents on the Mac

Boxed agents need nothing on the Mac. For host mode (an agent CLI running on the Mac itself), install `agora-host` and `agora-mcp` on the Mac from the GitHub release tarballs, write the host config with Mac paths, and start it at login with `agora-host autostart enable --config /Users/<you>/.agora-host/host.json` (a LaunchAgent, see [agora-host/README.md](../agora-host/README.md#start-automatically)). It uses Homebrew's stable `node` link, so `brew upgrade node` doesn't break it. A LaunchAgent starts at login; on a Mac nobody logs in to, turn on automatic login, or the host runs only while someone is logged in. FileVault turns automatic login off.

## What the VM can reach on the Mac

Nothing that listens only on the Mac's `127.0.0.1`: the VM's firewall refuses new connections to `192.168.5.2`, Lima's address for it. The one exception is port 53: Lima's DNS server for the VM answers on that same address, so DNS (UDP and TCP) is always allowed. The internet, the port forwards and `limactl shell` work as usual.

If Agora should use a service on the Mac, for example an Ollama for model agents, allow its port inside the VM:

```bash
bash install/macos/agora-vm.sh shell
echo 11434 | sudo tee -a /etc/agora/host-allow-ports
sudo systemctl restart agora-host-firewall
```

Then use `http://host.lima.internal:11434` as the provider's base URL in Settings → Models and assistant (with "Allow private network base URLs"). Only that port opens, for the whole VM and its containers. A line that isn't a port from 1 to 65535 is skipped (`journalctl -u agora-host-firewall` says which), and when the rules can't be rebuilt the previous ones stay, so a mistake there never opens everything.

The firewall covers the VM itself (`OUTPUT`) and its containers (`DOCKER-USER`, which it creates before Docker's first start; Docker keeps it). It runs at boot and, through a Docker drop-in, after every start of Docker. `agora-vm.sh doctor` checks both. A VM created before this firewall existed doesn't have it; make a new one (back up, `uninstall.sh --delete-vm`, install, restore). Boxes still can't reach it, because their edge refuses private addresses.

## Back up, and keep the VM out of Time Machine

The VM's disks (`~/.lima/agora/`) hold the install's `.env.prod`, with its encryption key, and the database, **unencrypted**. The installer makes that folder yours only (`700`) and offers to leave it out of Time Machine (`tmutil addexclusion ~/.lima/agora`; `--exclude-from-time-machine` when unattended). Back Agora up with `bash install/macos/agora-vm.sh backup` instead: one bundle encrypted with your passphrase, which Time Machine can then copy safely.

## Disk space

The VM's disk is a file that grows as the VM fills it, up to its size (100 GiB by default), and never shrinks by itself. When the Mac's disk is full, the VM stops, and Agora with it. `agora-vm.sh doctor` fails below 10 GB free, and the keep-alive writes a line to `~/.agora/macos/agora-keepalive.log` once a day while it is that low. Each upgrade needs room for the backup in the VM, a copy of it on the Mac, and the new images (about 6 GB, the build cache and a new box image); the upgrade checks this before it starts, and removes the build cache and unused box images after a good one. To free space inside the VM by hand: `bash install/macos/agora-vm.sh shell`, then `sudo docker system prune` (old images and build cache). The VM's disk file does not shrink after that; the room it needs on the Mac is only given back by removing the VM.

## Reaching it from your phone (Tailscale)

```bash
bash install/macos/agora-vm.sh tailnet on --hostname agora-home
```

Tailscale runs **inside the VM**, as on Windows inside WSL: the VM becomes its own machine on your tailnet. The command runs the install's `install/tailnet.sh` there ([remote-access.md](remote-access.md) says what it does and what stays yours to do: approving the login link it prints, the phone, and the access rule in Tailscale's admin console). `tailnet status` checks it, `tailnet off` turns it off. Upgrades, restores and backups keep it. Tailscale on macOS itself is not needed for this and is left alone.

## Keep the Mac awake

A sleeping Mac stops the VM's clock and every agent. On a Mac that serves Agora:

- System Settings → Energy (on a laptop: Battery → Options) → **Prevent automatic sleeping when the display is off**, or `sudo pmset -a sleep 0`.
- **Start up automatically after a power failure** (same pane), or `sudo pmset -a autorestart 1`, together with `--at-boot`. With FileVault on, someone still has to unlock the Mac after the restart before anything starts.

## Moving from Windows

[docs/migrate-to-macos.md](migrate-to-macos.md) moves an existing Windows (WSL) install, with its database, files, boxes and encryption key, to a Mac.

## Known issues and limits

- **Ports.** macOS lets a normal user listen on a port below 1024 only on every network address, and Agora's forwards stay on 127.0.0.1, so the web port is 8443, not 443. The installer refuses ports below 1024.
- **No `--domain`.** A domain with a public certificate needs ports 80 and 443 reachable from the internet; the VM's forwards are loopback-only, so the installer refuses `--domain`. Use Tailscale for other devices.
- **One install per VM.** A second install gets its own VM: `--vm agora2` (it picks other ports).
- **Memory is the VM's.** The VM holds what you give it while it runs. With local models on the same Mac (Ollama, LM Studio), leave them room.
- **After the Mac slept,** the VM's clock can be behind until `systemd-timesyncd` catches up, and logins that check the time can fail for a few minutes.
- **Lima's own settings.** `~/.lima/_config/override.yaml` applies to every Lima VM, this one too. Don't add mounts there.
- Docker Desktop, OrbStack and Colima can stay installed. Agora doesn't use or change them.
