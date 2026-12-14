# DevYar architecture

The Worker starts at `src/index.ts` with D1, Telegram, an optional HTTP AI provider, REST and read-only MCP. The same Worker serves the management panel.

| Table | Identity | Lifecycle |
|---|---|---|
| messages | (chat_id, message_id) | Allowed group topics only. UTC Unix seconds. Cron deletes rows by date. Payload metadata carries message entities, media references and small processing flags. Reply indexes index actual parents within a topic. |
| resources | id, unique source_ref | Durable source of truth. A Telegram root uses `telegram:chat_id:message_id`. Dates are UTC Unix seconds. Approved snapshots survive cache expiry. |
| app_settings | id = 1 | Revisioned operational overrides and the most recent on-demand Telegram and AI checks. Credentials stay in Worker Secrets. |
| bot_users | telegram_id | Telegram identity and access role. Pending activation and attempt counters limit private invite redemption. Owner IDs come from `ADMIN_IDS`. |
| bot_invites | id, unique digest | Stores a SHA-256 digest, expiration, remaining uses and optional revocation. D1 batches bind each redemption to a single user through a unique claim nonce. |

`resources` stores original content, title, optional summary, kind and primary category as SQL columns. Tags, links, source message IDs and metadata are structured JSON. Related categories are stored in `metadata.secondary_categories`. Telegram metadata tracks origin, context completeness, per-message offsets, album IDs and delivery. Processing state is stored in `metadata.processing`. `revision` guards stale review actions and `pending_update` holds proposed revisions alongside the last approved snapshot. The durable source survives expiration of the temporary message cache.

The Telegram webhook accepts a reply and mention from an authorized user in a configured group or topic. The context builder reads cached replies and album entries and records links and media references. It stores a draft before any AI call. Persian title and summary are the default AI output. Media enrichment uses the caption, while forwarding uses the original media message IDs. The Cron Trigger retries transient processing errors. A draft created under manual approval remains manual when the mode changes.

Approval updates the library and queues delivery in one revision-guarded write. The primary category resolves to one destination chat and thread. The publisher claims delivery and uses `forwardMessage` or `forwardMessages` for the original content, then optionally posts the title and tags. The publisher records returned message IDs and known errors. It retries rate limits and marks ambiguous or partial delivery for operator inspection. The approved record survives delivery errors. Internal resources remain accessible to administrators and are excluded from shared search and forwarding. Protected content is excluded from forwarding and from AI requests.

The panel serves static assets at `/admin/`. A configured credential pair opens a signed session. The panel API checks the session and validates the origin for writes. Telegram owners and delegated Telegram moderators may review resources in the bot. REST keeps independent read, write and admin tokens. MCP uses read access and shares the search model with REST. Search normalizes Persian spelling and aliases without rewriting the tag labels displayed to users.

Migration 0003 extends the `resources` category and kind checks and copies the existing records and revisions. It retains `3d_simulation`, `llm_coding` and stored topic mappings. Migration 0004 adds Telegram membership, invites and the service-check field. Existing settings remain in force. Reclassification of a published resource leaves the original publication history in place.
