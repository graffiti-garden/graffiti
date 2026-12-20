/**
 * Run each send on the first attempt and only repeat the failed ones.
 * The outbox saves destination IDs, so a retry can use the current login.
 */
export class DeliveryProgress<T> {
  readonly failed: Set<string>;
  readonly retryingSends: boolean;
  firstError?: unknown;

  constructor(
    remainingDestinations?: string[],
    readonly save: (data: T) => Promise<void> = async () => {},
  ) {
    this.retryingSends = remainingDestinations !== undefined;
    // Only an acknowledgement removes a destination. It might no longer
    // be listed in the session when the outbox resumes.
    this.failed = new Set(remainingDestinations);
  }

  /** Return true if this or an earlier attempt succeeded. */
  async send(id: string, work: () => Promise<void>) {
    if (this.retryingSends && !this.failed.has(id)) return true;
    try {
      await work();
      this.failed.delete(id);
      return true;
    } catch (cause) {
      this.failed.add(id);
      this.firstError ??= cause;
      return false;
    }
  }
}
