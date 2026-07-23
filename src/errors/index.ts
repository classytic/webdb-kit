export type WebDbErrorCode =
  | 'closed'
  | 'constraint'
  | 'invalid-key'
  | 'key-mutation'
  | 'migration'
  | 'transaction'
  | 'unavailable'
  | 'unknown-store';

/** Stable error base for failures consumers may need to handle. */
export class WebDbError extends Error {
  override readonly name: string = 'WebDbError';

  constructor(
    readonly code: WebDbErrorCode,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
  }
}

export class WebDbUnavailableError extends WebDbError {
  override readonly name = 'WebDbUnavailableError';

  constructor(message = 'IndexedDB is not available in this environment.', options?: ErrorOptions) {
    super('unavailable', message, options);
  }
}

export class WebDbClosedError extends WebDbError {
  override readonly name = 'WebDbClosedError';

  constructor(options?: ErrorOptions) {
    super('closed', 'The database is not open. Await openDatabase() before using it.', options);
  }
}

export class WebDbConstraintError extends WebDbError {
  override readonly name = 'WebDbConstraintError';

  constructor(message: string, options?: ErrorOptions) {
    super('constraint', message, options);
  }
}

export class WebDbInvalidKeyError extends WebDbError {
  override readonly name = 'WebDbInvalidKeyError';

  constructor(store: string, keyPath: string, options?: ErrorOptions) {
    super('invalid-key', `Store "${store}" requires a valid primary key at "${keyPath}".`, options);
  }
}

export class WebDbKeyMutationError extends WebDbError {
  override readonly name = 'WebDbKeyMutationError';

  constructor(keyPath: string, expected: IDBValidKey, received: unknown) {
    super(
      'key-mutation',
      `Repository.update() cannot change primary key "${keyPath}" from "${String(expected)}" to "${String(received)}".`,
    );
  }
}

export class WebDbTransactionError extends WebDbError {
  override readonly name = 'WebDbTransactionError';

  constructor(message = 'Database transaction failed.', options?: ErrorOptions) {
    super('transaction', message, options);
  }
}

export class WebDbMigrationError extends WebDbError {
  override readonly name = 'WebDbMigrationError';

  constructor(message: string, options?: ErrorOptions) {
    super('migration', message, options);
  }
}

/** Convert browser-specific DOMException names into the package's stable errors. */
export function normalizeWebDbError(error: unknown, fallback = 'IndexedDB operation failed.'): Error {
  if (error instanceof WebDbError) return error;
  if (error instanceof DOMException) {
    if (error.name === 'ConstraintError') return new WebDbConstraintError(error.message || fallback, { cause: error });
    if (error.name === 'DataError') return new WebDbError('invalid-key', error.message || fallback, { cause: error });
    if (error.name === 'TransactionInactiveError' || error.name === 'AbortError') {
      return new WebDbTransactionError(error.message || fallback, { cause: error });
    }
  }
  return error instanceof Error ? error : new WebDbTransactionError(fallback, { cause: error });
}
