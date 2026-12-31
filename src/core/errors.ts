// WeildBuild server, typed application errors.
// Every failure a route can produce is an AppError with a stable `code`; the HTTP layer maps
// the class to a status. Unknown errors become 500 "internal" and are logged with their stack.

export class AppError extends Error {
  readonly status: number;
  readonly code: string;
  /** Extra fields merged into the JSON error body (e.g. { banned: true, reason }). */
  readonly extra: Record<string, unknown>;

  constructor(status: number, code: string, message: string, extra?: Record<string, unknown>) {
    super(message);
    this.name = "AppError";
    this.status = status;
    this.code = code;
    this.extra = extra || {};
  }

  toJSON(): Record<string, unknown> {
    return { error: this.message, code: this.code, ...this.extra };
  }
}

export const errors = {
  badRequest: (message: string, code = "bad_request") => new AppError(400, code, message),
  unauthorized: (message = "Authentication required. Please log in.") => new AppError(401, "unauthorized", message),
  paymentRequired: (message: string) => new AppError(402, "payment_required", message),
  forbidden: (message: string, code = "forbidden", extra?: Record<string, unknown>) => new AppError(403, code, message, extra),
  notFound: (message = "Not found") => new AppError(404, "not_found", message),
  conflict: (message: string, code = "conflict") => new AppError(409, code, message),
  tooLarge: (message: string) => new AppError(413, "too_large", message),
  rateLimited: (message: string, retryAfterSeconds: number) =>
    new AppError(429, "rate_limited", message, { retryAfter: retryAfterSeconds }),
  unavailable: (message: string, code = "unavailable") => new AppError(503, code, message),
  /** The laptop (database) is not connected. The client shows "the computer running the database is offline". */
  bridgeOffline: () =>
    new AppError(503, "bridge_offline", "The computer that stores WeildBuild's data is offline right now. Please try again in a moment."),
  internal: (message = "An internal error occurred. Please try again later.") => new AppError(500, "internal", message),
};

/** True when `e` is one of ours. */
export function isAppError(e: unknown): e is AppError {
  return e instanceof AppError;
}
