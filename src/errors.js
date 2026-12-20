export class AppError extends Error {
  constructor(status, message, { type = 'invalid_request_error', code = null, param = null, retryAfter = null } = {}) {
    super(message);
    this.name = 'AppError';
    this.status = status;
    this.type = type;
    this.code = code;
    this.param = param;
    this.retryAfter = retryAfter;
  }
}

export class InvalidRequestError extends AppError {
  constructor(message, param = null, code = null) {
    super(400, message, { type: 'invalid_request_error', code, param });
    this.name = 'InvalidRequestError';
  }
}

export class UpstreamError extends Error {
  constructor(status, message, { body = null, retryAfter = null, network = false, timeout = false, code = null } = {}) {
    super(message);
    this.name = 'UpstreamError';
    this.upstreamStatus = status;
    this.body = body;
    this.retryAfter = retryAfter;
    this.network = network;
    this.timeout = timeout;
    this.upstreamCode = code;
  }
}

function parseRetryAfter(value) {
  if (!value) return null;
  const n = Number(value);
  if (Number.isFinite(n) && n >= 0) return Math.ceil(n);
  const t = Date.parse(value);
  if (Number.isFinite(t)) return Math.max(1, Math.ceil((t - Date.now()) / 1000));
  return null;
}

export function mapUpstreamError(err) {
  if (err instanceof AppError) return err;
  if (!(err instanceof UpstreamError)) {
    return new AppError(500, err?.message || 'Internal server error', { type: 'api_error', code: 'internal_error' });
  }

  const status = err.upstreamStatus;
  const detail = String(err.body || err.message || '').replace(/\s+/g, ' ').trim().slice(0, 240);

  if (status === 429) {
    const retryAfter = err.retryAfter || parseRetryAfter(err.body) || 60;
    return new AppError(429, detail || 'Tusk is rate limiting requests. Please wait a minute and try again.', {
      type: 'rate_limit_error',
      code: 'rate_limit_exceeded',
      retryAfter,
    });
  }
  if (status === 403 || status === 401) {
    return new AppError(403, detail || 'Tusk rejected this guest request. A free account may be required for this model.', {
      type: 'permission_error',
      code: 'upstream_forbidden',
    });
  }
  if (status === 417 || status === 418) {
    return new AppError(502, 'Tusk rejected the guest session. Fetch a fresh session and try again.', {
      type: 'upstream_error',
      code: 'session_failed',
    });
  }
  if (status === 400) {
    return new AppError(400, `Tusk rejected the request${detail ? `: ${detail}` : ''}`, {
      type: 'invalid_request_error',
      code: 'upstream_bad_request',
    });
  }
  if (err.timeout) {
    return new AppError(504, 'Tusk did not respond in time. Try again or increase TUSKLOCAL_TIMEOUT_MS.', {
      type: 'api_error',
      code: 'upstream_timeout',
    });
  }
  if (err.network || !status) {
    return new AppError(502, `Could not reach Tusk: ${err.message}`, {
      type: 'api_error',
      code: 'upstream_unreachable',
    });
  }
  return new AppError(502, `Tusk returned HTTP ${status}${detail ? `: ${detail}` : ''}`, {
    type: 'upstream_error',
    code: 'upstream_error',
  });
}

export function openaiErrorBody(err) {
  const mapped = mapUpstreamError(err);
  return {
    error: {
      message: mapped.message,
      type: mapped.type,
      param: mapped.param ?? null,
      code: mapped.code ?? null,
    },
  };
}

export function anthropicErrorBody(err) {
  const mapped = mapUpstreamError(err);
  let type = mapped.type;
  if (type === 'permission_error' || type === 'upstream_error') type = 'api_error';
  return {
    type: 'error',
    error: { type, message: mapped.message },
  };
}

export function parseRetryAfterHeader(value) {
  return parseRetryAfter(value);
}
