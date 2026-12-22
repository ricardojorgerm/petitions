-- SPDX-License-Identifier: EUPL-1.2
-- SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

-- Delivery lists shared as a link: the locked file is in the list store, one object per part (`<file_id>/<n>`).
-- `uploading` becomes `live` once the author's browser says every part is sent; a live list ends `gone`, an unfinished
-- upload `dropped`; the sweep removes an ended list's parts, then forgets a dropped one. `gone` rows stay, so an
-- opening is shared once.
CREATE TABLE shared_lists (
    file_id text PRIMARY KEY CHECK (file_id ~ '^[A-Za-z0-9_-]{22}$'),
    petition_id uuid NOT NULL REFERENCES petitions(id),
    export_no integer NOT NULL,
    -- The bytes stored so far: the locked file's size once it is live.
    bytes integer NOT NULL DEFAULT 0 CHECK (bytes >= 0),
    -- The most its opening may make: parts past it are refused.
    allowed_bytes integer NOT NULL CHECK (allowed_bytes > 0),
    parts_stored integer NOT NULL DEFAULT 0 CHECK (parts_stored >= 0),
    state text NOT NULL DEFAULT 'uploading' CHECK (state IN ('uploading', 'live', 'gone', 'dropped')),
    downloads integer NOT NULL DEFAULT 0,
    expires_on date NOT NULL,
    -- The author's own copy of the link, encrypted in their browser: kept only while the list may still be shared.
    author_link text CHECK (author_link IS NULL OR state IN ('uploading', 'live'))
);

-- One live link and one unfinished upload per petition, and one link per list opening ever.
CREATE UNIQUE INDEX shared_lists_one_live ON shared_lists (petition_id) WHERE state = 'live';
CREATE UNIQUE INDEX shared_lists_one_upload ON shared_lists (petition_id) WHERE state = 'uploading';
CREATE UNIQUE INDEX shared_lists_one_per_opening ON shared_lists (petition_id, export_no) WHERE state IN ('live', 'gone');
-- The scheduler's expiry and sweep.
CREATE INDEX shared_lists_open ON shared_lists (expires_on) WHERE state IN ('uploading', 'live');
CREATE INDEX shared_lists_unswept ON shared_lists (file_id) WHERE state = 'dropped' OR (state = 'gone' AND parts_stored > 0);
