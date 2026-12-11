-- 112: pin every SECURITY DEFINER function's search_path with pg_temp last, and qualify tables.
--
-- When pg_temp is not named in search_path, PostgreSQL searches it FIRST, so app_user could
-- shadow a table or view with a temp one and make an owner-privileged function read or write
-- the wrong thing. 062 fixed the lookup helpers; this fixes the rest (034, 060, 064, 081).
-- Behaviour is unchanged. EXECUTE is revoked from PUBLIC on the trigger functions (a trigger
-- does not need the caller to hold EXECUTE); admin_join_instance_server keeps its app_user grant.

CREATE OR REPLACE FUNCTION public.drop_file_tagging() RETURNS trigger AS $$
BEGIN
    DELETE FROM public.file_tags WHERE file_id = NEW.id;
    DELETE FROM public.file_tag_jobs WHERE file_id = NEW.id;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp;

CREATE OR REPLACE FUNCTION public.admin_join_instance_server(p_user_id CHAR(26))
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_server_id CHAR(26);
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM public.users
        WHERE id = current_setting('app.current_user_id', true)::char(26)
          AND is_instance_admin AND account_status = 'active'
    ) THEN
        RAISE EXCEPTION 'only an instance admin may add users to the instance server'
            USING ERRCODE = 'insufficient_privilege';
    END IF;

    SELECT value INTO v_server_id FROM public.instance_config WHERE key = 'instance_server_id';
    IF v_server_id IS NULL OR NOT EXISTS (SELECT 1 FROM public.servers WHERE id = v_server_id) THEN
        RETURN false;
    END IF;

    IF NOT EXISTS (SELECT 1 FROM public.users WHERE id = p_user_id AND account_status = 'active') THEN
        RAISE EXCEPTION 'user % is not active', p_user_id USING ERRCODE = 'check_violation';
    END IF;

    INSERT INTO public.server_members (server_id, user_id) VALUES (v_server_id, p_user_id)
    ON CONFLICT DO NOTHING;
    RETURN true;
END;
$$;

CREATE OR REPLACE FUNCTION public.agent_profiles_host_mode_from_host()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    host_kind TEXT;
BEGIN
    SELECT kind INTO host_kind FROM public.agent_hosts WHERE id = NEW.host_id;
    IF host_kind = 'machine' THEN
        NEW.host_mode := true;
    ELSIF host_kind = 'box' THEN
        NEW.host_mode := false;
    END IF;
    RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.guard_file_owner_trust() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
    actor TEXT := current_setting('app.current_user_id', true);
    owner_id CHAR(26);
    trust_changed BOOLEAN;
BEGIN
    IF TG_OP = 'INSERT' THEN
        trust_changed := NEW.trusted_by IS NOT NULL OR NEW.trusted_at IS NOT NULL;
    ELSE
        trust_changed := NEW.trusted_by IS DISTINCT FROM OLD.trusted_by
            OR NEW.trusted_at IS DISTINCT FROM OLD.trusted_at;
    END IF;
    IF trust_changed THEN
        SELECT s.owner_id INTO owner_id FROM public.channels c JOIN public.servers s ON s.id = c.server_id
            WHERE c.id = CASE WHEN TG_OP = 'INSERT' THEN NEW.channel_id ELSE OLD.channel_id END;
        IF owner_id IS NULL OR owner_id::TEXT IS DISTINCT FROM actor
            OR NOT EXISTS (SELECT 1 FROM public.users u WHERE u.id = actor AND NOT u.bot)
            OR NOT public.is_server_member((SELECT c.server_id FROM public.channels c WHERE c.id = NEW.channel_id), actor)
        THEN
            RAISE EXCEPTION 'Only the server owner may change file trust' USING ERRCODE = '42501';
        END IF;
        IF NEW.trusted_by IS NOT NULL AND NEW.trusted_by IS DISTINCT FROM owner_id THEN
            RAISE EXCEPTION 'File trust must identify the server owner' USING ERRCODE = '42501';
        END IF;
        IF TG_OP = 'UPDATE' AND NEW.channel_id IS DISTINCT FROM OLD.channel_id THEN
            RAISE EXCEPTION 'Cannot move a file while changing trust' USING ERRCODE = '42501';
        END IF;
    END IF;
    -- A trust decision covers these exact encrypted bytes and their shared location.
    IF TG_OP = 'UPDATE' AND OLD.trusted_by IS NOT NULL AND (
        NEW.channel_id IS DISTINCT FROM OLD.channel_id OR NEW.message_id IS DISTINCT FROM OLD.message_id
        OR NEW.storage_key IS DISTINCT FROM OLD.storage_key OR NEW.encryption_iv IS DISTINCT FROM OLD.encryption_iv
        OR NEW.encryption_tag IS DISTINCT FROM OLD.encryption_tag
    ) THEN
        NEW.trusted_by := NULL;
        NEW.trusted_at := NULL;
    END IF;
    RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.drop_file_tagging() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.guard_file_owner_trust() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.agent_profiles_host_mode_from_host() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.admin_join_instance_server(CHAR(26)) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.admin_join_instance_server(CHAR(26)) TO app_user;
