# DevYar Workers migration

The Worker starts at `src/index.ts` with D1, Telegram, an optional HTTP AI provider and read-only MCP. The initial D1 library is empty.

| Table | Identity | Lifecycle |
|---|---|---|
| messages | (chat_id, message_id) | Allowed group topics only. UTC Unix seconds. Cron deletes rows by date. Payload metadata carries message entities, media references and small processing flags. Reply indexes index actual parents within a topic. |
| resources | id, unique source_ref | Durable source of truth. A Telegram root uses `telegram:chat_id:message_id`. Dates are UTC Unix seconds. Approved snapshots survive cache expiry. |

`resources` stores content, title, optional summary and kind/category as SQL columns. Topics, links, source message IDs and optional metadata are structured JSON. Telegram metadata tracks provenance, context completeness, per-message offsets, and delivery state. `revision` guards stale review actions and `pending_update` holds proposed revisions without changing the last approved snapshot. `messages` and `resources` have independent lifecycles and no foreign key.

Reuse the legacy parser's HTTP-only and bare-domain checks, Telegram UTF-16 entity slicing and Persian normalization in the new modules. Replace SQLite and polling adapters, attachment downloads, taxonomy, revision workflow and API/panel entry points. Context reconstruction, asynchronous delivery state, Worker HTTP handlers and MCP are new. No local file or container is required in the Worker.

Store updates through D1 prepared statements and revision-guarded writes. Approval updates the library and queues the destination in one write. Claim Telegram publication before making requests. Publish a short post with tags and original-message links. Uncertain outcomes require reconciliation. A failed Telegram request leaves the approved library record available. Internal resources never enter shared listings or Telegram publication. They remain accessible to explicitly authorized administrators.

The admin panel serves static assets from the Worker at `/admin/`. A single configured credential pair opens a signed session. The panel API requires the session and checks request origin for writes. The separate `app_settings` row holds runtime overrides for operational settings. Credentials stay in Worker Secrets.
