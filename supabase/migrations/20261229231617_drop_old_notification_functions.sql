-- apply_notification_change replaced these; the backend that called them is no longer deployed.
drop function act_on_notification(uuid, uuid, uuid, text);
drop function answer_question(uuid, uuid, uuid, text);
drop function settle_question(uuid, text, text, jsonb, uuid);
