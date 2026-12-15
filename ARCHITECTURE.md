# DevYar architecture

The Worker starts at `src/index.ts` with D1, Telegram, an optional HTTP AI provider, REST and read-only MCP. The same Worker serves the management panel.

| Table | Identity | Lifecycle |
|---|---|---|
| messages | (chat_id, message_id) | Allowed group topics only. UTC Unix seconds. Cron deletes rows by date. Payload metadata carries message entities, media references and small processing flags. Reply indexes index actual parents within a topic. |
| resources | id, unique source_ref | Durable source of truth. A Telegram root uses `telegram:chat_id:message_id`. Dates are UTC Unix seconds. Approved snapshots survive cache expiry. |
| app_settings | id = 1 | Revisioned operational overrides and the most recent on-demand Telegram and AI checks. Credentials stay in Worker Secrets. |
| bot_users | telegram_id | Telegram identity and access role. Pending activation and attempt counters limit private invite redemption. Owner IDs come from `ADMIN_IDS`. |
| bot_invites | id, unique digest | Stores a SHA-256 digest, expiration, remaining uses and optional revocation. D1 batches bind each redemption to a single user through a unique claim nonce. |
| telegram_topics | (chat_id, topic_id) | Stores topic IDs observed in authorized groups, optional names from topic events and timestamps. |
| library_topics | id | Stores managed primary topics and children with optional Telegram destinations. |
| library_subjects | id | Stores editable subject labels. Archived subjects stay available to existing resources. |

`resources` stores original content, title, optional summary, the first kind and the primary category as SQL columns. Tags, links, source message IDs and metadata are structured JSON. Additional kinds use `metadata.additional_kinds` and related categories use `metadata.secondary_categories`. REST and MCP keep `kind` and expose the full `kinds` array. The kind filter matches any selected kind. Telegram metadata tracks origin, context completeness, per-message offsets, album IDs and delivery. Processing state is stored in `metadata.processing`. `revision` guards stale review actions and `pending_update` holds proposed revisions alongside the last approved snapshot.

The Telegram webhook accepts a reply and mention from an authorized user in configured groups. All topics are active by default. A selected scope uses `DISCUSSION_TOPIC_IDS` to restrict activity. The panel suggests topic IDs seen by the webhook and uses names when Telegram includes topic creation or edit events. Telegram captures enter the library after successful AI processing. A standalone mention sends the question to the model and returns its answer in the same topic. The temporary cache stores an empty command marker for the question, enabling webhook deduplication. Persian title and summary are the default enrichment output. Media enrichment uses captions and attachment types, while forwarding uses the original media message IDs.

Approval updates the library and queues delivery in one revision-guarded write. The primary library topic supplies one destination chat and thread. Child topics and curated subjects are independently stored in resource metadata. The publisher forwards the original root message, or its original album as one unit. Replies contribute to classification and tags. Telegram provides the channel of the root when forwarding origin data is available. Preview revision references are kept in the temporary message cache. The publisher records forwarded message IDs and classifies confirmed, ambiguous and partial delivery outcomes.

The panel serves static assets at `/admin/`. A configured credential pair opens a signed session. The panel API checks the session and validates the origin for writes. All active Telegram participants may use the bot's review, editing and publishing actions. REST keeps independent read, write and admin tokens. MCP uses read access and shares the search model with REST. Search normalizes Persian spelling and aliases without rewriting the tag labels displayed to users.

Migration 0003 extends the `resources` category and kind checks and copies the existing records and revisions. It retains `3d_simulation`, `llm_coding` and stored topic mappings. Migration 0004 adds Telegram membership, invites and the service-check field. Existing settings remain in force. Reclassification of a published resource leaves the original publication history in place.
