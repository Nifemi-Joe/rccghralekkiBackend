import rateLimit from 'express-rate-limit';

export const rateLimiter = rateLimit({
  windowMs: parseInt(process.env.RATE_LIMIT_WINDOW_MS || '900000'), // 15 minutes
  max: parseInt(process.env.RATE_LIMIT_MAX_REQUESTS || '1500'),
  message: {
    status: 'error',
    message: 'Too many requests from this IP, please try again later.'
  },
  standardHeaders: true,
  legacyHeaders: false,
    validate: { xForwardedForHeader: false },
  skip: (req) => {
    // Skip rate limiting for health check
    return req.path === '/health';
  }
});

// Brute-force protection for authentication endpoints (ISO 27001 A.8.5)
export const strictRateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: parseInt(process.env.AUTH_RATE_LIMIT_MAX || '30'),
  message: {
    status: 'error',
    message: 'Too many attempts, please try again later.'
  },
  standardHeaders: true,
  legacyHeaders: false,
    validate: { xForwardedForHeader: false },
});

// Public, unauthenticated write endpoints (absence notices, registrations)
export const publicWriteLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  max: parseInt(process.env.PUBLIC_WRITE_RATE_LIMIT_MAX || '40'),
  message: { status: 'error', message: 'Too many submissions, please try again later.' },
  standardHeaders: true,
  legacyHeaders: false,
  validate: { xForwardedForHeader: false },
});

// Public check-in: a whole congregation can share one church Wi-Fi IP on a
// Sunday, so the limit is high — it stops scripted floods, not real people.
export const publicCheckinLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  max: parseInt(process.env.PUBLIC_CHECKIN_RATE_LIMIT_MAX || '600'),
  message: { status: 'error', message: 'Too many check-ins from this network, please wait a moment.' },
  standardHeaders: true,
  legacyHeaders: false,
  validate: { xForwardedForHeader: false },
});
