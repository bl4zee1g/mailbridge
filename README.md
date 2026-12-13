# mailbridge

One mailbox for every address on every domain, readable with any mail client.

Inbound mail goes through Cloudflare Email Routing into a Worker, which queues it
in KV (and optionally pings Discord). A small Bun server at home polls the Worker,
commits each message to SQLite, and only then deletes it from Cloudflare. The same
server exposes IMAP and SMTP submission over implicit TLS, so any mail client works.
Outbound mail is relayed through Cloudflare Email Sending, which does DKIM.

```
sender -> Cloudflare Email Routing -> Worker "mailbridge" -> KV (temporary)
                                             ^ poll + DELETE after local commit
homelab: bun server (systemd) ingest -> $MAIL_DATA/{mail.db,messages/}
                             IMAP :1993  SMTP submission :1465 (implicit TLS)
                             autoconfig HTTP 127.0.0.1:1341 (reverse-proxied)
client send -> server SMTP -> smtp.mx.cloudflare.net:465 (Cloudflare Email Sending)
```

## Repo layout

| Path                 | What                                                                         |
| -------------------- | ---------------------------------------------------------------------------- |
| `src/`               | The Bun server: IMAP, SMTP submission, ingest, SQLite + `.eml` store         |
| `worker/`            | The Cloudflare Worker: Email Routing handler, KV queue, polling API, Discord |
| `config.env.example` | Server configuration template                                                |

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/bl4zee1g/mailbridge/tree/main/worker)

## 1. Deploy the Worker

The button above clones `worker/` into your GitHub account, provisions the `MAIL`
KV namespace, asks for the secrets, and deploys through Workers Builds — so a push
to your copy redeploys automatically.
Then give the Worker a custom domain (for example `mailbridge.example.com`); that
URL is the server's `CF_API_URL`. The API is only served to requests whose
`cf-connecting-ip` is an A record of `ALLOWED_HOST`, and requires the shared
`API_TOKEN`.

Set `PRIVATE_ADDRESSES` as a Worker secret (or a `vars` entry) if you want
notifications for some recipients to omit the mail body and their mail to be
filed unseen. The Worker stamps that decision into the KV metadata, so the
server follows it without a second list. `spam@<domain>` is a notification-only
sink: mail to it is pushed to Discord and never stored.

The minute cron pushes to `KUMA_PUSH_URL` and reports down when the oldest queued
message is older than two minutes. (If you use [Uptime Kuma](https://github.com/louislam/uptime-kuma))

## 2. Route mail to the Worker

In the Cloudflare dashboard, enable Email Routing for the domain, then either:

- route selected addresses to the `mailbridge` Worker (Routing rules → custom
  address → action "Send to a Worker"), or
- set the catch-all rule to the Worker.

The Worker accepts whatever is routed to it; it marks mail to `PRIVATE_ADDRESSES`
as private, and the server files everything else already read in `Trash`, so only
chosen addresses light up.

Outbound needs Cloudflare **Email Sending** enabled for the domain (it adds the
DKIM/SPF records). Create an Email Sending token for the SMTP relay and put it in
`CF_SMTP_TOKEN`.

## 3. Run the server

Requirements: [Bun](https://bun.sh) and a TLS certificate for `MAIL_HOST` (certbot
DNS-01 works well when the host is behind Cloudflare). No runtime dependencies.

```sh
git clone https://github.com/bl4zee1g/mailbridge.git ~/data/mailbridge
mkdir -p ~/data/mail
cp config.env.example ~/data/mail/config.env && chmod 600 ~/data/mail/config.env
cd ~/data/mailbridge
bun src/passwd.ts        # prints MAIL_PASSWORD_HASH for config.env
bun src/index.ts         # reads config.env from $MAIL_DATA (default ~/data/mail)
```

Point `MAIL_HOST` at the public hostname (DNS-only, not proxied), open the ports in
your firewall, and map them on the router (993 → `IMAP_PORT`, 465 → `SMTP_PORT`).
The server also serves autoconfig/autodiscover on `HTTP_PORT` for a reverse proxy,
so clients can be configured by entering an address.

## Updating

```sh
cd ~/data/mailbridge
git pull
```

Restart the server process afterwards. It reads `config.env` and the certificate on
every reconnect/renewal tick, so only code changes need a restart. Data lives
outside the repo (`$MAIL_DATA`), so `git pull` never touches it.

## MCP server

`bun src/mcp.ts` speaks MCP over stdio and opens the same store as the IMAP server, so an
agent can read mailboxes and send mail. It has no new dependencies and needs no new config.

Tools: `list_mailboxes`, `list_messages`, `get_message`, `search_messages`, `send_email`.
Sending follows the same sender rules as SMTP submission, relays through Cloudflare Email
Sending, and files a copy in `Sent`. It refuses to run without `CF_SMTP_TOKEN`.

The process runs where `$MAIL_DATA` lives. When your client is on another machine, wrap it
over SSH (key auth) so the tool talks to the homelab:

```json
"mailbridge": {
  "type": "stdio",
  "command": "ssh",
  "args": ["-o", "BatchMode=yes", "user@host", "bun", "/home/user/data/mailbridge/src/mcp.ts"]
}
```

Reads and sends are safe beside the running server. It intentionally does not change flags
or move mail: the running IMAP server's change tracking is in-process, so such edits would
not reach connected clients until restart.

## Configuration

See `config.env.example` for the full list. The required keys are `MAIL_HOST`,
`MAIL_USER`, `MAIL_PASSWORD_HASH`, `CF_API_URL`, `CF_API_TOKEN` and `DEFAULT_FROM`.

Notable behavior:

- The Worker stamps each queued message with a `private` flag computed from its
  `PRIVATE_ADDRESSES` secret, and the server files based on it: private recipients
  land unseen in `INBOX`, everything else is stored already read in `Trash`.
  `TRASH_SUBJECTS` adds case-insensitive subject rules even for private recipients.
- A message is deleted from Cloudflare only after its `.eml` file is fsynced and
  the SQLite row is committed; redelivery is deduplicated by KV id.
- Incoming subjects are rewritten to `[To: <address>] <subject>` in the stored copy.
- Outgoing sender: `[address]` at the start of the subject wins, then the address of
  a replied-to `[To: address]` mail, then `DEFAULT_FROM`. The tags are stripped
  before sending, and Cloudflare rejects anything not on an onboarded domain. This
  lives on the server because outbound never touches the Worker; Email Sending
  validates the domain, it has no default sender setting.
- Login is a single account (argon2 hash), five failures per IP lock it for 15
  minutes; add fail2ban on the server journal for network-level bans.
