export class SubscriptionConflictError extends Error {
  constructor() {
    super("Subscription changed. Read the latest configuration before saving again.");
    this.name = "SubscriptionConflictError";
  }
}
