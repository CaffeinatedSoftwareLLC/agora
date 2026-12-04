/**
 * Whose box it is (docs/agent-boxes.md, "Whose box it is").
 *
 * A box belongs to one person, `agent_boxes.owner_id`: the server owner unless they gave the box
 * to a member when creating it or later. The box's owner, and nobody else, sees and types in its
 * terminals (the live terminal and the maintenance shell) and decides its edge requests (domains,
 * pushes, pull requests). The server owner keeps everything else: creating, settings, stopping,
 * rebuilding, resetting, deleting, the CLI login and the audit trail.
 *
 * The owner falls back to the server owner when `owner_id` is empty (that account was deleted) or
 * names someone who is no longer a member of the server, so a box is never left with nobody who
 * can answer it, and leaving a server ends a person's access to its boxes.
 *
 * A box that is not on an API key (a subscription login) is always the server owner's, whatever
 * the column says: that login is the plan owner's own account, and the plan owner of a boxed
 * profile is the server owner (provider-terms.ts PLAN_OWNER_SQL). So a server that changes hands
 * takes those boxes' terminals with it, as it takes who may wake them.
 */

/** The box's owner, with `b` (agent_boxes), `p` (its agent_profiles row) and `srv` (its servers row) in scope. */
export const BOX_OWNER_SQL = `(CASE WHEN p.auth_mode = 'api_key' THEN COALESCE(
    (SELECT om.user_id FROM server_members om WHERE om.server_id = b.server_id AND om.user_id = b.owner_id),
    srv.owner_id) ELSE srv.owner_id END)`;

/** The box's owner, or null when there is no such box. Runs as the table owner. */
export async function boxOwnerId(db: any, boxId: string): Promise<string | null> {
    const row = (await db.query(
        `SELECT ${BOX_OWNER_SQL} AS owner_id
         FROM agent_boxes b JOIN agent_profiles p ON p.id = b.profile_id JOIN servers srv ON srv.id = b.server_id WHERE b.id = $1`,
        [boxId]
    )).rows[0];
    return row?.owner_id?.trim() ?? null;
}

/** Is this person the box's owner? */
export async function isBoxOwner(db: any, boxId: string, userId: string): Promise<boolean> {
    const owner = await boxOwnerId(db, boxId);
    return owner !== null && owner === userId.trim();
}
