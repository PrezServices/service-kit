/** The `source` every event of a test outbox carries, the Worker name the template ships with. */
export const testSource = "example-service";

/** An outbox with nobody to deliver to, for a test that is about events and not about deliveries. */
export const unsubscribed = { source: testSource, subscriptions: [] } as const;
