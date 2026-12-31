# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.10.1] - 2026-12-31

### Added

- The MCP Registry entry links to the existing EuroMail.dev brand icon. Authentication and tools are unchanged.

### Fixed

- Refresh the OpenAPI fixture for the billing checkout documentation and conflict response; no MCP tool calls that endpoint.

## [1.10.0] - 2026-12-30

### Added

- `list_senders` shows the mailboxes and verified domains you can send from. Read-only mode leaves it out.
- `forward_message` sends a received message on to someone else, with its files and your own words above it.
- `get_mailbox_message` reads one message in full, with everyone it was sent to.
- `reply_to_message` and `reply_to_thread` take `reply_all`, `cc`, `bcc` and `attachments`.
- `send_mailbox_message` takes `bcc` and `attachments`.

## [1.9.3] - 2026-12-28

### Added

- The README and the MCP Registry entry give the address of the hosted server, `https://mcp.euromail.dev/mcp`.

## [1.9.2] - 2026-12-28

### Fixed

- The server for the network counts what a request takes as it arrives, also when it comes in tiny pieces, shares its memory by account and gives up on a body after ten seconds. Before, one person could keep it from serving others. The local server is unchanged.

## [1.9.1] - 2026-12-28

### Fixed

- The server for the network takes requests of up to 2 MB, as the API does, and only so many large ones at once. It refuses batches of messages, and leaves it to the app to try again after a throttled call. The local server is unchanged.

## [1.9.0] - 2026-12-27

### Added

- Support for the 2026-07-28 version of the MCP specification. Clients of earlier versions work as before.
- A server for the network, in `src/http.ts`, which EuroMail runs for apps that a person signs in to. It offers the mailbox and email tools, reading only unless the person allows sending, and none that deletes. The npm package starts the local server as before.

## [1.8.0] - 2026-12-27

### Added

- The server starts without an API key. `connect_account` gives the user a link, and once they choose Connect in the dashboard the server has a key for agent mailboxes. The assistant never sees the key.
- `get_next_message` can wait for one particular message: `thread_id`, `from`, `subject` and `to`.

### Changed

- A reply is shown without the earlier conversation quoted below it, and says so in `quoted_text_left_out`. `include_source` returns the whole text.

## [1.7.0] - 2026-12-27

### Added

- `EUROMAIL_TOOLS`: offer only some groups of tools. With `EUROMAIL_TOOLS=mailboxes` an agent gets the 13 mailbox tools, about a quarter of the text that all 70 take.
- The server tells the assistant how its tools fit together when it connects: how to find a mailbox, work through new mail and wait for a message.

### Fixed

- `text_from_html` dropped the address of every link, so an assistant could not see where a "Confirm your address" button led. The address now follows the link's text.

## [1.6.0] - 2026-12-27

### Added

- `update_domain`: turn receiving mail on or off for a domain and get the MX records to publish. Also sets `require_tls` and open and click tracking.
- `update_sending_subdomain`, `set_tracking_domain`, `verify_tracking_domain` and `remove_tracking_domain`.

### Changed

- `add_domain` and `verify_domain` say what comes next, so an assistant can take a domain from registration to receiving mail.

## [1.5.0] - 2026-12-25

### Added

- `cancel_scheduled_email`: cancel an email before its send time.
- `get_mailbox_thread`, `list_message_attachments` and `test_webhook`.

### Changed

- Reads are repeated, up to three times, when the API is busy or the connection breaks. Sends and changes never are.
- When the answer to a send or a change is lost, the error says that the outcome is unknown and what to do. Sends get an idempotency key if the caller gives none, and the error names it, so repeating the call can't send twice.
- An error for too many requests says how long to wait.

### Security

- Ids must be UUIDs. Before, an id of `..` turned a call into one to another address of the API.
- Updated dependencies, among them zod 4 and fixes for known vulnerabilities.

## [1.4.1] - 2026-12-25

### Security

- `reply_to_message` and `reply_to_thread` mark their results as untrusted: the answer repeats the subject, which the other side wrote.

### Fixed

- The README and the 1.4.0 notes said `include_source` returns every field whole. The HTML body is cut to `max_body_chars` too.

## [1.4.0] - 2026-12-25

### Added

- `max_body_chars` and `include_source` on the tools that return received mail.

### Changed

- Tools that return received mail leave out the HTML body, raw headers and other technical fields, and cut long bodies: to 1,000 characters each in a list, 20,000 for one message. A page of 20 messages could be hundreds of kilobytes, more than many assistants can take in. `include_source` returns every field; the HTML body is still cut to `max_body_chars`.
- An HTML-only message comes as text, in `text_from_html`.

### Security

- A received message could contain the tag that ends the untrusted part of a result and so pass the rest of its text off as trusted. The tags now carry a random id made for each result, and look-alike tags inside the text are defused.
- `list_contacts`, `get_email`, `list_emails` and `list_dead_letters` mark their results as untrusted too. Signup form data and mail server replies are written by outsiders.

## [1.3.0] - 2026-12-25

### Added

- `get_next_message`, `ack_message` and `nack_message`: take one new message from an agent mailbox, then mark it dealt with or put it back. Until now nothing could mark a message read, so an assistant that checked for unread mail saw the messages it had answered again.
- Annotations on every tool that say whether it only reads, changes or deletes something, or sends mail.
- `EUROMAIL_READ_ONLY=true` offers only the tools that change nothing.
- The README says which API key scopes fit which job.

## [1.2.0] - 2026-12-25

### Added

- `send_email` and `send_batch_emails` take every field the API accepts. New on both: attachments, headers, metadata, stream, tracking and transactional. New on batch emails: cc, bcc, reply_to, send_at and idempotency_key.
- `create_inbound_route` and `update_inbound_route` take `skip_spam_webhooks`.

### Changed

- Every tool refuses fields it does not know. They used to be dropped without a word, so a batch email with `send_at` went out at once.
- Email status, webhook event types and suppression reasons are fixed lists. `list_emails` no longer suggests `delivered`, a status no email gets (`sent` means the recipient's server accepted it), and `add_suppression` no longer suggests `bounce`, which the API fails on.
- `add_contacts` refuses `email` together with `contacts`. The API ignored the single address.

### Fixed

- `update_contact_list`, `update_template` and `update_inbound_route` keep the optional fields you leave out. Renaming a contact list used to turn its double opt-in off, and changing a route's pattern removed its webhook.
- Descriptions now give the batch limit (500), the date format of `list_emails` and the inbound pattern rules.

## [1.1.1] - 2026-12-24

### Added

- `server.json` and the `mcpName` field, so the server is listed in the official MCP Registry as `io.github.kalle-works/euromail`. The tools are unchanged.

## [1.1.0] - 2026-12-07

### Added

- `reply_to_thread`: reply in a mailbox thread. It answers the newest message the mailbox received in the thread.
- `send_mailbox_message`: send a new message from a mailbox, or a follow-up in one of its threads.
- An optional idempotency key on `reply_to_message` and the two new tools. Sending again with the same key and the same message returns the first send instead of sending a second one.

## [1.0.1] - 2026-10-29

### Changed

- The first release published from CI through npm trusted publishing, with a provenance attestation that links the package to this repository's source.

### Fixed

- The README no longer says your mail stays in the EU: what the assistant reads also goes to the AI model it runs on.

## [1.0.0] - 2026-10-29

### Added

- First release: 56 tools covering email sending and status, templates, domains, webhooks, suppressions, contact lists, analytics, inbound email, dead letters, billing and agent mailboxes.
