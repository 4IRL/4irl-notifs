-- A reminder group may carry an https link the app wants opened when a reminder
-- summary is tapped. NULL means none.
ALTER TABLE reminder_groups
    ADD COLUMN url text NULL
    CONSTRAINT reminder_groups_url_check CHECK (url ~ '^https://' AND octet_length(url) <= 2048);
