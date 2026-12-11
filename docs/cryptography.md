# Cryptography in Agora

Where Agora uses cryptography, who chooses the algorithm, and which parts would need post-quantum algorithms. This page was written from the code. Where a claim could not be checked in the repository, it says "not verified".

For what is stored and what is encrypted at rest, see [Storage and Encryption](storage-and-encryption.md). This page does not repeat it.

## 1. What uses what

### Symmetric encryption, hashes and MACs

| What | Algorithm | Where in the code | Who controls the choice |
|---|---|---|---|
| Uploaded files, and files posted by agent runs | AES-256-GCM, random 96-bit IV per file | `src/lib/encryption.ts` (`encryptFile`), called from `storeFile()` in `src/lib/file-store.ts` | Agora |
| Stored secrets: AI provider API keys, box API keys, box GitHub tokens, box login codes, model-agent tokens, push handles | AES-256-GCM, random 96-bit IV per value | `src/lib/encryption.ts` (`encryptString`); callers in `src/routes/ai-providers.ts`, `src/routes/ai-config.ts`, `src/lib/boxes/service.ts`, `src/routes/boxes.ts`, `src/routes/model-agents.ts`, `src/routes/notifications.ts` | Agora |
| Key fingerprint (detects a wrong `AGORA_ENCRYPTION_KEY`) | HMAC-SHA256 of a fixed label | `src/lib/key-fingerprint.ts` | Agora |
| Encrypted backup bundles | scrypt (N=2^17, r=8, p=1) from a passphrase, then AES-256-GCM in 1 MiB chunks; SHA-256 of each part | `src/tools/backup-crypt.ts`, used by `install/backup.sh` | Agora |
| Push relay: sealed device tokens | AES-256-GCM with the row as associated data; subkey by HKDF-SHA256 from `RELAY_SECRET_KEY` | `agora-push-relay/src/crypto.ts` (`deriveKeys`, `seal`, `open`) | Agora |
| User passwords and bot token secrets | Argon2id (the `argon2` package, default parameters) | `src/auth/passwords.ts`; bot tokens in `src/auth/bot-tokens.ts` | Agora |
| Login session token | JWT, HS256, signed with `JWT_SECRET`. `verify` accepts only HS256 | `src/auth/tokens.ts` | Agora |
| Browser CSRF token | HMAC-SHA256 of the session id, keyed with `JWT_SECRET` | `src/auth/session-cookie.ts` | Agora |
| Box edge to API request signature | HMAC-SHA256 over box id, generation and timestamp, keyed with `AGORA_EDGE_SECRET` | `src/lib/boxes/contract.ts` (`signEdge`) | Agora |
| Stored digests of high-entropy secrets (mobile push token hash, sandbox run tokens, agent-run tokens, agent invite codes, box relay secrets, push handles, MCP HTTP session tokens) | SHA-256 | `src/runtime/runner.ts`, `src/lib/agent-runs.ts`, `src/routes/agent-invites.ts`, `src/lib/boxes/shell-hub.ts`, `src/lib/notifications.ts`, `agora-mcp/src/http.ts` | Agora |
| Content hashes (change detection, idempotency keys, terms text, file digests) | SHA-256 | for example `src/lib/terms-fetch.ts`, `src/routes/agent-images.ts`, `src/boxes/edge/github-broker.ts`, `agora-host/src/review.ts` | Agora |
| Random values: IVs, salts, tokens, setup token, relay handles | Node `crypto.randomBytes` | for example `src/instance/setup-token.ts`, `agora-push-relay/src/crypto.ts` | Agora (the operating system supplies the randomness) |
| Postgres role password for a restored install | PBKDF2-HMAC-SHA256 (4096 iterations) and HMAC-SHA256, to build a SCRAM-SHA-256 verifier. This is the scheme Postgres itself uses | `scram_verifier` in `install/lib/bundle.sh` | Postgres defines the scheme |
| Download check of the Agora release | SHA-256 (`sha256sum`, `shasum`, `Get-FileHash`) against `agora.tar.gz.sha256` | `install/linux/install.sh`, `install/macos/install.sh`, `install/macos/upgrade-latest.sh`, `install/windows/bootstrap.ps1`; the file is produced in `.github/workflows/agora-release.yml` | Agora |
| Download check of the Ubuntu image used for WSL and Lima | SHA-256 from Canonical's `SHA256SUMS` | `Get-UbuntuWslImage` in `install/windows/lib/AgoraInstall.psm1`; `image_digest` in `install/macos/lib/macos.sh` | Canonical publishes the sums; Agora checks them |
| Pinned third-party downloads in the agent box image | SHA-256 per file, checked at build time | `box/Dockerfile`, `box/agora-optional-cli`, `scripts/check-vendor-pins.mjs` | Agora |
| Container images | Pinned by SHA-256 digest (for example Caddy and nginx) | `docker-compose.prod.yml`, `agora-ui/Dockerfile` | Agora |

### Public-key cryptography

| What | Algorithm | Where in the code | Who controls the choice |
|---|---|---|---|
| Traffic through Caddy (browsers, remote agents, the mobile app) | TLS terminated by Caddy (pinned to 2.11.7). Certificates from Let's Encrypt or Caddy's local CA. The Caddyfile sets no cipher or key-exchange option, so Caddy's defaults apply. Agents on the same machine use plain HTTP to `http://localhost:3000` (the API port, bound to `127.0.0.1` by default; `docker-compose.prod.yml`), which has no TLS | `Caddyfile`, `docker-compose.prod.yml` | Caddy's defaults, the browser or client, and the certificate authority. Agora sets none of it |
| Passkeys (WebAuthn) | The ceremony is done by `@simplewebauthn/server`. The accepted public-key algorithms are that library's defaults (not verified) | `src/auth/passkeys.ts`, `src/routes/passkeys.ts` | The authenticator and the browser choose the key type. Agora does not restrict it (not verified) |
| ChatGPT sign-in for Codex agents: verifying OpenAI's ID token | RS256 against OpenAI's published keys (JWKS); any other `alg` is rejected | `verifyIdToken` in `agora-host/src/siwc/oauth.ts` | OpenAI picks RS256 and signs the token. Agora only verifies |
| PKCE for that sign-in | SHA-256 (S256) | `agora-host/src/siwc/oauth.ts` | OAuth standard |
| Push to Apple (APNs) | ES256 JWT provider token, signed with the `.p8` key | `agora-push-relay/src/senders/apns.ts` | Apple |
| Push to Google (FCM) | A JWT signed RS256 with the service-account key, exchanged for an OAuth access token | `agora-push-relay/src/senders/fcm.ts` | Google |
| Outbound calls to AI providers, Tavily, GitHub, push relay | HTTPS, using Node's built-in TLS (Node 22 in the images) | `fetch` calls throughout `src/` | The remote server and the Node/OpenSSL build |
| Remote access from a phone | WireGuard, inside Tailscale. Agora runs `tailscale serve` for HTTPS on the machine's `.ts.net` name | `docker-compose.tailnet.yml`, `install/tailnet.sh`, [Remote access](remote-access.md) | Tailscale |
| Apt repository keys for Docker and gVisor in the Linux Docker install | GPG-signed apt repositories. The installer fetches the key over HTTPS and installs it with `signed-by=` | `install/lib/docker.sh` | Docker and Google publish the keys; apt checks the signatures |

### Corrections to common assumptions

- **The installer's GPG use is for apt repositories, not for Agora.** The release tarball is checked only against a SHA-256 file published beside it in the same GitHub release. No signature on `agora.tar.gz` or its `.sha256` file is checked. That check catches a damaged download. It does not catch a changed release, because both files come from the same place.
- **The Windows installer does not check `SHA256SUMS.gpg`** for the Ubuntu WSL image. A comment in `AgoraInstall.psm1` says so. It checks the image against `SHA256SUMS`, fetched over HTTPS from Canonical.
- **scrypt is used only for backup bundles.** Passwords and bot tokens use Argon2id.
- **PBKDF2 is used only to build a Postgres SCRAM verifier** during a restore, not for any Agora password.
- **Agora has no code that does a TLS handshake itself.** TLS comes from Caddy, from Tailscale, and from Node's HTTPS client. Postgres and Redis are on Docker's internal network without TLS (see [Storage and Encryption](storage-and-encryption.md#encryption-in-transit)).
- **Mobile app:** the native shell hashes the push device token with SHA-256 (`PushRelay.sha256` in `agora-mobile/ios/App/App/AgoraShellPlugin.swift` and `agora-mobile/android/.../PushRelay.java`, used by both `AgoraShellPlugin` files). The hash is kept per origin so the shell can tell whether the token changed, and the token itself is not stored. A search of the iOS and Android native code found no other cryptographic code. Not verified: how the app stores the relay handle on the device (iOS `UserDefaults`, Android `SharedPreferences` in private mode; no extra encryption was found).

## 2. Post-quantum status

NIST's position, in short. A large, fault-tolerant quantum computer would break the public-key algorithms in use today for key exchange and signatures (RSA, finite-field and elliptic-curve Diffie-Hellman, ECDSA, EdDSA). NIST has published replacements: FIPS 203 (ML-KEM, key encapsulation), FIPS 204 (ML-DSA, signatures) and FIPS 205 (SLH-DSA, hash-based signatures). NIST IR 8547 sets the transition timeline: the quantum-vulnerable algorithms are to be deprecated by 2030 and disallowed by 2035. Symmetric ciphers and hash functions are affected much less: Grover's algorithm roughly halves the effective key length, which leaves a 256-bit key well inside the safe range.

No large quantum computer able to do this exists today. The concern for stored data is "harvest now, decrypt later": someone records encrypted traffic now and decrypts it later. That affects key exchange (what protects traffic in transit) more than signatures (which only matter at the time they are checked).

### Items that need no replacement

| Item | Why |
|---|---|
| AES-256-GCM (files, stored secrets, backups, relay seals) | 256-bit keys. NIST's transition material treats AES-256 as adequate |
| scrypt, Argon2id | Password hashes. Their strength is memory cost against guessing, not a public-key problem |
| HMAC-SHA256, HS256 login JWT, CSRF token, edge signature, key fingerprint | Symmetric keys of 256 bits (`JWT_SECRET` is "any string" in the docs: its strength is the strength of the string chosen; `setup-env.js` generates 64 hex characters) |
| SHA-256 digests and checksums | Collision and preimage resistance are not what a quantum computer breaks. Grover leaves 128-bit preimage security |
| HKDF-SHA256, PBKDF2-HMAC-SHA256 | Symmetric constructions |

### Items that depend on public-key algorithms, and who can change them

| Item | What a quantum computer would break | Can Agora change it alone? |
|---|---|---|
| TLS to Caddy (browsers, agents, mobile) | The classical key exchange and the certificate signature | **Partly.** Key exchange: Caddy 2.10 and later offer a hybrid X25519MLKEM768 key exchange by default when the client offers it, so Agora's Caddy 2.11.x is already ready on the server side (from Caddy's release notes; not checked in this repository, and no Caddyfile setting is involved). Whether a connection uses it depends on the browser or client. Certificate signatures: set by the certificate authority and the CA/browser ecosystem; Agora cannot change them |
| Node clients calling AI providers and others over HTTPS | Same | **No.** The images use Node 22. Which key exchanges Node offers depends on the OpenSSL version it is built with. Not verified whether Node 22 offers a hybrid exchange. Moving to a newer Node image is Agora's choice. The server must support it too |
| Passkeys (WebAuthn) | The authenticator's signature keys (typically ES256) | **No.** The authenticator, the platform and the WebAuthn standard decide. Agora's library follows the standard (not verified which algorithms it accepts) |
| OpenAI ID token check (RS256) | RSA signature | **No.** OpenAI chooses the algorithm. Agora already rejects any `alg` other than RS256, so a change by OpenAI would need an Agora code change |
| APNs provider token (ES256) | ECDSA | **No.** Apple |
| FCM service-account JWT (RS256) | RSA | **No.** Google |
| Tailscale (WireGuard) | WireGuard's Curve25519 key exchange. WireGuard supports an optional pre-shared symmetric key; whether Tailscale uses it is not verified | **No.** Tailscale |
| Install: SHA-256 check of the release | None: a hash check. But there is no signature on the release at all | **Yes.** Agora could sign releases (see section 4) |
| Install: apt keys (Docker, gVisor) | The repository signing keys | **No.** Docker and Google |

Short summary: everything Agora itself encrypts or hashes uses algorithms NIST does not ask to replace. Everything that would need a post-quantum algorithm is a public-key protocol run with a third party. In most of those the third party chooses.

## 3. Key rotation

The tool is `src/tools/rotate-encryption-key.ts`, using `rotateEncryptionKey` in `src/lib/storage-maintenance.ts`. Steps are in [Storage and Encryption](storage-and-encryption.md#rotating-the-encryption-key).

Covered by the tool (checked in code):

- Uploaded files (decrypt, re-encrypt, new storage name, then delete the old blob).
- AI provider API keys (`ai_providers`).
- Push device handles (`push_devices`).
- The key fingerprint, switched in the same transaction as the provider keys and push handles.

Not covered today, although the same `AGORA_ENCRYPTION_KEY` seals them. A change that makes the tool cover these four is in progress and not yet merged, so check the tool's output and tests for the current state:

| Value | Table and column | Written in |
|---|---|---|
| Agent box API key | `agent_boxes.api_key_enc` | `src/lib/boxes/service.ts` |
| GitHub token for boxes | `box_github_credentials.token_enc` | `src/routes/boxes.ts` |
| Pasted box login code | `box_login_requests.pasted_code_enc` | `src/routes/boxes.ts` |
| Model-agent bot token | `model_agents.token_enc` | `src/routes/model-agents.ts` |

What this means: after a rotation with the current tool, the code reads these values with the new key and the AES-GCM check fails. All four become unusable until they are entered or issued again. Login codes are short-lived. The tool does not list them in its output. No test or document was found that covers this gap.

`JWT_SECRET`, `AGORA_EDGE_SECRET`, `DB_PASSWORD` and the backup passphrase have no rotation tool. Changing `JWT_SECRET` signs everyone out, since sessions are signed with it. That is by design of HS256, not checked by an experiment.

## 4. What Agora could do next

None of this is done. It is a list of options, not a plan.

1. Finish extending the rotation tool to the four values in section 3 (in progress), with a test that fails if a new `*_enc` column is added without being covered.
2. Sign the release tarball and its checksum file (for example with a GPG or minisign key, or build-provenance attestation in the release workflow), and check the signature in the installers where the platform allows it.
3. Check `SHA256SUMS.gpg` for the Ubuntu image in the Linux and macOS installers where `gpg` exists.
4. Check which Node version and OpenSSL the images use, and whether it offers a hybrid ML-KEM key exchange for outbound HTTPS. Move to an image that does, once the providers support it.
5. Test that a client offering X25519MLKEM768 negotiates it with the deployed Caddy, and record the result here.
6. Record which WebAuthn algorithms the instance accepts, and keep the list in line with what authenticators offer.
7. Keep a versioned format for anything sealed with `AGORA_ENCRYPTION_KEY`, so an algorithm change later does not need a flag day. The backup bundle already has a version byte; the file and string encryption do not.
