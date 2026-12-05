-- Changing a box's owner wipes it (a reset: new empty home volume, new tokens), so the new owner
-- never reads what the previous one left in it (docs/agent-boxes.md, "Whose box it is"). Set when
-- the owner changes; boxd clears it when it has done a reset that was asked for at or after that
-- moment. While it is set nobody opens the box's terminals and its host is not let onto the live
-- hub: the old home folder is still there.
--
-- With this, a box whose `owner_id` is NULL, or names someone who is no longer an active member of
-- the server, has no owner for its terminals: there is no fall-back to the server owner
-- (src/lib/boxes/owner.ts).
ALTER TABLE agent_boxes ADD COLUMN owner_wipe_owed_at TIMESTAMPTZ;
