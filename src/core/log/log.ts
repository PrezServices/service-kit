export type Level = "debug" | "info" | "warn" | "error";

export type Fields = Readonly<Record<string, unknown>>;

/** Takes one finished line. The only sink that touches `console` is `consoleSink`, below. */
export type Sink = (level: Level, line: string) => void;

export interface Logger {
  debug(msg: string, fields?: Fields): void;
  info(msg: string, fields?: Fields): void;
  warn(msg: string, fields?: Fields): void;
  error(msg: string, fields?: Fields): void;
}

const consoleWriters: Readonly<Record<Level, (line: string) => void>> = {
  debug: (line) => {
    console.debug(line);
  },
  info: (line) => {
    console.log(line);
  },
  warn: (line) => {
    console.warn(line);
  },
  error: (line) => {
    console.error(line);
  },
};

/**
 * `console` is allowed only in this folder (see the override in `biome.json`), so every other
 * file logs through a `Logger` and each line the worker prints is one JSON object.
 */
export const consoleSink: Sink = (level, line) => {
  consoleWriters[level](line);
};

const lineOf = (level: Level, msg: string, requestId: string, fields: Fields | undefined) => {
  const entry = { level, msg, requestId };
  try {
    return JSON.stringify({ ...entry, ...fields, ...entry });
  } catch {
    return JSON.stringify({
      ...entry,
      logError: "The fields of this entry cannot be written as JSON.",
    });
  }
};

/**
 * A logger for one request. Each entry is one JSON line holding `level`, `msg` and `requestId`
 * first, then the entry's own fields. A field cannot replace those three, and a field that cannot
 * be written as JSON costs the entry its fields and never the request.
 */
export const createLogger = (sink: Sink, requestId: string): Logger => {
  const write =
    (level: Level) =>
    (msg: string, fields?: Fields): void => {
      sink(level, lineOf(level, msg, requestId, fields));
    };
  return {
    debug: write("debug"),
    info: write("info"),
    warn: write("warn"),
    error: write("error"),
  };
};

/** The fields that say what went wrong, for an entry about a caught error. */
export const errorFields = (error: unknown): Fields =>
  error instanceof Error
    ? {
        error: `${error.name}: ${error.message}`,
        ...(error.stack === undefined ? {} : { stack: error.stack }),
      }
    : { error: String(error) };
