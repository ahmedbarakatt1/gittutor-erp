-- Manual lesson links no longer use the simulated-room check. Preserve the
-- historical function and observations, but remove the obsolete worker grant.
revoke execute on function app_private.record_simulated_room_check(uuid,uuid,uuid,integer,text) from git_tutor_worker;
