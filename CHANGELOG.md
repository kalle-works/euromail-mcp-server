# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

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
