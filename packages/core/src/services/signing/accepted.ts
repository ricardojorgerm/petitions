// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * Whether an operation (a signature, a withdrawal) was accepted before. Checked first, so an accepted retry never
 * becomes a failure because its petition closed or its root aged while publication was delayed. The intake is read
 * before main: publication commits to main before clearing the intake, so in this order no move between the two can
 * hide the operation. If the intake cannot be read, main answers when it holds the operation; otherwise the failure
 * stands, since nothing shows the operation was refused.
 */
export async function acceptedBefore(
  inIntake: () => Promise<unknown>,
  inMain: () => Promise<boolean>,
): Promise<boolean> {
  const found = await inIntake().catch(async (error: unknown) => {
    if (await inMain()) return true;
    throw error;
  });
  return Boolean(found) || inMain();
}
