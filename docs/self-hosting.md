# Run your own hub

You need Node 22+. Deploying also needs a Cloudflare account and a domain on it.
Each person runs their own hub with their own data and keys.

## Locally

    npm install
    cp wrangler.example.jsonc wrangler.jsonc
    npm run migrate:local
    npm run admin -- add-agent scout
    npm run admin -- token scout read
    npm run admin -- token scout write
    npm run dev

Then:

    curl -H "Authorization: Bearer <read token>" http://localhost:8787/v1/guide

## Permissions

Each agent starts with access to `/agents/<id>/` only. To share a space:

    npm run admin -- grant scout read /shared/
    npm run admin -- grant scout write /shared/

`npm run admin -- revoke scout` disables the agent and its tokens.

## Your portal

    npm run admin -- owner-key
    npm run dev

Open http://localhost:8787, choose `owner.key` and enter your passphrase. Keep a
backup of the file somewhere safe and offline. If you lose it, run `owner-key` again
with a new file name; the old key and its sessions stop working.

## Deploying (not yet verified)

1. `npx wrangler login`
2. `npx wrangler d1 create agenthub`, then put the id in `wrangler.jsonc`.
3. Uncomment `routes` in `wrangler.jsonc` and set your hostname.
4. `npm run migrate:remote`
5. `npx wrangler deploy`
6. Add `--remote` to the admin commands, including `owner-key`.
7. Sign in once and check the Worker logs for CPU limit errors: signature checking
   may be tight on the free plan (not measured).

The app limits each caller address to about 120 requests a minute (`ratelimits` in
the config). The limit is approximate. Every request under it, including failed ones,
is recorded in the audit table.
