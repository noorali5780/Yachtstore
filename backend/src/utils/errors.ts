export class AppError extends Error {
  public readonly statusCode: number;
  public readonly code: string;
  public readonly details?: unknown;

  constructor(statusCode: number, code: string, message: string, details?: unknown) {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
    this.name = this.constructor.name;
  }
}

export class BadRequestError extends AppError {
  constructor(message: string, details?: unknown) {
    super(400, 'BAD_REQUEST', message, details);
  }
}

export class UnauthorizedError extends AppError {
  constructor(message = 'Authentication required') {
    super(401, 'UNAUTHORIZED', message);
  }
}

export class ForbiddenError extends AppError {
  constructor(message = 'Insufficient permissions') {
    super(403, 'FORBIDDEN', message);
  }
}

export class NotFoundError extends AppError {
  constructor(message = 'Resource not found') {
    super(404, 'NOT_FOUND', message);
  }
}

export class ConflictError extends AppError {
  constructor(message: string, details?: unknown) {
    super(409, 'CONFLICT', message, details);
  }
}

export class TooManyRequestsError extends AppError {
  constructor(message = 'Too many requests. Please wait before trying again.') {
    super(429, 'RATE_LIMITED', message);
  }
}

export class BadGatewayError extends AppError {
  constructor(message = 'Upstream service temporarily unavailable.') {
    super(502, 'EMAIL_DELIVERY_FAILED', message);
  }
}

export class ServiceUnavailableError extends AppError {
  constructor(
    message = 'Payment service is temporarily unavailable. Please try again shortly.',
    code = 'SERVICE_UNAVAILABLE',
    details?: unknown
  ) {
    super(503, code, message, details);
  }
}
