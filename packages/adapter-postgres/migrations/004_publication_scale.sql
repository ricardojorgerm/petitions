-- SPDX-License-Identifier: EUPL-1.2
-- SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

-- The scheduler looks up each automatic transition by state and due date.
CREATE INDEX petitions_due_close ON petitions USING btree (closes_on) WHERE (state = 'open'::text);
CREATE INDEX petitions_due_adhesion_end ON petitions USING btree (adhesion_ends_on) WHERE (state = 'adhesion'::text);
CREATE INDEX petitions_due_archive ON petitions USING btree (closed_on) WHERE (state = 'closed'::text);
CREATE INDEX petitions_due_purge ON petitions USING btree (archived_on) WHERE (state = 'archived'::text);

-- The trigger counts log entries by petition and day once per insert statement.
CREATE TABLE submissions_log_days (
    petition_id uuid NOT NULL,
    day date NOT NULL,
    count integer NOT NULL,
    CONSTRAINT submissions_log_days_pkey PRIMARY KEY (petition_id, day),
    CONSTRAINT submissions_log_days_count_check CHECK ((count > 0))
);
INSERT INTO submissions_log_days SELECT petition_id, day, count(*) FROM submissions_log GROUP BY petition_id, day;

CREATE FUNCTION count_submissions_log_days() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  INSERT INTO submissions_log_days AS held (petition_id, day, count)
    SELECT petition_id, day, count(*) FROM added GROUP BY petition_id, day
    ON CONFLICT (petition_id, day) DO UPDATE SET count = held.count + excluded.count;
  RETURN NULL;
END $$;

CREATE TRIGGER submissions_log_days AFTER INSERT ON submissions_log REFERENCING NEW TABLE AS added FOR EACH STATEMENT EXECUTE FUNCTION count_submissions_log_days();

DROP INDEX submissions_log_day;

-- Admissions, imports and publication look up group leaves by batch.
CREATE INDEX identity_commitments_batch ON identity_commitments USING btree (group_id, batch_no);
