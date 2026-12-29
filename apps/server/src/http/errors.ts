export class AppHttpError extends Error {
  readonly statusCode: number;
  readonly code: string;
  readonly details?: Record<string, unknown>;

  constructor(
    statusCode: number,
    code: string,
    message: string,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'AppHttpError';
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }
}

export function notFoundError(message = '资源不存在或无权访问'): AppHttpError {
  // Per docs/security.md: unauthorized object queries and non-existent objects return identical external response
  return new AppHttpError(404, 'NOT_FOUND', message);
}

export function forbiddenError(message = '无权执行此操作', code = 'FORBIDDEN'): AppHttpError {
  return new AppHttpError(403, code, message);
}

export function unauthorizedError(message = '请先登录', code = 'UNAUTHORIZED'): AppHttpError {
  return new AppHttpError(401, code, message);
}

export function stepUpRequiredError(): AppHttpError {
  return new AppHttpError(428, 'STEP_UP_REQUIRED', '此操作要求最近 5 分钟内完成强身份验证');
}

export function badRequestError(message: string, code = 'BAD_REQUEST'): AppHttpError {
  return new AppHttpError(400, code, message);
}

export function conflictError(message: string, code = 'CONFLICT'): AppHttpError {
  return new AppHttpError(409, code, message);
}
