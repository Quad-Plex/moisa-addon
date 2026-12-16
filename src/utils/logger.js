'use strict';

const LOG_PRIORITIES = new Map([
  ['debug', 10],
  ['info', 20],
  ['warn', 30],
  ['error', 40],
  ['silent', 100]
]);

function timestamp() {
  return new Date().toISOString();
}

function createLogger({ level = 'info' } = {}) {
  const normalized = String(level || '').toLowerCase();
  const threshold = LOG_PRIORITIES.has(normalized)
    ? LOG_PRIORITIES.get(normalized)
    : LOG_PRIORITIES.get('info');

  const write = (method, priority, prefix, args) => {
    if (priority < threshold) return;
    const linePrefix = `[${timestamp()}][Moisa]${prefix}`;
    console[method](linePrefix, ...args);
  };

  return {
    debug(...args) {
      write('log', 10, '[DEBUG]', args);
    },
    info(...args) {
      write('log', 20, '', args);
    },
    warn(...args) {
      write('warn', 30, '[WARN]', args);
    },
    error(...args) {
      write('error', 40, '[ERROR]', args);
    }
  };
}

module.exports = {
  createLogger
};
