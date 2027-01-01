/**
 * Logger configuration module
 * 
 * This module sets up a singleton Winston logger with appropriate transports, formats, and levels.
 * It provides a unified API for logging across both test and production environments.
 */

const winston = require('winston');
const path = require('path');
const fs = require('fs');

// Define log directory with fallback paths for different environments
const LOG_DIR = path.join(process.cwd(), 'logs');

// Create log directory if it doesn't exist
try {
  if (!fs.existsSync(LOG_DIR)) {
    fs.mkdirSync(LOG_DIR, { recursive: true });
  }
} catch (error) {
  console.error(`Error creating log directory: ${error.message}`);
}

// Values of fields with these names never go into the log
const SECRET_FIELD = /key$|key_value|password|token|secret|cookie|authorization/i;

/**
 * Text for the extra fields of a log call: the rest as JSON, a stack as it is.
 */
function formatMetadata({ stack, ...fields }) {
  let text = '';
  if (Object.keys(fields).length > 0) {
    try {
      text = ` ${JSON.stringify(fields, (name, value) => (SECRET_FIELD.test(name) ? '[hidden]' : value))}`;
    } catch (error) {
      // Circular or otherwise not JSON: a log call must never throw
      text = ` (details not shown: ${Object.keys(fields).join(', ')})`;
    }
  }
  return stack ? `${text}\n${stack}` : text;
}

// Define log format with enhanced metadata support
const logFormat = winston.format.combine(
  winston.format.timestamp({
    format: 'YYYY-MM-DDTHH:mm:ss.SSSZ'
  }),
  winston.format.errors({ stack: true }),
  winston.format.splat(),
  winston.format.printf(({ level, message, timestamp, component, service, exception, ...metadata }) => {
    // Upper case for the word only: in a color code it turns "red" (ESC[31m)
    // into "delete 31 lines" (ESC[31M), which wipes the line in a terminal
    const levelName = level.replace(/\u001b\[\d+m|[a-z]+/g,
      part => (part.startsWith('\u001b') ? part : part.toUpperCase()));
    // The message of an uncaught exception already holds the stack
    const details = exception ? '' : formatMetadata(metadata);
    
    return `[${timestamp}] [${levelName}]${component ? ` [${component}]` : ''} ${message}${details}`
      // Torn takes the API key in the address, and errors can quote the address
      .replace(/([?&]key=)[^&\s"']+/gi, '$1[hidden]');
  })
);

// Create singleton Winston logger instance
const logger = winston.createLogger({
  level: process.env.LOG_LEVEL || 'info',
  format: logFormat,
  defaultMeta: { service: 'torn-dashboard' },
  transports: [
    // Console transport with colorization
    new winston.transports.Console({
      format: winston.format.combine(
        winston.format.colorize(),
        logFormat
      )
    })
  ],
  // Keep running after an uncaught exception (a long-lived server stays up),
  // but mark the process as failed: an exception that does end the process,
  // such as a missing secret at startup in production, must exit 1, not 0, so
  // a supervisor sees the failure.
  exitOnError: () => {
    process.exitCode = 1;
    return false;
  }
});

// Add file transports in non-test environments
if (process.env.NODE_ENV !== 'test') {
  logger.add(
    new winston.transports.File({
      filename: path.join(LOG_DIR, 'combined.log'),
      maxsize: 10485760, // 10MB
      maxFiles: 5
    })
  );
  
  logger.add(
    new winston.transports.File({
      filename: path.join(LOG_DIR, 'error.log'),
      level: 'error',
      maxsize: 5242880, // 5MB
      maxFiles: 5
    })
  );
  
  // Handle uncaught exceptions: to the log file and to stderr, so a fatal
  // startup error is visible on the console too.
  logger.exceptions.handle(
    new winston.transports.File({ 
      filename: path.join(LOG_DIR, 'exceptions.log'),
      maxsize: 5242880, // 5MB
      maxFiles: 5
    }),
    new winston.transports.Console({ stderrLevels: ['error'] })
  );
}

/**
 * Creates a child logger with component context
 * @param {string} component - Component name to include in logs
 * @returns {object} Logger instance with component context
 */
function createLogger(component) {
  if (!component) return logger;
  
  const childLogger = logger.child({ component });
  
  // Create a simplified API that matches the existing usage in the codebase
  return {
    error: (message, meta = {}) => childLogger.error(message, meta),
    warn: (message, meta = {}) => childLogger.warn(message, meta),
    info: (message, meta = {}) => childLogger.info(message, meta),
    debug: (message, meta = {}) => childLogger.debug(message, meta),
    log: (message, meta = {}) => childLogger.info(message, meta),
    child: (subComponent) => createLogger(`${component}:${subComponent}`)
  };
}

// Create main logger API that's compatible with existing code
const loggerApi = {
  error: (message, meta = {}) => logger.error(message, meta),
  warn: (message, meta = {}) => logger.warn(message, meta),
  info: (message, meta = {}) => logger.info(message, meta),
  debug: (message, meta = {}) => logger.debug(message, meta),
  log: (message, meta = {}) => logger.info(message, meta),
  
  // Allow direct access to the winston logger for advanced usage
  winston: logger,
  
  // Factory function for creating component-specific loggers
  createLogger,
  
  // Legacy API support
  child: createLogger
};

// Make logger compatible with both default and named imports
module.exports = loggerApi;
module.exports.default = loggerApi;
module.exports.logger = loggerApi;
