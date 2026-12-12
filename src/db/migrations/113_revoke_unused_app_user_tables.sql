-- 113: take app_user's privileges off eight tables that no app_user code path uses.
--
-- Migration 006 granted app_user SELECT/INSERT/UPDATE/DELETE on every table that existed then.
-- Seven of these (dm_pairs, emojis, message_attachments, message_reactions, relationships,
-- server_bans, sessions) are leftovers from chat features that were removed; nothing in src/
-- reads or writes them. schema_migrations is only used by the migration runner and the doctor
-- check, both as the owner. None has row-level security, so the grant was an open door for any
-- SQL injection or confused request that runs as app_user. Owner connections (migrations,
-- cleanDatabase) are not affected, nor are foreign-key cascades from an app_user delete (users,
-- messages, servers): PostgreSQL runs referential actions with the table owner's rights.
-- No table or column is dropped.
REVOKE ALL ON dm_pairs, emojis, message_attachments, message_reactions, relationships,
              server_bans, sessions, schema_migrations FROM app_user;
