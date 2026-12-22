-- SPDX-License-Identifier: EUPL-1.2
-- SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

-- Routes enforce blob and passkey limits under the account lock. Archive restores can exceed those limits.
DROP TRIGGER vaults_cap ON vaults;
DROP TRIGGER drafts_cap ON drafts;
DROP TRIGGER credentials_cap ON credentials;
DROP FUNCTION reject_account_rows_over_cap();

-- Only groups use a published copy. The server builds views for the other public tables at startup.
-- Drop dependent views before dropping a column or changing its type.
DO $$
DECLARE
  copied text;
BEGIN
  FOREACH copied IN ARRAY ARRAY['published_petitions', 'published_author_profiles', 'petition_versions',
    'petition_changes', 'ticket_keys', 'ticket_epoch_keys', 'limit_changes', 'retrievals', 'explore_snapshot']
  LOOP
    EXECUTE format('DROP TABLE %I.%I CASCADE', current_setting('petitions.public_schema'), copied);
  END LOOP;
END $$;

-- Explore searches petitions through their view, which blanks a hidden petition's text (published-columns.ts):
-- the search index is on that expression, over the rows the view shows.
DROP INDEX petitions_search;
CREATE INDEX petitions_search ON petitions USING gin ((CASE WHEN moderation_hidden THEN ''::tsvector ELSE search END)) WHERE (state <> 'draft'::text);
