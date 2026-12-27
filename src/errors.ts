/**
 * A request the proxy will not carry out. `message` goes to the agent;
 * `reason` goes to your console, and may say more than the agent should know.
 */
export class Refusal extends Error {
  readonly reason: string;
  constructor(message: string, reason: string = message) {
    super(message);
    this.name = "Refusal";
    this.reason = reason;
  }
}

/** Jira could not be reached, or answered with an error. */
export class JiraError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = "JiraError";
    this.status = status;
  }
}

/** Jira returned something that breaks the Space boundary. Always logged as an error. */
export class BoundaryError extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = "BoundaryError";
  }
}
