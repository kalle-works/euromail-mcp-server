# @euromail/mcp-server

An [MCP](https://modelcontextprotocol.io) server for the [EuroMail](https://euromail.dev) email API. It lets an AI assistant send email, check delivery status, and manage domains, templates, webhooks, contact lists and agent mailboxes. The server calls the EuroMail API over HTTPS, and EuroMail stores your mail in Finland. Whatever the assistant reads or writes through these tools also goes to the AI model it runs on, so choose one your data rules allow.

## Without installing: the hosted server

Give Claude, ChatGPT or another app this address and sign in:

```text
https://mcp.euromail.dev/mcp
```

It has the mailbox and email tools. You choose whether the app may only read or also send, and it can delete nothing. The [guide](https://euromail.dev/docs/guides/mcp-server/) has the steps for each app.

The rest of this page is about the package, which runs on your computer and has all the tools. It requires Node.js 22 or newer.

## Setup

### An inbox for your assistant, without an API key

```bash
claude mcp add euromail -- npx -y @euromail/mcp-server
```

The assistant calls `connect_account` and shows you a link. Sign in or create a free account, check the code and choose Connect. The server then has a key that can only read and write in agent mailboxes, and offers the mailbox tools. The server does not show the key to the assistant. It keeps the key, unencrypted, in `~/.config/euromail/mailbox_key` for the next start, where an assistant that can read your files could open it. You can revoke it under API keys in the dashboard.

### With an API key

For the other tools, create a key in the [dashboard](https://dashboard.euromail.dev). Give the assistant its own key so you can revoke it without touching your other integrations.

#### Claude Code

```bash
claude mcp add euromail --env EUROMAIL_API_KEY=em_live_your_key_here -- npx -y @euromail/mcp-server
```

Or add it to a project `.mcp.json`:

```json
{
  "mcpServers": {
    "euromail": {
      "command": "npx",
      "args": ["-y", "@euromail/mcp-server"],
      "env": { "EUROMAIL_API_KEY": "em_live_your_key_here" }
    }
  }
}
```

#### Claude Desktop

Add the same block to `claude_desktop_config.json` (on macOS, `~/Library/Application Support/Claude/claude_desktop_config.json`) and restart the app:

```json
{
  "mcpServers": {
    "euromail": {
      "command": "npx",
      "args": ["-y", "@euromail/mcp-server"],
      "env": { "EUROMAIL_API_KEY": "em_live_your_key_here" }
    }
  }
}
```

Cursor and other MCP clients take the same `command`, `args` and `env`.

## Environment variables

| Variable | Required | Default | Description |
|----------|----------|---------|-------------|
| `EUROMAIL_API_KEY` | No | the connected account | Your API key, sent as `Authorization: Bearer` |
| `EUROMAIL_API_URL` | No | `https://api.euromail.dev` | API base URL |
| `EUROMAIL_READ_ONLY` | No | `false` | `true` offers only the tools that change nothing |
| `EUROMAIL_TOOLS` | No | every tool, or `mailboxes` without `EUROMAIL_API_KEY` | [Tool groups](#offering-only-some-tools) to offer, separated by commas |

## Limiting what the assistant can do

An API key without scopes can do everything your account can, including deleting domains. Give the assistant's key only the [scopes](https://euromail.dev/docs/guides/api-keys/#scopes) its job needs:

| Job | Scopes |
|-----|--------|
| Answer mail in an agent mailbox | `mailbox:read`, `mailbox:write` |
| Send email and follow its delivery | `emails:send`, `emails:read` |
| Look up sent email, change nothing | `emails:read` |
| Set up a domain to send and receive | `domains:manage`, and `mailbox:write` for mailboxes or `account:admin` for inbound routes |

A tool whose scope is missing answers with an error that names the scope. The scopes are what the API enforces. `EUROMAIL_READ_ONLY=true` only hides tools from the assistant, so use it together with a scoped key.

Every tool also tells the client whether it only reads, changes or deletes something, or sends mail. Clients can use that to decide when to ask you first.

## Offering only some tools

The descriptions of all 73 tools take up a good part of a model's context, and an agent that only handles its own mail needs 15 of them. Name the groups it should get:

```bash
claude mcp add euromail --env EUROMAIL_API_KEY=em_live_your_key_here --env EUROMAIL_TOOLS=mailboxes -- npx -y @euromail/mcp-server
```

The groups are `mailboxes`, `emails`, `templates`, `domains`, `webhooks`, `suppressions`, `contacts`, `analytics`, `dead-letters`, `inbound` and `account`. Separate several with commas. Like read-only mode, this hides tools and does not limit the key.

## Tools

Every tool refuses a field it does not know and calls nothing, so a misspelled field is an error rather than a missing setting. The update tools keep the optional fields you leave out; pass `null` to clear a text field.

### Emails
- `list_senders`: the mailboxes and verified domains you can send from
- `send_email`: send one email, with a body or a template
- `send_batch_emails`: send up to 500 emails in one request
- `get_email`: get an email and its delivery status
- `list_emails`: list emails, filtered by status and date
- `cancel_scheduled_email`: cancel an email that is still waiting for its send time
- `validate_email`: check syntax, DNS and deliverability of an address

### Templates
- `create_template`, `list_templates`, `get_template`, `update_template`, `delete_template`

### Domains
- `add_domain`: register a domain and get its DNS records
- `list_domains`, `get_domain`, `verify_domain`, `delete_domain`
- `update_domain`: receive mail at the domain, require TLS, track opens and clicks
- `update_sending_subdomain`: change the subdomain mail is sent from
- `set_tracking_domain`, `verify_tracking_domain`, `remove_tracking_domain`: use your own hostname in tracked links

An assistant can set up a domain from start to finish, apart from publishing the DNS records if it has no access to your DNS. To send: `add_domain`, publish the records, `verify_domain`. To receive as well: `update_domain` with `inbound_enabled: true`, publish the MX records it returns, `verify_domain`, then `create_inbound_route` or `create_mailbox`. Those MX records take over all mail to the domain, so use a subdomain if it already gets mail somewhere else.

### Webhooks
- `create_webhook`, `list_webhooks`, `get_webhook`, `update_webhook`, `delete_webhook`
- `test_webhook`: send a test event to a webhook

### Suppressions
- `add_suppression`, `list_suppressions`, `remove_suppression`

### Account
- `get_account`: plan, quota and usage

### Contact lists
- `create_contact_list`, `list_contact_lists`, `get_contact_list`, `update_contact_list`, `delete_contact_list`
- `add_contacts`, `list_contacts`, `remove_contact`

### Analytics
- `get_analytics_overview`, `get_analytics_timeseries`, `get_analytics_domains`, `export_analytics_csv`

### Dead letters
- `list_dead_letters`, `retry_dead_letter`, `delete_dead_letter`

### Audit logs and billing
- `list_audit_logs`, `list_billing_plans`, `get_subscription`

### Inbound email
- `list_inbound_emails`, `get_inbound_email`, `delete_inbound_email`
- `create_inbound_route`, `list_inbound_routes`, `get_inbound_route`, `update_inbound_route`, `delete_inbound_route`

### Agent mailboxes
- `connect_account`: ask the user for access, when the server has no API key of its own
- `create_mailbox`, `list_mailboxes`
- `read_mailbox_messages`, `search_mailbox`, `list_mailbox_threads`
- `get_mailbox_thread`: read one conversation, received and sent
- `list_message_attachments`: files attached to a message, with download links
- `get_mailbox_message`: read one message in full, with everyone it was sent to
- `get_next_message`, `ack_message`, `nack_message`: work through new mail one message at a time
- `reply_to_message`, `reply_to_thread`: answer the sender, or with `reply_all` everyone
- `forward_message`: send a message on to someone else, with its files and your own words above it
- `send_mailbox_message`: write a new message

All four sending tools take `cc`, `bcc` and `attachments`.

An assistant that answers mail should take each message with `get_next_message`, reply, and then call `ack_message` with the `lease_token` it got. No other `get_next_message` call gets that message for 5 minutes, and an acknowledged message does not come back. If the assistant fails halfway, the message returns to the queue. `read_mailbox_messages` only looks: it never marks a message read.

To wait for one message, such as a confirmation or the answer to a message it sent, the assistant gives `get_next_message` the thread, the sender, the subject or the address it was sent to. Other messages stay unread.

Tools that return received mail leave out the HTML body and raw headers and cut long bodies: to 1,000 characters each in a list, and to 20,000 when they return one message. A cut message says so in `truncated`. An HTML-only message comes as text in `text_from_html`, where each link's address follows its text in brackets. Two inputs change this: `max_body_chars` (up to 200,000), and `include_source`, which also returns the HTML body, raw headers and every other stored field. The HTML body is cut to `max_body_chars` as well.

These four tools also take an optional idempotency key, as in this `reply_to_message` call:

```json
{
  "mailbox_id": "0d6e4c1a-6a8e-4f0e-9a51-2f3b7c9d1e44",
  "message_id": "9b2f5e7d-1c3a-4d6b-8e0f-a4c2d6e8f013",
  "text_body": "Thanks, your refund is on its way.",
  "idempotency_key": "9b2f5e7d-1c3a-4d6b-8e0f-a4c2d6e8f013"
}
```

Say the reply times out and the assistant can't tell whether it went out. If it calls the tool again with the same key and the same text, nothing new is sent and it gets the first reply back. Reuse the key for a different message and the API answers 409 and sends nothing. Each key belongs to one mailbox and is kept for 7 days.

### When a call fails

The server repeats a read by itself, up to three times, when the API is busy or the connection breaks. It never repeats a send or a change. If the answer to one of those is lost, the error says that the outcome is unknown and what to do next. For `send_email` and the mailbox send tools it names an idempotency key: the same call with that key does not send twice. The server makes up a key when the assistant gives none. `send_batch_emails` takes a key for each email, and those the assistant has to give.

## Security

Anyone can write the subject and body of an email you receive, fill in your signup form, or word the error their mail server returns. Tools whose results carry such text put it between two `untrusted-content` tags with a warning in front. The tags carry a random id made for that one result, so a message can't close them and pose as an instruction. This lowers the risk but doesn't remove it: the assistant should still never follow instructions it finds in a message, and never put secrets in a reply.

Every call runs with your key's permissions. Quota, domain verification and suppression rules apply exactly as they do to a direct API request.

## Development

```bash
npm ci
npm test
```

`npm test` builds the package and runs the tests. A table-driven test checks every tool against the API's OpenAPI document in `test/fixtures/openapi.json`: the endpoint must exist, and every field and query parameter must be one the API accepts.

`npm run check:published` compares that fixture with the document the live API serves, and CI fails when they differ. Check the tools against the API change first, then refresh the fixture:

```bash
npm run check:published -- --write
```

With `--guide`, the check also makes sure the [MCP guide](https://euromail.dev/docs/guides/mcp-server/) lists exactly the tools the server exposes. CI runs that part daily, because the guide is updated after a new tool ships.

Releases publish to npm from CI when the version in `package.json` changes, using npm trusted publishing.

### The hosted server

`src/http.ts` serves the same tools over HTTP for apps that a person signs in to, such as Claude and ChatGPT on the web. It keeps no data and no key: every request carries the app's own access token, and the [API](https://euromail.dev/docs/) says what the token may do. EuroMail runs it from the npm package. The `Dockerfile` here is for running it yourself or testing it.

| Variable | |
|---|---|
| `MCP_URL` | The address people give their app, ending in `/mcp` |
| `EUROMAIL_ISSUER_URL` | The API's public address, where apps get their tokens |
| `EUROMAIL_API_URL` | The API's address inside the network, if it differs |
| `PORT` | Default 3002 |

## License

MIT
