-- SPDX-License-Identifier: EUPL-1.2
-- SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

-- submissions: each record's hash, as the log names it, kept with the row: an export and its stamp find a record's
-- log entries without hashing every ciphertext of the petition again.
ALTER TABLE submissions ADD COLUMN ciphertext_hash bytea GENERATED ALWAYS AS (sha256(ciphertext)) STORED;
CREATE INDEX submissions_ciphertext ON submissions USING btree (petition_id, ciphertext_hash);

-- Spent tickets and admissions are dropped with their epoch.
CREATE INDEX spent_tickets_epoch ON spent_tickets USING btree (epoch_id);
CREATE INDEX spent_admissions_epoch ON spent_admissions USING btree (epoch_id);

-- The issuance cache stores email requests by fingerprint.
ALTER TABLE ticket_issuance_cache
    DROP CONSTRAINT ticket_issuance_cache_check,
    DROP CONSTRAINT ticket_issuance_cache_pkey,
    DROP COLUMN account_id,
    DROP COLUMN blind_signature,
    DROP COLUMN route,
    ADD CONSTRAINT ticket_issuance_cache_pkey PRIMARY KEY (request_fingerprint);

-- A keyring holds at most one wrap per passkey. Archive restores can exceed the passkey limit.
ALTER TABLE keyrings
    DROP CONSTRAINT keyrings_passkey_wraps_check,
    ADD CONSTRAINT keyrings_passkey_wraps_check CHECK ((jsonb_typeof(passkey_wraps) = 'object'::text));

ALTER TABLE submissions_log_days ADD CONSTRAINT submissions_log_days_petition_id_fkey FOREIGN KEY (petition_id) REFERENCES petitions(id);

-- The scheduler's expiry purges, the resume lookup and the automated-hide quota each read by these columns.
CREATE INDEX challenges_expiry ON challenges USING btree (expires_at);
CREATE INDEX admission_upgrades_expiry ON admission_upgrades USING btree (expires_at);
CREATE INDEX retrievals_resume_token ON retrievals USING btree (resume_token_hash) WHERE (resume_token_hash IS NOT NULL);
CREATE INDEX retrievals_resume_expiry ON retrievals USING btree (resume_expires) WHERE (resume_expires IS NOT NULL);
CREATE INDEX moderation_actions_quota ON moderation_actions USING btree (actor, day);
