-- A box belongs to a person (docs/agent-boxes.md, "Whose box it is"). Until now the server owner
-- was every box's owner: the one who sees and types in its terminals and decides its edge requests.
-- `owner_id` names that person. Existing boxes go to their server's owner, so nothing changes for
-- them. NULL (the owner's account was deleted) falls back to the server owner in code, as does an
-- owner who is no longer a member of the server (src/lib/boxes/owner.ts).
ALTER TABLE agent_boxes ADD COLUMN owner_id CHAR(26) REFERENCES users(id) ON DELETE SET NULL;

UPDATE agent_boxes b SET owner_id = s.owner_id FROM servers s WHERE s.id = b.server_id;

CREATE INDEX agent_boxes_owner ON agent_boxes (owner_id) WHERE owner_id IS NOT NULL;
