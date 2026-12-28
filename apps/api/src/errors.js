export class ResumeError extends Error {
  constructor(status, message, { retryable = false, retryAfterSeconds = 0 } = {}) {
    super(message);
    this.status = status;
    this.retryable = retryable;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}
