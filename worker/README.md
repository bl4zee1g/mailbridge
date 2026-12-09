# mailbridge worker

The Cloudflare side of [mailbridge](../README.md).

- `email()` — called by Email Routing. Stores the raw message plus envelope in KV
  under a time-ordered key, and pushes a Discord notification if `DISCORD_WEBHOOK`
  is set. Mail to `spam@<domain>` is notification-only and is not stored.
- `fetch()` — the polling API: `GET /v1/messages`, `GET /v1/messages/:id`,
  `DELETE /v1/messages/:id`. Only requests from an A record of `ALLOWED_HOST`,
  with `Authorization: Bearer <API_TOKEN>`.
- `scheduled()` — every minute, pushes to Uptime Kuma and reports down when the
  oldest queued message is older than two minutes.

## Deploy

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/bl4zee1g/mailbridge/tree/main/worker)

The button clones this directory, provisions the `MAIL` KV namespace and prompts
for the secrets. For the manual flow:

```sh
bun install
wrangler kv namespace create MAIL          # replace the id in wrangler.jsonc
wrangler secret put ALLOWED_HOST           # mail.example.com
wrangler secret put API_TOKEN              # openssl rand -hex 32
wrangler secret put DISCORD_WEBHOOK        # optional
wrangler secret put KUMA_PUSH_URL          # optional
wrangler secret put PRIVATE_ADDRESSES      # optional, comma separated
wrangler deploy
```

`PRIVATE_ADDRESSES` is a comma separated list of recipients whose Discord
notification omits the body; set it as a secret (or a `vars` entry). The same
check runs when a message is queued, and the result is stored as `private` in
the KV metadata, so the server files mail by it and needs no second list.
Plus-addresses are stripped when matching.

For local development, copy `.dev.vars.example` to `.dev.vars` and run
`bun run dev`. `bun run check` typechecks.

## Notes

- Message bodies are capped at 25 MiB. KV is a queue, not storage: the server
  deletes each message after committing it locally.
- The fetch API resolves `ALLOWED_HOST` through DNS-over-HTTPS and caches the
  answer for 60 s (up to an hour if the lookup fails), so the allowed IP follows
  DDNS updates without redeploying.
