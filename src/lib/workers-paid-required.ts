/**
 * The account's plan cannot keep a message in a queue for the retention that was asked: the Workers
 * Free plan keeps one for 24 hours at most, and Workers Paid for up to 14 days.
 */
export class WorkersPaidRequired extends Error {
  public constructor(retentionSeconds: number) {
    super(`a retention of ${String(retentionSeconds)} seconds needs Workers Paid.`);
    this.name = "WorkersPaidRequired";
  }
}
