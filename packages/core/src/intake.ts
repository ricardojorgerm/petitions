// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * The anonymous intake port: where accepted anonymous operations go before main shows them. Payloads are already
 * validated and hold no clear proof or nullifier. Main answers for an operation once it holds it
 * (`intakeOperationExists`, `hasCommitment`), so the services ask the intake only about what it still holds outside
 * main.
 */
import type { StorageOperations } from "./ports.ts";
import type { GroupIntakeOperation, IntakeOperation } from "./rows.ts";

/**
 * Every call is given the storage its caller reads main through: its transaction, when it holds one. An intake
 * outside main reads there where the operation is kept, so it needs no second connection while its caller holds one.
 * It answers inside that transaction at once and waits until what it answered is durable only after the transaction
 * has ended: the transaction's caller is answered after that wait, and main's commit never waits for the intake.
 */
export interface AnonymousIntake {
  /** Private only: group reservations not yet in main, never returned by public GET routes. */
  pendingGroup(groupId: string, storage: StorageOperations): Promise<GroupIntakeOperation[]>;
  /** Whether the intake holds this accepted operation outside main. */
  find(id: string, storage: StorageOperations, ticketHash?: Uint8Array): Promise<boolean>;
  /**
   * Accepts one operation, inside the caller's transaction on main: an intake that writes to main writes there,
   * so the operation commits or rolls back with the caller's other writes.
   */
  accept(operation: IntakeOperation, storage: StorageOperations): Promise<"accepted" | "duplicate" | "spent">;
}
