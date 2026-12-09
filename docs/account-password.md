# Your password, and getting back in

## Change your password

Settings → **Account & security** → **Password**. Type your current password and the new one (8 characters or more).

If you sign in with a passkey and no longer know the password, choose **I don't know it: use a passkey instead**. Your browser asks for a passkey that was added on the address you are on, and the new password is set. The link is shown only when you have such a passkey.

Changing the password signs you out on your other devices. The device you changed it on stays signed in.

A passkey on an older hardware security key that cannot store a discoverable credential no longer signs in. Sign in with your password once and add the key again (if it supports discoverable credentials).

## Why a passkey can lock you out

A passkey only works on the address it was added on. This is how passkeys work in every browser, not an Agora setting. A passkey you added at `https://localhost` does not exist for `https://agora-home.your-tailnet.ts.net`, and the other way round.

So:

- **The password is what signs you in on a new address.** Keep one you know.
- Add a passkey on each address you use: sign in there with the password, then Settings → Account & security → Passkeys → **Add a passkey**. The list shows the address of each one.

## Locked out

You are locked out when you don't know the password and have no passkey for any address you can reach.

**If you are still signed in somewhere**, or can open the address your passkey belongs to (for a passkey added at `localhost`: a browser on the machine Agora runs on), sign in there and set a new password as above. Then sign in with it on the other address and add a passkey there.

**Otherwise, reset it on the machine Agora runs on.** This needs access to that machine, which is what proves the account is yours to reset.

| | Command |
|---|---|
| Linux | `bash ~/agora/install/reset-password.sh` |
| Windows (PowerShell) | `wsl -d Agora --cd ~/agora --exec bash install/reset-password.sh` |
| macOS | `bash ~/.agora/macos/release/install/macos/agora-vm.sh reset-password` |

- It asks for the new password twice, hidden. Press Enter instead and it generates one and shows it once.
- Without options it resets the instance admin, when there is exactly one. For another account: `--user NAME` (a username or an email).
- `--password-file FILE` reads the new password from a file instead of asking (Linux and Windows). Without a terminal the script needs it; a cancelled prompt changes nothing.
- It signs that account out everywhere: a new request is refused at once, and a page that is open closes within 5 minutes. Passkeys, bots and everything else stay.
- The password is hashed inside Agora's own container. It is never on a command line or in a log.

An instance admin cannot reset another person's password from the browser. Only someone with access to the machine can.

## For developers

- `PUT /users/@me/password` with `{ newPassword, password }` or `{ newPassword, passkey: { flowId, response } }`. `POST /users/@me/password/passkey-options` starts the passkey check. People only; 5 tries per 15 minutes; a wrong current password counts against the same lock as a failed sign-in.
- A change raises the account's token version, which ends every earlier session, and the reply carries a new session for the caller (a cookie for a browser, `accessToken` otherwise).
