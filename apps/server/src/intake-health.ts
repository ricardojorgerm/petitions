// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** The same local probe for Docker's health status and the Compose app's restart decision. */
export async function intakeHealthy(port: number): Promise<boolean> {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/readyz/intake`, {
      signal: AbortSignal.timeout(5_000),
      redirect: "error",
    });
    await response.body?.cancel();
    return response.ok;
  } catch {
    return false;
  }
}

/** Only start counting once the server has booted. A successful check clears a transient failure. */
export function watchIntake(port: number, restart: () => void): () => void {
  let failures = 0;
  let stopped = false;
  const stop = () => {
    stopped = true;
    clearInterval(timer);
  };
  const timer = setInterval(async () => {
    const ready = await intakeHealthy(port);
    if (stopped) return;
    failures = ready ? 0 : failures + 1;
    if (failures === 3) {
      stop();
      restart();
    }
  }, 15_000).unref();
  return stop;
}

if (import.meta.main) process.exit((await intakeHealthy(Number(process.env["PORT"]))) ? 0 : 1);
