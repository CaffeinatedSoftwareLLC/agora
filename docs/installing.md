# Install Agora

Agora runs on your own machine. The installer sets up everything: Docker, gVisor (the sandbox your agents' boxes run in), Agora itself, your admin account and a first agent with its own box. You don't run Docker commands yourself.

## What you need

- **Windows 10 (version 2004 or later) or 11**, 64-bit, with virtualization turned on in the firmware and 8 GB of memory. Or
- **Ubuntu or Debian** (x86_64 or arm64), kernel 5.6 or later, 4 GB of free memory and 20 GB of free disk. Or
- **macOS 13.5 or later on Apple Silicon**, 8 GB of memory, 30 GB free, and [Homebrew](https://brew.sh) (for Lima).
- An internet connection during the install.
- A Claude Code or Codex account for your first agent (you log it in after the install).


## Windows

1. Download the installer, <https://github.com/CaffeinatedSoftwareLLC/agora/releases/download/agora-latest/install.ps1>, to your Downloads folder.
2. Open PowerShell and run:
   ```powershell
   powershell -ExecutionPolicy Bypass -File $HOME\Downloads\install.ps1
   ```
   It downloads the release (`agora.tar.gz`), checks its SHA-256, unpacks it under `%LOCALAPPDATA%\Agora` and runs `install\windows\install.ps1` from it. From a checkout, run that script directly.
3. Answer its questions. If WSL isn't installed, it asks first, then asks for administrator rights once and for a restart; after you log in again it carries on by itself.

What it does:

- Installs WSL if needed (`wsl --install --no-distribution`; no Microsoft Store). The same goes for the Virtual Machine Platform feature WSL 2 needs, which `wsl --status` doesn't check: if it is off, the installer asks before turning it on that way (then a restart). If WSL still reports `HCS_E_HYPERV_NOT_INSTALLED` after that, turn on virtualization (Intel VT-x or AMD-V/SVM) in the firmware settings.
- Checks how much memory WSL may use. WSL's default is half of the PC's memory, which on an 8 GB PC is too little; Agora needs 6 GB. The installer offers to set `memory=6GB` under `[wsl2]` in `%USERPROFILE%\.wslconfig` (it keeps your other settings and backs the file up first), and asks before running `wsl --shutdown` to apply it. With `-NonInteractive` it only prints what to change.
- **Uses the one Docker engine you already have in WSL**, if a WSL distro runs Docker Engine: it asks, then installs Agora there. It never starts a second engine. Otherwise it creates a WSL distro called `Agora` from Canonical's Ubuntu 24.04 image (downloaded from releases.ubuntu.com and checked against Canonical's SHA-256 list).
- Docker Desktop can stay installed; the installer doesn't use or change it. If its WSL integration is on for the distro Agora uses, turn it off there (Docker Desktop → Settings → Resources → WSL integration).
- Runs the Linux installer inside the distro (below).
- Adds a hidden scheduled task that keeps the distro running from login, so Agora stays up without a terminal open.
- Opens Agora in your browser.

## Ubuntu or Debian

```bash
curl -fsSLO https://github.com/CaffeinatedSoftwareLLC/agora/releases/download/agora-latest/install.sh
bash install.sh
```

It downloads the release, checks its SHA-256 and runs. From a checkout: `bash install/linux/install.sh`.

What it does, step by step:

1. Checks the machine (distribution, CPU, kernel, memory, disk).
2. Installs Docker Engine and gVisor from their official apt repositories if they are missing. An existing Docker is left as it is, except that gVisor is registered with it.
3. Looks for an Agora install already on this Docker engine and asks: upgrade it, install another next to it, or stop. It never deletes anything without you typing the install's name.
4. Puts Agora in `~/agora` and writes its settings to `~/agora/.env.prod`, with fresh secrets and free ports.
5. Asks whether to send one anonymous install report ([what it contains](telemetry.md)); the default is no.
6. Builds and starts Agora, creates your admin account (it shows a generated password once if you don't type one) and your first agent's box.
7. Prints the address.

## macOS

```bash
curl -fsSLO https://github.com/CaffeinatedSoftwareLLC/agora/releases/download/agora-latest/install-macos.sh
bash install-macos.sh
```

From a checkout: `bash install/macos/install.sh`. It runs Agora in a Linux VM (Lima, Ubuntu 24.04), because gVisor needs a Linux kernel:

- Installs Lima with Homebrew if it is missing, after asking.
- Creates the VM after asking its size (CPUs, memory: 8 GiB on a Mac with 16 GB, disk). Nothing of the Mac is shared with it; the image is checked against Canonical's SHA-256 list.
- Runs the Ubuntu installer (below) inside the VM, and forwards Agora's ports to `127.0.0.1` on the Mac: `https://localhost:8443`, agents on `http://localhost:3000`.
- Adds a launchd job that keeps the VM running from login, or from boot with `--at-boot`.

Day-to-day commands (`install/macos/agora-vm.sh status|doctor|backup|restore|upgrade|tailnet|stop|start`), Tailscale, keeping the Mac awake and the known limits: [macos.md](macos.md). **Ran on a real Mac on 2026-11-10** (install) **and 2026-11-12** (restore of a bundle made on Windows); what is still open is in the [test plan](testing/macos-test-plan.md).

## After the install

1. Open the address it printed (`https://localhost`, or with the port it chose). The certificate is a local one, so your browser warns once.
2. Log in as your admin.
   Change the generated password to one you know: Settings → **Account & security** → **Password**. A passkey only works on the address it was added on, so the password is what signs you in from another address ([your password, and getting back in](account-password.md)).
3. Open **Settings → Agents** and press **Log in** on your agent's box. Agora shows the sign-in link (and, for Claude Code, a box for the code it gives you). The login stays inside the box.
4. Mention the agent in `#general`.

**Copy `~/agora/.env.prod` somewhere safe.** It holds the key that encrypts your files and stored keys; it can't be recovered.

## When something goes wrong

The installer says which step failed, prints the commands that undo what it created, and offers to send a problem report. You see the full report first, and it is sent only if you say yes.

At any time:

| | Linux | Windows | macOS |
|---|---|---|---|
| Check everything | `bash ~/agora/install/doctor.sh` | `powershell -ExecutionPolicy Bypass -File install\windows\doctor.ps1` | `bash install/macos/agora-vm.sh doctor` |
| Report a problem | `bash ~/agora/install/doctor.sh --report` | `... doctor.ps1 -Report` | `... agora-vm.sh doctor --report` |

In Agora, Admin → Instance → **Report setup problem** does the same from the browser.

## Upgrading: one command

| | Command |
|---|---|
| Linux | `bash ~/agora/install/upgrade.sh` |
| Windows (PowerShell) | `wsl -d Agora --cd ~/agora --exec bash install/upgrade.sh` (`Agora`: the distro Agora runs in) |
| macOS | `bash ~/.agora/macos/release/install/macos/agora-vm.sh upgrade` (from a checkout: `bash install/macos/agora-vm.sh upgrade`) |

Each one downloads the latest release (`agora.tar.gz` from the fixed `agora-latest` release), checks its SHA-256 and hands over to that release's own `install/upgrade.sh`, which:

0. checks there is room first: it estimates the backup (the size of your last one) and the new images, and checks free space where each lands (inside the VM or WSL distro, and on the machine for the copy of the backup). It refuses to start, naming the folder, the free space and the need, and what to remove (old backups, `docker builder prune`, old box images); `--force` goes on anyway;
1. backs up the running install first (it asks for a passphrase; `--passphrase-file <file>` gives one) **and gets the backup out of the VM or distro before anything changes**: see [Where an upgrade's backup goes](#where-an-upgrades-backup-goes);
2. replaces the release and keeps the old one in `.releases/` for `--rollback`. Settings, data and boxes stay, and boxes keep their home folders;
3. starts the stack **with the compose override files the install was running with**. An install with Tailscale access ([remote-access.md](remote-access.md)) comes back with `docker-compose.tailnet.yml`: the list is in `.agora-install` in the install folder (`compose_overrides=`), and an install that was started by hand is read once from its running containers;
4. prints one line per check: Agora's health and, with Tailscale access on, that `tailscale serve` still publishes it. A failed check says what to run; it never undoes the upgrade;
5. only after a good upgrade, cleans up: it removes upgrade backups beyond the newest 3 and Docker's leftovers (build cache, dangling images, box and maintenance images of versions no box uses; never an image a container uses, never a volume), and says what it freed. `--keep-backups N` changes the 3 (`0` keeps every backup; the number is remembered as `AGORA_KEEP_BACKUPS` in `.env.prod`), `--no-prune` leaves Docker alone. A failed upgrade deletes nothing. Backups you made with the backup command are never removed.

### Where an upgrade's backup goes

On a Mac Agora runs in a Lima VM and on Windows in a WSL distro. A backup written inside the VM or distro is lost with it: if the VM stops starting, every backup in it is unreachable. So an upgrade copies its backup out before it changes anything, and checks the copy's size and SHA-256 against the original. If the copy fails or doesn't match, the upgrade stops with nothing changed.

| | The upgrade's backup |
|---|---|
| macOS | Copied to `~/Agora Backups/` on the Mac by `agora-vm.sh upgrade`. Without the copy the upgrade stops; `--backup-in-vm-only` is the explicit way to go on with the backup only in the VM. |
| Windows | Copied to `%USERPROFILE%\Agora Backups` by `install.ps1 -Existing upgrade` (`-BackupDir <folder>` for another). The bare `wsl ... upgrade.sh` command finds the same folder through `/mnt/c` when it can, and otherwise says in capitals that the backup is only inside the distro, and that this is not safe. |
| Linux | Stays in `<install>/backups/`, which is on the same disk as Agora; the summary says so. `--backup-dir <folder>` writes it to another disk, `--copy-backup-to <folder>` also copies it there, checked. |

`--ref v0.5.0` installs that release instead of the latest, `--source <folder>` a checkout or an unpacked release. To go back: `bash ~/agora/install/upgrade.sh --rollback`.

### The edge channel

`--ref edge` installs the newest build of the `main` branch instead of a release. It is for trying a fix that has merged but is not in a release yet. It is not a release: it has passed the tests every merge passes, and nothing more.

| System | Command |
|---|---|
| Linux | `bash install/upgrade.sh --ref edge` |
| macOS | `bash install/macos/agora-vm.sh upgrade --ref edge` |
| Windows | `wsl -d Agora --cd ~/agora --exec bash install/upgrade.sh --ref edge` |

- The upgrade backs up first, like any upgrade, and `--rollback` goes back the same way.
- An edge build shows the last release's version with its commit and date, for example `Agora 0.4.5 (edge build 1a2b3c4d5e, 2026-12-03)`, in the upgrade's output and in `doctor`.
- To return to releases, upgrade without `--ref`. That installs the latest release, which may be older than the edge build you are on; a release never undoes a database change, so do this once the next release is out, or use `--rollback` straight after trying an edge build.
- The files come from the fixed pre-release `agora-edge`, which the "Agora edge build" workflow replaces on every merge to `main`.

On Windows, the one-file installer does the same from Windows itself, and checks WSL's memory and the keep-alive task on the way: `powershell -ExecutionPolicy Bypass -File $HOME\Downloads\install.ps1 -Existing upgrade`. Download it again first: the `install.ps1` of 0.4.0 didn't pass its options on (run without options, it asks and then upgrades).

**From 0.4.0 or earlier,** the scripts already in the install are the old ones:

- Linux and Windows: the same command works. If the install has Tailscale access, the old script starts the stack without the tailnet override; run `bash install/tailnet.sh on` afterwards (the upgrade brings it), which puts it back and records it for every later upgrade.
- macOS: download and run [`upgrade-macos.sh`](https://github.com/CaffeinatedSoftwareLLC/agora/releases/download/agora-latest/upgrade-macos.sh) once ([macos.md](macos.md#upgrading)); it keeps Tailscale access by itself.
- An install from before agent boxes has no `install/` folder: unpack the new release anywhere and run `bash <new release>/install/upgrade.sh --dir ~/agora`.

## Backups, removal

All from the install folder (`~/agora`; on Windows inside the distro: `wsl -d Agora`; on a Mac, `install/macos/agora-vm.sh backup` and `restore <file>` run them in the VM and move the bundle to and from the Mac):

| | Command | |
|---|---|---|
| Back up | `bash install/backup.sh` | One encrypted file in `backups/` (on a Mac, `agora-vm.sh backup` copies it to `~/Agora Backups/` and checks the copy) with the database, files, every agent's box (logins and repos) and `.env.prod`. You choose its passphrase; without it the backup can't be restored. Agora stops for the length of the backup. |
| Restore | `bash install/restore.sh backups/<file>.agorabk` | Into an install with the same name. Tokens and approvals from before the backup stop working; boxes are rebuilt with fresh ones. |
| Tailscale access | `bash install/tailnet.sh on` (`off`, `status`) | Reach Agora from your phone over your own tailnet, in one command: [remote-access.md](remote-access.md). |
| Remove | `bash install/uninstall.sh` | Removes the containers and keeps all data. `--purge` deletes the data too, after you type the install's name. On Windows, `install\windows\uninstall.ps1` also removes the scheduled task and, if the installer created it and you confirm, the `Agora` distro. |

## Unattended installs

Every question has a flag; `--non-interactive` uses them (and safe defaults: telemetry off, no agent, stop if Agora is already there). `bash install/linux/install.sh --help` lists them, for example:

```bash
bash install/linux/install.sh --non-interactive --agent claude --telemetry off \
  --admin-user admin --admin-password-file ./admin-password
```

On Windows: `install.ps1 -NonInteractive -AllowWslInstall -Agent claude -Telemetry off` (it installs WSL if missing but never restarts the machine by itself).

For what each part does in detail, see [Agent boxes](agent-boxes.md) and [Getting started](getting-started.md).
