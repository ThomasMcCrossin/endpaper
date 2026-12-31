/** An error whose message is safe and useful to show the person who made the request. */
export class AppError extends Error {
  constructor(
    readonly status: 400 | 401 | 403 | 404 | 409 | 413 | 422 | 405 | 429 | 500 | 503,
    readonly code: string,
    message: string,
    /** Messages by input field, for forms. */
    readonly fields: Record<string, string> = {},
  ) {
    super(message);
    this.name = "AppError";
  }
}

/** A known address asked for in a way it does not answer. */
export class MethodError extends AppError {
  readonly allow: string;
  constructor(methods: readonly string[]) {
    super(405, "method_not_allowed", `That address does not take this kind of request. Use ${methods.join(" or ")}.`);
    this.allow = methods.join(", ");
  }
}

/** Too many failed attempts; carries how many seconds to wait before trying again. */
export class RateLimitError extends AppError {
  readonly retryAfterSeconds: number;
  constructor(code: string, message: string, retryAfterSeconds: number) {
    super(429, code, message);
    this.retryAfterSeconds = Math.max(1, Math.ceil(retryAfterSeconds));
  }
}

export const notFound = (what: string): AppError => new AppError(404, "not_found", `${what} was not found.`);
export const conflict = (code: string, message: string): AppError => new AppError(409, code, message);
