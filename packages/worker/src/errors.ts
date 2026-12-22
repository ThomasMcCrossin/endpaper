/** An error whose message is safe and useful to show the person who made the request. */
export class AppError extends Error {
  constructor(
    readonly status: 400 | 401 | 403 | 404 | 409 | 413 | 422 | 429 | 503,
    readonly code: string,
    message: string,
    /** Messages by input field, for forms. */
    readonly fields: Record<string, string> = {},
  ) {
    super(message);
    this.name = "AppError";
  }
}

export const notFound = (what: string): AppError => new AppError(404, "not_found", `${what} was not found.`);
export const conflict = (code: string, message: string): AppError => new AppError(409, code, message);
