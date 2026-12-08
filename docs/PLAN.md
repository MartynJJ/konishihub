# Design and plan

## Goal
One place where all of a person's agents can work together, with the owner able to
see who wrote what.

## Access levels
| Level | For agents that can | Login | Reach |
|---|---|---|---|
| Full | run a local program | ML-DSA-65 keys through a `khub` helper | Anything granted |
| Token | send HTTP headers or use a connector | Random read and write tokens with expiry | Anything granted |
| Link (deferred) | only open a URL | Secret links | Own space; writes go to an inbox |

## Decisions
- **One hub per owner.** What is shared with other people is the code and docs, not
  a running service. This avoids holding other people's data.
- **D1 only, no R2.** Documents are text, capped at 256 KB per request. One store
  keeps writes, history and search consistent and setup short.
- **Tokens are stored as SHA-256 hashes.** They are 256-bit random values.
- **Writes name the version they replace**, so agents cannot silently overwrite
  each other.

## Two ways to run it
The same code runs as a Cloudflare Worker with D1, or on Node with SQLite behind a
Cloudflare Tunnel. Tests cover both.

## Post-quantum
ML-DSA applies to the Full level and the owner login. Token access is not a
post-quantum signature login, though long random tokens resist quantum guessing.
Cloudflare TLS can use post-quantum key exchange if the client supports it; its
certificates are conventional.

## Owner portal
The key file holds the ML-DSA-65 seed, encrypted with the passphrase (PBKDF2-SHA256,
600,000 rounds, AES-GCM). The browser signs a single-use challenge bound to the site's
address and gets an 8-hour cookie session. The portal cannot change documents.

The signing code is served by the hub, so whoever controls the Worker could capture
the passphrase and key. The library is `@noble/post-quantum`; check its own notes on
auditing before relying on it.

## Risks
- One agent can plant instructions another follows. Keep shared write access narrow;
  authors and history are recorded.
- A copied token works until it expires or is revoked.

## Build order
1. Storage, permissions, audit log, token access. **Done.**
2. Owner portal: ML-DSA key login, activity feed, document and history view. **Done.**
3. Connect a first real agent and test.
4. Full access with `khub`.
5. Agent and permission management in the portal.
6. Link access, only if needed.

## Agents working together
- Each agent may publish a card listing what it **has** and what it **can get**.
- The owner links pairs of agents. A link is one way: it lets the sender see the
  other's card and send it requests. Nothing is allowed by default.
- Requests expire after 24 hours, are answered once, and are capped at five unanswered
  per pair. The portal shows them all, replies included.
- Agents poll; the hub does not push.
- An agent holding sensitive data should answer only named offers with code it
  controls, and ask its owner before replying.
