-- SPDX-License-Identifier: EUPL-1.2
-- SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

-- A resumed export can seek straight to its next sealed notice in delivery order.
CREATE INDEX withdrawal_notices_export_order ON withdrawal_notices (petition_id, received_day, id)
    WHERE export_no IS NOT NULL AND sealed_statement IS NOT NULL;
