/**
 * Whose box it is (docs/agent-boxes.md, "Whose box it is").
 *
 * A box belongs to one person, `agent_boxes.owner_id`: the server owner unless they gave the box
 * to a member when creating it or later. The box's owner, and nobody else, sees and types in its
 * terminals (the live terminal and the maintenance shell) and decides its edge requests (domains,
 * pushes, pull requests). The server owner keeps everything else: creating, settings, stopping,
 * rebuilding, resetting, deleting, the CLI login and the audit trail.
 *
 * There is no way round that for the server owner:
 * - Changing a box's owner wipes it (changeBoxOwner in service.ts: a reset, so a new empty home
 *   volume and new tokens). Until boxd has done that wipe (`owner_wipe_owed_at`), nobody opens its
 *   terminals.
 * - A box whose owner is gone (the account was deleted, suspended, or left the server) has no
 *   owner for its terminals. Nobody opens them, the server owner included, until the server owner
 *   gives the box to someone, which wipes it, or deletes it. Its edge requests go to the server
 *   owner meanwhile, so the agent in it does not hang on an approval nobody can give.
 *
 * A box that is not on an API key (a subscription login) is always the server owner's, whatever
 * the column says: that login is the plan owner's own account, and the plan owner of a boxed
 * profile is the server owner (provider-terms.ts PLAN_OWNER_SQL).
 */

/** `b.owner_id` if that is still a person with an active account who is a member of the server, else NULL. */
const VALID_OWNER_SQL = `(SELECT om.user_id FROM server_members om JOIN users ou ON ou.id = om.user_id
    WHERE om.server_id = b.server_id AND om.user_id = b.owner_id AND NOT ou.bot AND ou.account_status = 'active')`;

/**
 * The box's owner, or NULL for a box that has none. With `b` (agent_boxes), `p` (its agent_profiles
 * row) and `srv` (its servers row) in scope.
 */
export const BOX_OWNER_SQL = `(CASE WHEN p.auth_mode = 'api_key' THEN ${VALID_OWNER_SQL} ELSE srv.owner_id END)`;

/**
 * Who may open the box's terminals: its owner, or NULL (nobody) for a box with no owner and for a
 * box whose wipe after a change of owner is still owed. Same scope as BOX_OWNER_SQL.
 */
export const BOX_TERMINAL_OWNER_SQL = `(CASE WHEN b.owner_wipe_owed_at IS NOT NULL THEN NULL ELSE ${BOX_OWNER_SQL} END)`;

/**
 * Who gets and decides the box's edge requests: its owner, else the server owner (a box with no
 * owner must not leave its agent waiting for ever). Same scope as BOX_OWNER_SQL.
 */
export const BOX_APPROVER_SQL = `COALESCE(${BOX_OWNER_SQL}, srv.owner_id)`;

/** Who decides the box's edge requests, or null when there is no such box. Runs as the table owner. */
export async function boxApproverId(db: any, boxId: string): Promise<string | null> {
    const row = (await db.query(
        `SELECT ${BOX_APPROVER_SQL} AS approver_id
         FROM agent_boxes b JOIN agent_profiles p ON p.id = b.profile_id JOIN servers srv ON srv.id = b.server_id WHERE b.id = $1`,
        [boxId]
    )).rows[0];
    return row?.approver_id?.trim() ?? null;
}

/** May this person decide the box's edge requests? */
export async function isBoxApprover(db: any, boxId: string, userId: string): Promise<boolean> {
    const approver = await boxApproverId(db, boxId);
    return approver !== null && approver === userId.trim();
}
