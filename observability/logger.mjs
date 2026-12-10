// Stage 2 foundation module: structured, secret-safe logging.

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };
const SENSITIVE_KEY_PATTERN = /(api[_-]?key|secret|token|password|authorization|cookie|credential)/i;

function redactSensitive(value, depth = 0) {
  if (depth > 6) return '[depth-limit]';
  if (value === null || value === undefined) return value;

  if (Array.isArray(value)) {
    return value.map((item) => redactSensitive(item, depth + 1));
  }

  if (value instanceof Date) return value.toISOString();
  if (value instanceof Error) {
    return { name: value.name, message: value.message, stack: value.stack };
  }

  if (typeof value === 'object') {
    const output = {};
    for (const [key, item] of Object.entries(value)) {
      output[key] = SENSITIVE_KEY_PATTERN.test(key)
        ? '[redacted]'
        : redactSensitive(item, depth + 1);
    }
    return output;
  }

  return value;
}

function safeSerialize(value) {
  try {
    return JSON.stringify(value);
  } catch {
    return JSON.stringify({ serializationError: true });
  }
}

export function createLogger({ level = 'info', component = 'app' } = {}) {
  const activeLevel = LEVELS[level] ?? LEVELS.info;

  const write = (levelName, message, metadata = {}) => {
    if ((LEVELS[levelName] ?? LEVELS.info) < activeLevel) return;

    const entry = {
      time: new Date().toISOString(),
      level: levelName,
      component,
      message,
      ...redactSensitive(metadata),
    };

    const line = safeSerialize(entry);
    if (levelName === 'error') console.error(line);
    else if (levelName === 'warn') console.warn(line);
    else console.log(line);
  };

  return {
    debug: (message, metadata) => write('debug', message, metadata),
    info: (message, metadata) => write('info', message, metadata),
    warn: (message, metadata) => write('warn', message, metadata),
    error: (message, metadata) => write('error', message, metadata),
    child: (childComponent) => createLogger({ level, component: `${component}:${childComponent}` }),
  };
}

export const logger = createLogger({ level: process.env.LOG_LEVEL || 'info', component: 'wickline' });

export { redactSensitive };
