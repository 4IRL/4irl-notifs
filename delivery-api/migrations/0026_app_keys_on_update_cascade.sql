-- 0026_app_keys_on_update_cascade: an operator rename of an app id (see the
-- POST /v1/admin/apps/{app_id}/rename endpoint) moves app_bindings.app_id in
-- place with one UPDATE, which works for both normal and registrar bindings
-- and keeps every column. app_keys.app_id references that key, so the FK must
-- follow the update. Deleting a binding still deletes its keys. Forward-only.

ALTER TABLE app_keys
  DROP CONSTRAINT app_keys_app_id_fkey,
  ADD CONSTRAINT app_keys_app_id_fkey
    FOREIGN KEY (app_id) REFERENCES app_bindings (app_id) ON DELETE CASCADE ON UPDATE CASCADE;
