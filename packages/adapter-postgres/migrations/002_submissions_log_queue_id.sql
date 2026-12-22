-- SPDX-License-Identifier: EUPL-1.2
-- SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

-- Each accepted submission has its own queue ID because repeated signatures can share a ciphertext hash.
ALTER TABLE submissions_log_queue
    ADD COLUMN id uuid DEFAULT gen_random_uuid() NOT NULL,
    ADD COLUMN submission_id uuid,
    DROP CONSTRAINT submissions_log_queue_pkey,
    ADD CONSTRAINT submissions_log_queue_pkey PRIMARY KEY (id),
    ADD CONSTRAINT submissions_log_queue_submission_id_key UNIQUE (submission_id);
