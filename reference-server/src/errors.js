/** An error that maps to the spec's error envelope (Section 7.4). */
export class OmpError extends Error {
  constructor(status, code, message, details = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export const invalid = (message, details) => new OmpError(400, 'invalid_request', message, details);
export const notFound = (what) => new OmpError(404, 'not_found', `${what} does not exist`);
export const conflict = (message, details) => new OmpError(409, 'conflict', message, details);
