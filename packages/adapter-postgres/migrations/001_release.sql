-- SPDX-License-Identifier: EUPL-1.2
-- SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

-- migrate.ts applies this schema once to an empty database.
-- Signer rows have no account link or clear nullifier. Public events use days and clock slots.
-- Immutable petition text can only be emptied after a one-way removal.

CREATE FUNCTION guard_petition_text() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
begin
  if old.removed_on is not null and new.removed_on is distinct from old.removed_on then
    raise exception 'removals are one-way';
  end if;
  if (new.title, new.summary, new.recipient) is distinct from (old.title, old.summary, old.recipient) then
    if new.title = '' and new.summary = '' and new.recipient = ''
      and exists (select 1 from removals r where r.petition_id = old.id) then
      return new;
    end if;
    raise exception 'petition text is immutable';
  end if;
  return new;
end $$;

CREATE FUNCTION reject_removal_change() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
begin
  raise exception 'removals are one-way';
end $$;

CREATE FUNCTION reject_version_change() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
begin
  if tg_op = 'UPDATE'
    and new.document is null
    and new.petition_id = old.petition_id
    and new.version_hash = old.version_hash
    and new.publish_evidence = old.publish_evidence
    and new.day = old.day
    and exists (select 1 from removals r where r.petition_id = old.petition_id) then
    return new;
  end if;
  raise exception 'petition_versions rows are immutable';
end $$;

CREATE TABLE accounts (
    id text NOT NULL,
    created_day date NOT NULL,
    user_handle bytea NOT NULL,
    CONSTRAINT accounts_pkey PRIMARY KEY (id),
    CONSTRAINT accounts_user_handle_key UNIQUE (user_handle)
);

CREATE TABLE administrator (
    singleton boolean DEFAULT true NOT NULL,
    account_id text NOT NULL,
    setup_pending boolean NOT NULL,
    setup_expires_at timestamp with time zone,
    CONSTRAINT administrator_singleton_check CHECK (singleton),
    CONSTRAINT administrator_pkey PRIMARY KEY (singleton)
);

CREATE TABLE admission_domains (
    domain_key bytea NOT NULL,
    day date NOT NULL,
    admitted integer NOT NULL,
    CONSTRAINT admission_domains_pkey PRIMARY KEY (domain_key, day)
);

CREATE TABLE admission_places (
    day date NOT NULL,
    reserved integer NOT NULL,
    CONSTRAINT admission_places_pkey PRIMARY KEY (day)
);

CREATE TABLE admission_upgrades (
    capsule_hash bytea NOT NULL,
    blinded_hash bytea NOT NULL,
    epoch_id text NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    CONSTRAINT admission_upgrades_pkey PRIMARY KEY (capsule_hash)
);

CREATE TABLE allowance_spent (
    epoch_id text NOT NULL,
    tag_hash bytea NOT NULL,
    batch_hash bytea NOT NULL,
    CONSTRAINT allowance_spent_pkey PRIMARY KEY (epoch_id, tag_hash)
);

CREATE TABLE attestation_statements (
    id uuid NOT NULL,
    plugin_id text NOT NULL,
    statement bytea NOT NULL,
    day date NOT NULL,
    CONSTRAINT attestation_statements_pkey PRIMARY KEY (id)
);

CREATE TABLE author_profiles (
    account_id text NOT NULL,
    handle text NOT NULL,
    display_name text NOT NULL,
    bio text NOT NULL,
    website text NOT NULL,
    contact_relay boolean NOT NULL,
    member_since date NOT NULL,
    contact text DEFAULT ''::text NOT NULL,
    CONSTRAINT author_profiles_handle_key UNIQUE (handle),
    CONSTRAINT author_profiles_pkey PRIMARY KEY (account_id)
);

CREATE TABLE challenges (
    challenge_hash bytea NOT NULL,
    purpose text NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    reserved_for bytea,
    CONSTRAINT challenges_pkey PRIMARY KEY (challenge_hash)
);

CREATE TABLE credentials (
    id text NOT NULL,
    account_id text NOT NULL,
    public_key bytea NOT NULL,
    counter bigint DEFAULT 0 NOT NULL,
    counter_assertion bytea,
    transports text[] DEFAULT '{}'::text[] NOT NULL,
    prf_capable boolean NOT NULL,
    created_day date NOT NULL,
    CONSTRAINT credentials_pkey PRIMARY KEY (id)
);

CREATE TABLE deleted_accounts (
    account_mac bytea NOT NULL,
    CONSTRAINT deleted_accounts_pkey PRIMARY KEY (account_mac)
);

CREATE TABLE drafts (
    account_id text NOT NULL,
    blob_id text NOT NULL,
    data bytea NOT NULL,
    updated_day date NOT NULL,
    revision bigint DEFAULT 1 NOT NULL,
    CONSTRAINT drafts_pkey PRIMARY KEY (account_id, blob_id)
);

CREATE TABLE email_queue (
    id uuid NOT NULL,
    send_after timestamp with time zone NOT NULL,
    sealed_message bytea NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    CONSTRAINT email_queue_pkey PRIMARY KEY (id)
);

CREATE TABLE email_rate (
    key_hash bytea NOT NULL,
    day date NOT NULL
);

CREATE TABLE explore_snapshot (
    day date NOT NULL,
    petition_id uuid NOT NULL,
    received_3d integer NOT NULL,
    received_prev_3d integer NOT NULL,
    received_total integer NOT NULL,
    score double precision NOT NULL,
    CONSTRAINT explore_snapshot_pkey PRIMARY KEY (day, petition_id)
);

CREATE TABLE group_roots (
    group_id text NOT NULL,
    batch_no integer NOT NULL,
    root text NOT NULL,
    size integer NOT NULL,
    logged boolean DEFAULT false NOT NULL,
    slot_no integer NOT NULL,
    slot_minutes integer NOT NULL,
    edge text[],
    CONSTRAINT group_roots_pkey PRIMARY KEY (group_id, batch_no)
);

CREATE TABLE groups (
    id text NOT NULL,
    family text NOT NULL,
    generation integer NOT NULL,
    opened_at timestamp with time zone NOT NULL,
    overlap_until timestamp with time zone,
    close_at_size integer,
    closed_at timestamp with time zone,
    started_by text,
    evidence text,
    CONSTRAINT groups_closed_day CHECK (((closed_at IS NULL) OR (closed_at = (date_trunc('day'::text, (closed_at AT TIME ZONE 'UTC'::text)) AT TIME ZONE 'UTC'::text)))),
    CONSTRAINT groups_opened_day CHECK ((opened_at = (date_trunc('day'::text, (opened_at AT TIME ZONE 'UTC'::text)) AT TIME ZONE 'UTC'::text))),
    CONSTRAINT groups_family_generation_key UNIQUE (family, generation),
    CONSTRAINT groups_pkey PRIMARY KEY (id)
);

CREATE TABLE guest_places (
    day date NOT NULL,
    reserved integer NOT NULL,
    CONSTRAINT guest_places_pkey PRIMARY KEY (day)
);

CREATE TABLE identity_commitments (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    group_id text NOT NULL,
    commitment text NOT NULL,
    batch_no integer,
    CONSTRAINT identity_commitments_group_id_commitment_key UNIQUE (group_id, commitment),
    CONSTRAINT identity_commitments_pkey PRIMARY KEY (id)
);

CREATE TABLE intake_batches (
    id text NOT NULL,
    digest text NOT NULL,
    cutoff timestamp with time zone NOT NULL,
    CONSTRAINT intake_batches_pkey PRIMARY KEY (id)
);

CREATE TABLE intake_operations (
    id text NOT NULL,
    batch_id text,
    digest text,
    outcome text NOT NULL,
    day date,
    CONSTRAINT intake_operations_pkey PRIMARY KEY (id),
    CONSTRAINT intake_operations_digest_check CHECK ((digest ~ '^[0-9a-f]{64}$'::text)),
    CONSTRAINT intake_operations_outcome_check CHECK ((outcome = ANY (ARRAY['published'::text, 'suppressed'::text]))),
    CONSTRAINT intake_operations_replay_proof_check CHECK (((batch_id IS NOT NULL) OR (digest IS NOT NULL)))
);

CREATE TABLE keyrings (
    account_id text NOT NULL,
    encrypted_keyring bytea NOT NULL,
    passkey_wraps jsonb NOT NULL,
    recovery_wrap text NOT NULL,
    recovery_public_key bytea NOT NULL,
    updated_day date NOT NULL,
    revision bigint DEFAULT 1 NOT NULL,
    write_public_key bytea NOT NULL,
    recovery_public_key_digest bytea GENERATED ALWAYS AS (sha256(recovery_public_key)) STORED,
    CONSTRAINT keyrings_pkey PRIMARY KEY (account_id),
    CONSTRAINT keyrings_recovery_public_key_digest_key UNIQUE (recovery_public_key_digest)
);

CREATE TABLE limit_changes (
    id uuid NOT NULL,
    revision integer NOT NULL,
    credential_id text NOT NULL,
    evidence text NOT NULL,
    day date NOT NULL,
    nonce_hash bytea,
    request_hash bytea,
    limit_values jsonb DEFAULT '{}'::jsonb NOT NULL,
    CONSTRAINT limit_changes_nonce_hash_key UNIQUE (nonce_hash),
    CONSTRAINT limit_changes_pkey PRIMARY KEY (id)
);

CREATE TABLE moderation_actions (
    id uuid NOT NULL,
    petition_id uuid NOT NULL,
    action text NOT NULL,
    category text,
    policy_version text NOT NULL,
    note text DEFAULT ''::text NOT NULL,
    actor text NOT NULL,
    credential_id text,
    evidence text NOT NULL,
    revision integer NOT NULL,
    day date NOT NULL,
    nonce_hash bytea,
    request_hash bytea,
    CONSTRAINT moderation_actions_actor_check CHECK ((actor = ANY (ARRAY['person'::text, 'automated'::text]))),
    CONSTRAINT moderation_actions_credential_check CHECK (((actor = 'person'::text) = (credential_id IS NOT NULL))),
    CONSTRAINT moderation_actions_action_check CHECK ((action = ANY (ARRAY['unpublish'::text, 'uphold'::text, 'republish'::text, 'block'::text, 'unblock'::text, 'remove'::text]))),
    CONSTRAINT moderation_actions_nonce_hash_key UNIQUE (nonce_hash),
    CONSTRAINT moderation_actions_pkey PRIMARY KEY (id)
);

CREATE TABLE petition_changes (
    petition_id uuid NOT NULL,
    seq integer NOT NULL,
    day date NOT NULL,
    kind text NOT NULL,
    content text NOT NULL,
    evidence text NOT NULL,
    CONSTRAINT petition_changes_pkey PRIMARY KEY (petition_id, seq)
);

CREATE TABLE petition_versions (
    petition_id uuid NOT NULL,
    version_hash bytea NOT NULL,
    document text,
    publish_evidence text NOT NULL,
    day date NOT NULL,
    CONSTRAINT petition_versions_pkey PRIMARY KEY (petition_id)
);

CREATE TABLE petitions (
    id uuid NOT NULL,
    slug text NOT NULL,
    state text NOT NULL,
    current_version_hash bytea NOT NULL,
    author_account_id text NOT NULL,
    petition_public_key bytea NOT NULL,
    eligible_group text NOT NULL,
    locale text NOT NULL,
    title text NOT NULL,
    summary text NOT NULL,
    recipient text NOT NULL,
    adhesion_days integer NOT NULL,
    published_on date,
    closes_on date NOT NULL,
    extended boolean DEFAULT false NOT NULL,
    closed_on date,
    delivered_on date,
    admitted_on date,
    adhesion_ends_on date,
    archived_on date,
    purged_on date,
    goals jsonb NOT NULL,
    privkey_wraps jsonb NOT NULL,
    reviewed_count jsonb,
    search tsvector GENERATED ALWAYS AS (to_tsvector('simple'::regconfig, ((((COALESCE(title, ''::text) || ' '::text) || COALESCE(summary, ''::text)) || ' '::text) || COALESCE(recipient, ''::text)))) STORED,
    reopen_allowed boolean DEFAULT false NOT NULL,
    moderation_hidden boolean DEFAULT false NOT NULL,
    signatures_blocked boolean DEFAULT false NOT NULL,
    removed_on date,
    moderation_revision integer DEFAULT 0 NOT NULL,
    guest_signatures boolean DEFAULT false NOT NULL,
    CONSTRAINT petitions_state_check CHECK ((state = ANY (ARRAY['draft'::text, 'open'::text, 'closed'::text, 'adhesion'::text, 'archived'::text, 'purged'::text]))),
    CONSTRAINT petitions_pkey PRIMARY KEY (id),
    CONSTRAINT petitions_slug_key UNIQUE (slug)
);

CREATE TABLE publication_state (
    singleton boolean DEFAULT true NOT NULL,
    cutoff timestamp with time zone NOT NULL,
    slot_minutes integer NOT NULL,
    intake_replay_floor timestamp with time zone,
    -- The anonymity floor the publication ran with, kept with its cutoff: a public read takes both from one
    -- snapshot, so a replica that still serves an earlier cutoff also serves that cutoff's floor. Null until the
    -- first publication records one.
    anonymity_floor integer,
    CONSTRAINT publication_state_pkey PRIMARY KEY (singleton),
    CONSTRAINT publication_state_anonymity_floor_check CHECK ((anonymity_floor >= 2)),
    CONSTRAINT publication_state_replay_floor_check CHECK ((intake_replay_floor <= cutoff)),
    CONSTRAINT publication_state_singleton_check CHECK (singleton),
    CONSTRAINT publication_state_slot_minutes_check CHECK ((slot_minutes > 0))
);

CREATE TABLE published_author_profiles (
    account_id text,
    handle text,
    display_name text,
    bio text,
    website text,
    contact_relay boolean,
    member_since date,
    contact text
);

CREATE TABLE published_explore_snapshot (
    day date,
    petition_id uuid,
    received_3d integer,
    received_prev_3d integer,
    received_total integer,
    score double precision
);

CREATE TABLE published_groups (
    id text,
    family text,
    generation integer,
    opened_at timestamp with time zone,
    overlap_until timestamp with time zone,
    close_at_size integer,
    closed_at timestamp with time zone,
    started_by text,
    evidence text
);

CREATE TABLE published_limit_changes (
    id uuid,
    revision integer,
    credential_id text,
    evidence text,
    day date,
    nonce_hash bytea,
    request_hash bytea,
    limit_values jsonb
);

CREATE TABLE published_petition_changes (
    petition_id uuid,
    seq integer,
    day date,
    kind text,
    content text,
    evidence text
);

CREATE TABLE published_petition_versions (
    petition_id uuid,
    version_hash bytea,
    document text,
    publish_evidence text,
    day date
);

CREATE TABLE published_petitions (
    id uuid,
    slug text,
    state text,
    current_version_hash bytea,
    author_account_id text,
    petition_public_key bytea,
    eligible_group text,
    locale text,
    title text,
    summary text,
    recipient text,
    adhesion_days integer,
    published_on date,
    closes_on date,
    extended boolean,
    closed_on date,
    delivered_on date,
    admitted_on date,
    adhesion_ends_on date,
    archived_on date,
    purged_on date,
    goals jsonb,
    privkey_wraps jsonb,
    reviewed_count jsonb,
    reopen_allowed boolean,
    moderation_hidden boolean,
    signatures_blocked boolean,
    removed_on date,
    moderation_revision integer,
    guest_signatures boolean,
    -- Generated as the live one is, from the copy's own title, summary and recipient, so neither publication nor a
    -- removal has to write it.
    search tsvector GENERATED ALWAYS AS (to_tsvector('simple'::regconfig, ((((COALESCE(title, ''::text) || ' '::text) || COALESCE(summary, ''::text)) || ' '::text) || COALESCE(recipient, ''::text)))) STORED
);

CREATE TABLE published_retrievals (
    petition_id uuid,
    export_no integer,
    kind text,
    submission_count integer,
    notice_count integer,
    author_assertion text,
    resume_token_hash bytea,
    resume_expires timestamp with time zone,
    day date,
    comparison_count integer
);

CREATE TABLE published_ticket_keys (
    epoch_id text,
    issue_from timestamp with time zone,
    issue_until timestamp with time zone,
    redeem_until timestamp with time zone,
    protocol jsonb,
    destroyed boolean
);

CREATE TABLE published_ticket_epoch_keys (
    epoch_id text,
    purpose text,
    public_key_spki bytea,
    private_key_sealed bytea
);

CREATE TABLE removals (
    petition_id uuid NOT NULL,
    removal_id uuid NOT NULL,
    day date NOT NULL,
    CONSTRAINT removals_pkey PRIMARY KEY (petition_id),
    CONSTRAINT removals_removal_id_key UNIQUE (removal_id)
);

CREATE TABLE report_slots (
    day date NOT NULL,
    tag_hash bytea NOT NULL,
    CONSTRAINT report_slots_pkey PRIMARY KEY (day, tag_hash)
);

CREATE TABLE reports (
    id uuid NOT NULL,
    petition_id uuid,
    reason text NOT NULL,
    details text NOT NULL,
    day date NOT NULL,
    status text DEFAULT 'open'::text NOT NULL,
    closed_on date,
    from_author boolean DEFAULT false NOT NULL,
    action_id uuid,
    CONSTRAINT reports_status_check CHECK ((status = ANY (ARRAY['open'::text, 'review'::text, 'closed'::text]))),
    CONSTRAINT reports_pkey PRIMARY KEY (id)
);

CREATE TABLE retrievals (
    petition_id uuid NOT NULL,
    export_no integer NOT NULL,
    kind text NOT NULL,
    submission_count integer NOT NULL,
    notice_count integer NOT NULL,
    author_assertion text NOT NULL,
    resume_token_hash bytea,
    resume_expires timestamp with time zone,
    day date NOT NULL,
    comparison_count integer DEFAULT 0 NOT NULL,
    CONSTRAINT retrievals_kind_check CHECK ((kind = ANY (ARRAY['full'::text, 'supplementary'::text]))),
    CONSTRAINT retrievals_pkey PRIMARY KEY (petition_id, export_no)
);

CREATE TABLE scratch_migration_places (
    operation_key bytea NOT NULL,
    day date NOT NULL,
    CONSTRAINT scratch_migration_places_pkey PRIMARY KEY (operation_key)
);

CREATE TABLE scratch_nodes (
    id text NOT NULL,
    host text NOT NULL,
    copies integer NOT NULL,
    draining boolean DEFAULT false NOT NULL,
    instance text,
    seen timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT scratch_nodes_pkey PRIMARY KEY (id),
    CONSTRAINT scratch_nodes_copies_check CHECK ((copies >= 1))
);

CREATE TABLE scratch_shards (
    shard integer NOT NULL,
    owner text NOT NULL,
    epoch bigint NOT NULL,
    holders text[] DEFAULT '{}'::text[] NOT NULL,
    CONSTRAINT scratch_shards_pkey PRIMARY KEY (shard),
    CONSTRAINT scratch_shards_epoch_check CHECK ((epoch >= 0)),
    CONSTRAINT scratch_shards_shard_check CHECK (((shard >= 0) AND (shard <= 17))),
    CONSTRAINT scratch_shards_holders_check CHECK ((NOT (owner = ANY (holders))))
);

CREATE TABLE site_limits (
    id smallint DEFAULT 1 NOT NULL,
    revision integer DEFAULT 0 NOT NULL,
    limit_values jsonb DEFAULT '{}'::jsonb NOT NULL,
    CONSTRAINT site_limits_id_check CHECK ((id = 1)),
    CONSTRAINT site_limits_pkey PRIMARY KEY (id)
);

CREATE TABLE spent_admissions (
    token_hash bytea NOT NULL,
    epoch_id text NOT NULL,
    CONSTRAINT spent_admissions_pkey PRIMARY KEY (token_hash)
);

CREATE TABLE spent_tickets (
    ticket_hash bytea NOT NULL,
    epoch_id text NOT NULL,
    CONSTRAINT spent_tickets_pkey PRIMARY KEY (ticket_hash)
);

CREATE TABLE submissions (
    id uuid NOT NULL,
    petition_id uuid NOT NULL,
    version_hash bytea NOT NULL,
    ciphertext bytea,
    sealed_statement bytea,
    submission_hash bytea NOT NULL,
    export_no integer,
    received_day date NOT NULL,
    CONSTRAINT submissions_pkey PRIMARY KEY (id)
);

CREATE TABLE submissions_log (
    petition_id uuid NOT NULL,
    seq integer NOT NULL,
    ciphertext_hash bytea NOT NULL,
    entry_hash bytea NOT NULL,
    day date NOT NULL,
    CONSTRAINT submissions_log_pkey PRIMARY KEY (petition_id, seq)
);

CREATE TABLE submissions_log_queue (
    petition_id uuid NOT NULL,
    ciphertext_hash bytea NOT NULL,
    slot_no integer NOT NULL,
    slot_minutes integer NOT NULL,
    day date NOT NULL,
    CONSTRAINT submissions_log_queue_pkey PRIMARY KEY (petition_id, ciphertext_hash)
);

-- The issuance retry cache, keyed by a keyed fingerprint of the whole email request.
CREATE TABLE ticket_issuance_cache (
    request_fingerprint bytea NOT NULL,
    route text NOT NULL,
    account_id text,
    epoch_id text NOT NULL,
    blind_signature bytea,
    expires_at timestamp with time zone NOT NULL,
    CONSTRAINT ticket_issuance_cache_check CHECK (((route = 'code'::text) = ((account_id IS NOT NULL) AND (blind_signature IS NOT NULL)))),
    CONSTRAINT ticket_issuance_cache_route_check CHECK ((route = ANY (ARRAY['code'::text, 'email'::text]))),
    CONSTRAINT ticket_issuance_cache_pkey PRIMARY KEY (request_fingerprint, route)
);

CREATE TABLE ticket_keys (
    epoch_id text NOT NULL,
    issue_from timestamp with time zone NOT NULL,
    issue_until timestamp with time zone NOT NULL,
    redeem_until timestamp with time zone NOT NULL,
    protocol jsonb NOT NULL,
    destroyed boolean DEFAULT false NOT NULL,
    CONSTRAINT ticket_keys_pkey PRIMARY KEY (epoch_id)
);

-- One key per epoch and purpose; a destroyed epoch keeps only the public halves.
CREATE TABLE ticket_epoch_keys (
    epoch_id text NOT NULL,
    purpose text NOT NULL,
    public_key_spki bytea NOT NULL,
    private_key_sealed bytea,
    CONSTRAINT ticket_epoch_keys_purpose_check CHECK ((purpose = ANY (ARRAY['ticket'::text, 'admission'::text, 'guest'::text, 'guest-withdrawal'::text]))),
    CONSTRAINT ticket_epoch_keys_pkey PRIMARY KEY (epoch_id, purpose)
);

CREATE TABLE transparency_log (
    seq bigint NOT NULL,
    day date NOT NULL,
    kind text NOT NULL,
    petition_id uuid,
    payload text NOT NULL,
    entry_hash bytea NOT NULL,
    CONSTRAINT transparency_log_pkey PRIMARY KEY (seq)
);

-- A log the instance stopped extending (`instance:import --recover --rescue restart`),
-- kept as it was: each generation a chain of its own from the genesis hash, served read-only and never written
-- but by an import.
CREATE TABLE transparency_log_retired (
    generation integer NOT NULL,
    seq bigint NOT NULL,
    day date NOT NULL,
    kind text NOT NULL,
    petition_id uuid,
    payload text NOT NULL,
    entry_hash bytea NOT NULL,
    CONSTRAINT transparency_log_retired_pkey PRIMARY KEY (generation, seq)
);

CREATE TABLE transparency_queue (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    slot_no integer NOT NULL,
    slot_minutes integer NOT NULL,
    day date NOT NULL,
    kind text NOT NULL,
    petition_id uuid,
    payload text NOT NULL,
    CONSTRAINT transparency_queue_pkey PRIMARY KEY (id)
);

CREATE TABLE vaults (
    account_id text NOT NULL,
    blob_id text NOT NULL,
    data bytea NOT NULL,
    updated_day date NOT NULL,
    revision bigint DEFAULT 1 NOT NULL,
    CONSTRAINT vaults_pkey PRIMARY KEY (account_id, blob_id)
);

CREATE TABLE withdrawal_notices (
    id uuid NOT NULL,
    petition_id uuid NOT NULL,
    sealed_statement bytea,
    export_no integer,
    received_day date NOT NULL,
    slot_no integer NOT NULL,
    slot_minutes integer NOT NULL,
    CONSTRAINT withdrawal_notices_pkey PRIMARY KEY (id)
);

CREATE TABLE withdrawal_places (
    day date NOT NULL,
    tag_hash bytea NOT NULL,
    CONSTRAINT withdrawal_places_pkey PRIMARY KEY (day, tag_hash)
);

CREATE INDEX accounts_created_day ON accounts USING btree (created_day);

CREATE INDEX challenges_purpose ON challenges USING btree (purpose text_pattern_ops, expires_at);

CREATE INDEX credentials_account ON credentials USING btree (account_id);

CREATE INDEX email_queue_due ON email_queue USING btree (send_after);

CREATE INDEX email_queue_expiry ON email_queue USING btree (expires_at);

CREATE INDEX email_rate_key ON email_rate USING btree (key_hash, day);

CREATE INDEX group_roots_root ON group_roots USING btree (group_id, root);

CREATE INDEX group_roots_unlogged ON group_roots USING btree (group_id, batch_no) WHERE (NOT logged);

CREATE INDEX identity_commitments_pending ON identity_commitments USING btree (group_id) WHERE (batch_no IS NULL);

CREATE INDEX intake_batches_compaction_idx ON intake_batches USING btree (cutoff, id);

-- A blob's revision comes from one sequence, on every write: a blob deleted and made again never repeats a
-- revision it had before, so a writer that read the earlier one gets a conflict instead of overwriting it.
CREATE SEQUENCE blob_revisions;

CREATE INDEX intake_operations_batch_id_idx ON intake_operations USING btree (batch_id);

CREATE INDEX intake_operations_day_idx ON intake_operations USING btree (day) WHERE (day IS NOT NULL);

CREATE INDEX moderation_actions_petition ON moderation_actions USING btree (petition_id);

CREATE INDEX petitions_author ON petitions USING btree (author_account_id);

CREATE INDEX petitions_search ON petitions USING gin (search);

-- Public searches read the published copy.
CREATE INDEX published_petitions_search ON published_petitions USING gin (search);

-- Each published copy is keyed like the table it copies, so publication can never write a row twice and no
-- replica has to make these when it starts.
CREATE UNIQUE INDEX published_petitions_pk ON published_petitions USING btree (id);
CREATE UNIQUE INDEX published_petition_versions_pk ON published_petition_versions USING btree (petition_id);
CREATE UNIQUE INDEX published_petition_changes_pk ON published_petition_changes USING btree (petition_id, seq);
CREATE UNIQUE INDEX published_author_profiles_pk ON published_author_profiles USING btree (account_id);
CREATE UNIQUE INDEX published_groups_pk ON published_groups USING btree (id);
CREATE UNIQUE INDEX published_ticket_keys_pk ON published_ticket_keys USING btree (epoch_id);
CREATE UNIQUE INDEX published_ticket_epoch_keys_pk ON published_ticket_epoch_keys USING btree (epoch_id, purpose);
CREATE UNIQUE INDEX published_limit_changes_pk ON published_limit_changes USING btree (id);
CREATE UNIQUE INDEX published_retrievals_pk ON published_retrievals USING btree (petition_id, export_no);
CREATE UNIQUE INDEX published_explore_snapshot_pk ON published_explore_snapshot USING btree (day, petition_id);

CREATE UNIQUE INDEX published_petitions_slug ON published_petitions USING btree (slug);

CREATE INDEX reports_petition ON reports USING btree (petition_id);

CREATE INDEX reports_status ON reports USING btree (status, day);

CREATE INDEX submissions_hash ON submissions USING btree (petition_id, submission_hash);

CREATE INDEX submissions_log_ciphertext_order ON submissions_log USING btree (petition_id, ciphertext_hash, seq);

CREATE INDEX submissions_log_day ON submissions_log USING btree (day, petition_id);

CREATE INDEX submissions_operation_id_idx ON submissions USING btree (encode(submission_hash, 'hex'::text));

CREATE INDEX submissions_petition ON submissions USING btree (petition_id, export_no);

CREATE INDEX ticket_issuance_cache_expiry ON ticket_issuance_cache USING btree (expires_at);

CREATE INDEX withdrawal_notices_petition ON withdrawal_notices USING btree (petition_id, export_no);

CREATE TRIGGER petition_versions_immutable BEFORE DELETE OR UPDATE ON petition_versions FOR EACH ROW EXECUTE FUNCTION reject_version_change();

CREATE TRIGGER petitions_text_guard BEFORE UPDATE ON petitions FOR EACH ROW EXECUTE FUNCTION guard_petition_text();

CREATE TRIGGER removals_one_way BEFORE DELETE OR UPDATE ON removals FOR EACH ROW EXECUTE FUNCTION reject_removal_change();

ALTER TABLE administrator ADD CONSTRAINT administrator_account_id_fkey FOREIGN KEY (account_id) REFERENCES accounts(id) ON DELETE CASCADE;
ALTER TABLE allowance_spent ADD CONSTRAINT allowance_spent_epoch_id_fkey FOREIGN KEY (epoch_id) REFERENCES ticket_keys(epoch_id);
ALTER TABLE author_profiles ADD CONSTRAINT author_profiles_account_id_fkey FOREIGN KEY (account_id) REFERENCES accounts(id) ON DELETE CASCADE;
ALTER TABLE credentials ADD CONSTRAINT credentials_account_id_fkey FOREIGN KEY (account_id) REFERENCES accounts(id) ON DELETE CASCADE;
ALTER TABLE drafts ADD CONSTRAINT drafts_account_id_fkey FOREIGN KEY (account_id) REFERENCES accounts(id) ON DELETE CASCADE;
ALTER TABLE explore_snapshot ADD CONSTRAINT explore_snapshot_petition_id_fkey FOREIGN KEY (petition_id) REFERENCES petitions(id) ON DELETE CASCADE;
ALTER TABLE group_roots ADD CONSTRAINT group_roots_group_id_fkey FOREIGN KEY (group_id) REFERENCES groups(id);
ALTER TABLE identity_commitments ADD CONSTRAINT identity_commitments_group_id_fkey FOREIGN KEY (group_id) REFERENCES groups(id);
ALTER TABLE intake_operations ADD CONSTRAINT intake_operations_batch_id_fkey FOREIGN KEY (batch_id) REFERENCES intake_batches(id) ON DELETE SET NULL;
ALTER TABLE keyrings ADD CONSTRAINT keyrings_account_id_fkey FOREIGN KEY (account_id) REFERENCES accounts(id) ON DELETE CASCADE;
ALTER TABLE moderation_actions ADD CONSTRAINT moderation_actions_petition_id_fkey FOREIGN KEY (petition_id) REFERENCES petitions(id);
ALTER TABLE petition_changes ADD CONSTRAINT petition_changes_petition_id_fkey FOREIGN KEY (petition_id) REFERENCES petitions(id);
ALTER TABLE petition_versions ADD CONSTRAINT petition_versions_petition_id_fkey FOREIGN KEY (petition_id) REFERENCES petitions(id);
ALTER TABLE removals ADD CONSTRAINT removals_petition_id_fkey FOREIGN KEY (petition_id) REFERENCES petitions(id);
ALTER TABLE reports ADD CONSTRAINT reports_action_id_fkey FOREIGN KEY (action_id) REFERENCES moderation_actions(id);
ALTER TABLE retrievals ADD CONSTRAINT retrievals_petition_id_fkey FOREIGN KEY (petition_id) REFERENCES petitions(id);
ALTER TABLE spent_admissions ADD CONSTRAINT spent_admissions_epoch_id_fkey FOREIGN KEY (epoch_id) REFERENCES ticket_keys(epoch_id);
ALTER TABLE spent_tickets ADD CONSTRAINT spent_tickets_epoch_id_fkey FOREIGN KEY (epoch_id) REFERENCES ticket_keys(epoch_id);
ALTER TABLE ticket_epoch_keys ADD CONSTRAINT ticket_epoch_keys_epoch_id_fkey FOREIGN KEY (epoch_id) REFERENCES ticket_keys(epoch_id);
ALTER TABLE submissions ADD CONSTRAINT submissions_petition_id_fkey FOREIGN KEY (petition_id) REFERENCES petitions(id);
ALTER TABLE submissions_log ADD CONSTRAINT submissions_log_petition_id_fkey FOREIGN KEY (petition_id) REFERENCES petitions(id);
ALTER TABLE submissions_log_queue ADD CONSTRAINT submissions_log_queue_petition_id_fkey FOREIGN KEY (petition_id) REFERENCES petitions(id);
ALTER TABLE ticket_issuance_cache ADD CONSTRAINT ticket_issuance_cache_account_id_fkey FOREIGN KEY (account_id) REFERENCES accounts(id) ON DELETE CASCADE;
ALTER TABLE vaults ADD CONSTRAINT vaults_account_id_fkey FOREIGN KEY (account_id) REFERENCES accounts(id) ON DELETE CASCADE;
ALTER TABLE withdrawal_notices ADD CONSTRAINT withdrawal_notices_petition_id_fkey FOREIGN KEY (petition_id) REFERENCES petitions(id);

-- Required singleton state.
INSERT INTO groups (id, family, generation, opened_at)
VALUES ('members', 'members', 1, date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC');
INSERT INTO site_limits (id) VALUES (1);
INSERT INTO publication_state (singleton, cutoff, slot_minutes) VALUES (true, 'epoch', 15);

-- The published copies move to the public read schema (`petitions.public_schema`, set by migrate.ts), each under its
-- live table's name, so public reads find them through the search path. The petitions and author_profiles copies keep
-- their published_ names: the public projection gives the live names to the views that overlay safety restrictions.
DO $$
DECLARE
  target text := current_setting('petitions.public_schema');
  copied text;
BEGIN
  EXECUTE format('CREATE SCHEMA IF NOT EXISTS %I', target);
  FOREACH copied IN ARRAY ARRAY['petition_versions', 'petition_changes', 'groups', 'ticket_keys', 'ticket_epoch_keys',
    'limit_changes', 'retrievals', 'explore_snapshot']
  LOOP
    EXECUTE format('ALTER TABLE %I SET SCHEMA %I', 'published_' || copied, target);
    EXECUTE format('ALTER TABLE %I.%I RENAME TO %I', target, 'published_' || copied, copied);
  END LOOP;
  EXECUTE format('ALTER TABLE published_petitions SET SCHEMA %I', target);
  EXECUTE format('ALTER TABLE published_author_profiles SET SCHEMA %I', target);
END $$;
