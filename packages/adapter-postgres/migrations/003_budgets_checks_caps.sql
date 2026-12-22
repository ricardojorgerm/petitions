-- SPDX-License-Identifier: EUPL-1.2
-- SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

-- Quotas start at zero. Each budget counts by day and keyed hash, with an empty key for site-wide totals.
CREATE TABLE budgets (
    budget text NOT NULL,
    key bytea NOT NULL,
    day date NOT NULL,
    spent integer DEFAULT 1 NOT NULL,
    CONSTRAINT budgets_pkey PRIMARY KEY (budget, key, day),
    CONSTRAINT budgets_budget_check CHECK ((budget = ANY (ARRAY['email'::text, 'signing-email'::text, 'withdrawal-email'::text, 'guest-email'::text, 'admission'::text, 'admission-domain'::text, 'report-slot'::text, 'withdrawal-place'::text]))),
    CONSTRAINT budgets_spent_check CHECK ((spent > 0))
);
CREATE INDEX budgets_day ON budgets USING btree (day);

DROP TABLE email_rate, admission_places, admission_domains, guest_places, report_slots, withdrawal_places;

-- What the write schemas bound (core/src/schemas.ts and the petition document), said of the rows too, so nothing is
-- stored that the archive could not carry back. A length here is in characters, never more than the schema's count
-- of UTF-16 units; bytes are what the schema's base64url length holds.
ALTER TABLE author_profiles
    ADD CONSTRAINT author_profiles_handle_check CHECK ((handle ~ '^[a-z0-9-]{3,40}$'::text)),
    ADD CONSTRAINT author_profiles_display_name_check CHECK (((char_length(display_name) >= 1) AND (char_length(display_name) <= 80))),
    ADD CONSTRAINT author_profiles_bio_check CHECK ((char_length(bio) <= 1000)),
    ADD CONSTRAINT author_profiles_website_check CHECK ((char_length(website) <= 200)),
    ADD CONSTRAINT author_profiles_contact_check CHECK ((char_length(contact) <= 200));

ALTER TABLE credentials
    ADD CONSTRAINT credentials_id_check CHECK ((char_length(id) <= 1400)),
    ADD CONSTRAINT credentials_public_key_check CHECK ((octet_length(public_key) <= 2608)),
    ADD CONSTRAINT credentials_counter_check CHECK ((counter >= 0));

-- A keyring holds at most one wrap for each of its account's passkeys (credentials_cap below).
ALTER TABLE keyrings
    ADD CONSTRAINT keyrings_encrypted_keyring_check CHECK ((octet_length(encrypted_keyring) <= 150000)),
    ADD CONSTRAINT keyrings_passkey_wraps_check CHECK (((jsonb_typeof(passkey_wraps) = 'object'::text) AND (jsonb_array_length(jsonb_path_query_array(passkey_wraps, '$.*'::jsonpath)) <= 20))),
    ADD CONSTRAINT keyrings_recovery_wrap_check CHECK ((char_length(recovery_wrap) <= 400)),
    ADD CONSTRAINT keyrings_recovery_public_key_check CHECK ((octet_length(recovery_public_key) <= 1363)),
    ADD CONSTRAINT keyrings_write_public_key_check CHECK ((octet_length(write_public_key) <= 1363)),
    ADD CONSTRAINT keyrings_revision_check CHECK ((revision > 0));

ALTER TABLE vaults
    ADD CONSTRAINT vaults_blob_id_check CHECK ((blob_id ~ '^[A-Za-z0-9_-]{1,64}$'::text)),
    ADD CONSTRAINT vaults_data_check CHECK ((octet_length(data) <= 262144)),
    ADD CONSTRAINT vaults_revision_check CHECK ((revision > 0));

ALTER TABLE drafts
    ADD CONSTRAINT drafts_blob_id_check CHECK ((blob_id ~ '^[A-Za-z0-9_-]{1,64}$'::text)),
    ADD CONSTRAINT drafts_data_check CHECK ((octet_length(data) <= 262144)),
    ADD CONSTRAINT drafts_revision_check CHECK ((revision > 0));

-- A removed petition keeps empty text, no wraps and no reviewed count.
ALTER TABLE petitions
    ADD CONSTRAINT petitions_title_check CHECK ((char_length(title) <= 200)),
    ADD CONSTRAINT petitions_summary_check CHECK ((char_length(summary) <= 1000)),
    ADD CONSTRAINT petitions_recipient_check CHECK ((char_length(recipient) <= 300)),
    ADD CONSTRAINT petitions_adhesion_days_check CHECK (((adhesion_days >= 0) AND (adhesion_days <= 365))),
    ADD CONSTRAINT petitions_goals_check CHECK ((COALESCE((jsonb_typeof((goals -> 'milestones'::text)) = 'array'::text), false) AND (jsonb_array_length((goals -> 'milestones'::text)) <= 10) AND (NOT jsonb_path_exists(goals, '$.milestones[*] ? (@.type() != "number" || @ < 1 || @ > 10000000 || @ != @.floor())'::jsonpath)))),
    ADD CONSTRAINT petitions_privkey_wraps_check CHECK (((jsonb_typeof(privkey_wraps) = 'array'::text) AND (jsonb_array_length(privkey_wraps) <= 10))),
    ADD CONSTRAINT petitions_reviewed_count_check CHECK (((reviewed_count IS NULL) OR jsonb_path_exists(reviewed_count, '$.count ? (@.type() == "number" && @ >= 0 && @ == @.floor())'::jsonpath)));

ALTER TABLE reports
    ADD CONSTRAINT reports_details_check CHECK ((char_length(details) <= 2000)),
    ADD CONSTRAINT reports_closed_on_check CHECK (((status = 'closed'::text) = (closed_on IS NOT NULL)));

ALTER TABLE moderation_actions
    ADD CONSTRAINT moderation_actions_note_check CHECK ((char_length(note) <= 2000)),
    ADD CONSTRAINT moderation_actions_revision_check CHECK ((revision >= 0));

-- The most rows an account keeps in a table (TG_ARGV[0]), counting those other than the one written, which
-- TG_ARGV[1] tells apart: writing again a row it already holds is never refused. The routes refuse first, by
-- name (MAX_BLOBS_PER_ACCOUNT and MAX_CREDENTIALS_PER_ACCOUNT in core/src/schemas.ts).
CREATE FUNCTION reject_account_rows_over_cap() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE
  others integer;
BEGIN
  EXECUTE format('select count(*) from %I held where held.account_id = $1.account_id and held.%2$I <> $1.%2$I',
    TG_TABLE_NAME, TG_ARGV[1]) INTO others USING NEW;
  IF others >= TG_ARGV[0]::integer THEN
    RAISE EXCEPTION 'an account keeps at most % rows of %', TG_ARGV[0], TG_TABLE_NAME;
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER vaults_cap BEFORE INSERT ON vaults FOR EACH ROW EXECUTE FUNCTION reject_account_rows_over_cap('100', 'blob_id');
CREATE TRIGGER drafts_cap BEFORE INSERT ON drafts FOR EACH ROW EXECUTE FUNCTION reject_account_rows_over_cap('100', 'blob_id');
CREATE TRIGGER credentials_cap BEFORE INSERT ON credentials FOR EACH ROW EXECUTE FUNCTION reject_account_rows_over_cap('20', 'id');
