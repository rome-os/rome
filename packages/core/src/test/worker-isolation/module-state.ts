import { expect } from "@rstest/core";

const environmentMarker = "ROME_UNIT_WORKER_ISOLATION_PROBE";
let filesUsingThisModule = 0;

export function expectFreshWorkerState(): void {
  expect(filesUsingThisModule).toBe(0);
  expect(process.env[environmentMarker]).toBeUndefined();

  // Leave both markers for the next file that runs in this worker.
  filesUsingThisModule += 1;
  process.env[environmentMarker] = "set";
}
