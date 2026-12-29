import winston from 'winston';
import path from 'path';

const logLevel = process.env.LOG_LEVEL || 'info';
const logFile = process.env.LOG_FILE || 'logs/app.log';

// HTTP client errors (axios) carry the request config, including
// Authorization headers with API secrets, plus circular socket objects.
// Reduce them to what is useful and never write secrets to logs
// (ISO 27001 A.8.15 / A.8.12).
const SECRET_KEY = /(authorization|api[-_]?key|secret|token|password|cookie)/i;
// No full personal identifiers in logs (Secure Development Guide: logging).
// Emails keep their first letter and domain; phone and account-like numbers
// keep their last 3 digits. Enough to trace an issue, not to identify someone.
const EMAIL_RE = /([A-Za-z0-9._%+-])[A-Za-z0-9._%+-]*@([A-Za-z0-9.-]+\.[A-Za-z]{2,})/g;
const PHONE_RE = /(?<![\w.:/-])(?:\+\d{1,3}[\s-]?|0)\d{2,3}[\s-]?\d{3}[\s-]?\d{1,4}(\d{3})(?![\w])/g;
const LONG_NUMBER_RE = /(?<![\w.:/-])\d{7,16}(\d{3})(?![\w.:/-])/g; // BVN, NIN, account numbers
export const maskPII = (text: string): string =>
  text
    .replace(EMAIL_RE, (_m, first, domain) => `${first}***@${domain}`)
    .replace(PHONE_RE, (_m, last) => `***${last}`)
    .replace(LONG_NUMBER_RE, (_m, last) => `***${last}`);

const reduceError = (value: any): any => {
  if (!value || typeof value !== 'object') return value;
  if (value.isAxiosError || (value.config && (value.request || value.response))) {
    return {
      message: value.message,
      code: value.code,
      status: value.response?.status,
      data: value.response?.data,
      method: value.config?.method,
      url: value.config?.url,
    };
  }
  return value;
};
const safeStringify = (obj: any): string => {
  const seen = new WeakSet();
  try {
    return JSON.stringify(obj, (key, val) => {
      if (key && SECRET_KEY.test(key) && typeof val === 'string') return '[redacted]';
      if (typeof val === 'string') return maskPII(val);
      val = reduceError(val);
      if (val && typeof val === 'object') {
        if (seen.has(val)) return '[circular]';
        seen.add(val);
      }
      return val;
    }, 2);
  } catch {
    return '[unserialisable]';
  }
};
const sanitize = winston.format((info: any) => {
  // logger.error('msg', 'some string') makes winston spread the string into
  // keys "0", "1", …; put it back together as one readable field.
  if (info['0'] !== undefined) {
    let i = 0;
    let text = '';
    while (info[String(i)] !== undefined && typeof info[String(i)] === 'string' && info[String(i)].length <= 2) {
      text += info[String(i)];
      delete info[String(i)];
      i++;
    }
    if (text) info.detail = text.slice(0, 2000);
  }
  for (const key of Object.keys(info)) {
    if (key === 'level' || key === 'timestamp') continue;
    const v = info[key];
    if (typeof v === 'string') info[key] = maskPII(v);
    else if (v && typeof v === 'object') info[key] = JSON.parse(safeStringify(v));
  }
  // winston merges an axios error passed as meta into the info object itself
  for (const k of ['config', 'request', 'response']) {
    if (info[k] !== undefined) delete info[k];
  }
  return info;
});

const logger = winston.createLogger({
  level: logLevel,
  format: winston.format.combine(
    winston.format.timestamp({ format: 'YYYY-MM-DD HH:mm:ss' }),
    winston.format.errors({ stack: true }),
    winston.format.splat(),
    sanitize(),
    winston.format.json()
  ),
  defaultMeta: { service: 'churchplus-api' },
  transports: [
    new winston.transports.File({ 
      filename: path.join(process.cwd(), logFile),
      maxsize: 5242880, // 5MB
      maxFiles: 5
    }),
    new winston.transports.File({ 
      filename: path.join(process.cwd(), 'logs/error.log'), 
      level: 'error',
      maxsize: 5242880,
      maxFiles: 5
    })
  ]
});

// Console logging for development
if (process.env.NODE_ENV !== 'production') {
  logger.add(new winston.transports.Console({
    format: winston.format.combine(
      winston.format.colorize(),
      winston.format.printf(({ timestamp, level, message, ...meta }) => {
        return `${timestamp} [${level}]: ${message} ${
          Object.keys(meta).length ? safeStringify(meta) : ''
        }`;
      })
    )
  }));
}

export default logger;
