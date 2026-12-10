// How long starts and ends take, in words. With the in-process scheduler a sale runs at once;
// with the external tick (Cloud Scheduler) a worker picks it up on a later run, which took
// several minutes live, so the copy promises "a few minutes", not one.

export function startDelayNote(schedulerEnabled: boolean): string | null {
  return schedulerEnabled ? null : "A sale starts within a few minutes of its start time.";
}

export function endMessage(schedulerEnabled: boolean): string {
  return schedulerEnabled ? "Ending sale and restoring prices" : "Ending sale. Prices are restored within a few minutes.";
}

export function restoreMessage(schedulerEnabled: boolean): string {
  return schedulerEnabled ? "Restoring original prices" : "Restoring original prices. This happens within a few minutes.";
}
