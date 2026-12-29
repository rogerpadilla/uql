import type { AbstractDialect } from '../dialect/abstractDialect.js';
import { SAVEPOINT_PREFIX } from '../dialect/aliases.js';
import type { ExtraOptions, SavepointCommand, TransactionOptions } from '../type/index.js';
import { type LoggerWrapper, queryLoggerFor } from '../util/logger.js';
import { noop } from '../util/object.util.js';
import { UqlUsageError } from '../util/uqlError.js';
import { enrichError } from './queryError.js';
import {
  awaitTurn,
  claim,
  currentTransaction,
  depthOf,
  free,
  inTransaction,
  newScope,
  rootOf,
  slotOf,
  type TransactionScope,
  type TransactionSlot,
} from './transaction.js';

/** Runs the callbacks a transaction gathered for its commit, in the order they were registered. */
async function runCallbacks(callbacks: readonly (() => unknown)[]): Promise<void> {
  for (const callback of callbacks) {
    await callback();
  }
}

const STREAM_HOLDS_QUERIER =
  'a stream is reading on this querier: run the statement after its loop, or on another querier';

/**
 * A querier's unit of work on one connection: its statements in turn, its transactions, the stream reading on it, and
 * its release. It knows of no entity: `AbstractQuerier` reads and writes those through it.
 */
export abstract class QuerierSession {
  /** The last task {@link serialize} queued, which the next one runs after. */
  private taskQueue: Promise<unknown> = Promise.resolve();

  /** The stream reading on the connection, from its first row asked for until its loop ends. */
  #stream?: AsyncGenerator<unknown>;

  /** A querier is one unit of work, so releasing ends it. */
  #released = false;

  protected readonly logger: LoggerWrapper;
  abstract readonly dialect: AbstractDialect;

  /**
   * The connection is in a state nothing here can name, so `release` discards it rather than hand it back: a
   * rollback or a stream's close failed. The one place that decision is kept, whichever failure made it.
   */
  #unusable = false;

  constructor(readonly extra?: ExtraOptions) {
    this.logger = queryLoggerFor(extra);
  }

  /** Refuses a call on a released querier: each backend calls it where it reaches for its connection. */
  protected assertActive(): void {
    if (this.#released) {
      throw new UqlUsageError('querier already released');
    }
  }

  /**
   * What the transaction this querier opens belongs to: the querier itself, its own connection, unless every
   * querier of its pool is one session (SQLite, PGlite), whose queriers then name that handle and share it.
   */
  protected get connection(): object {
    return this;
  }

  #connectionSlot?: TransactionSlot;

  /**
   * The transaction the connection holds, which every querier on it reads: the querier's own where it owns
   * its connection, and the shared session's otherwise, the one case the registry exists for.
   */
  get #slot(): TransactionSlot {
    return (this.#connectionSlot ??= this.connection === this ? {} : slotOf(this.connection));
  }

  /**
   * Runs `task` after everything already queued, one at a time, once no transaction of another flow holds the
   * connection: a statement from outside one never lands in it. Not re-entrant: never nest `serialize` calls.
   */
  protected serialize<T>(task: () => Promise<T>): Promise<T> {
    if (this.#slot.held && !this.scopeHere()) {
      return this.#turn().then(() => this.serialize(task));
    }
    if (this.#stream) {
      return Promise.reject(new UqlUsageError(STREAM_HOLDS_QUERIER));
    }
    return this.enqueue(task);
  }

  /** Waits for a transaction another flow holds on the connection to end. */
  #turn(): Promise<void> {
    return awaitTurn(this.#slot, () => !!this.scopeHere());
  }

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const res = this.taskQueue.then(task);
    this.taskQueue = res.catch(noop);
    return res;
  }

  /** Runs `task`, logs `query` with its duration, and tags a failure with it: a method, since a decorator would lose the generics. */
  protected async timed<T>(query: string, values: readonly unknown[] | undefined, task: () => Promise<T>): Promise<T> {
    const startTime = performance.now();
    try {
      return await task();
    } catch (err) {
      throw enrichError(err, this.logger, query, values);
    } finally {
      this.logger.logQuery(query, values, Math.round(performance.now() - startTime));
    }
  }

  /**
   * `rows` as {@link timed} runs a statement: logged once they end, timed to the first row since the
   * time after it is the loop's, and a failure tagged with `query`.
   */
  protected async *timedStream<T>(
    query: string,
    values: readonly unknown[] | undefined,
    rows: AsyncIterable<T>,
  ): AsyncGenerator<T> {
    const startTime = performance.now();
    let answeredAt: number | undefined;
    try {
      for await (const row of rows) {
        answeredAt ??= performance.now();
        yield row;
      }
    } catch (err) {
      throw enrichError(err, this.logger, query, values);
    } finally {
      this.logger.logQuery(query, values, Math.round((answeredAt ?? performance.now()) - startTime));
    }
  }

  /**
   * `rows`, each through `loaded` (guarded, so an unhooked row costs no turn) before the loop sees it, holding the
   * querier from the first row asked for until the loop ends. Most drivers queue a statement behind an open read,
   * which a loop awaiting it never finishes, so `serialize` refuses one meanwhile, and `release` closes the stream.
   */
  protected holdWhileReading<T>(rows: AsyncIterable<T>, loaded?: (row: T) => Promise<void>): AsyncGenerator<T> {
    const read = async function* (querier: QuerierSession): AsyncGenerator<T> {
      if (querier.#stream) {
        throw new UqlUsageError(STREAM_HOLDS_QUERIER);
      }
      querier.#stream = stream;
      try {
        await querier.taskQueue;
        await querier.#turn();
        for await (const row of rows) {
          if (loaded) {
            await loaded(row);
          }
          yield row;
        }
      } finally {
        querier.#stream = undefined;
      }
    };
    const stream = read(this);
    return stream;
  }

  abstract readonly hasOpenTransaction: boolean;

  /** Opens a transaction on the engine, once `open` has claimed the connection for it. */
  protected abstract openTransaction(opts?: TransactionOptions): Promise<void>;

  /** Commits the open transaction on the engine, or rolls it back when `commit` is false. */
  protected abstract endTransaction(commit: boolean): Promise<void>;

  /**
   * Opens, releases or rolls back to a savepoint, which a SQL engine overrides. Elsewhere (MongoDB) there is
   * none, so a transaction inside another is refused: it could not undo its own writes apart.
   */
  protected savepoint(_kind: SavepointCommand, _name: string): Promise<void> {
    return Promise.reject(
      new UqlUsageError(
        `${this.dialect.engineName} has no savepoint to nest a transaction in another: run it on its own`,
      ),
    );
  }

  /**
   * The transaction this flow runs in on this connection, the innermost where they nest: the callback's,
   * or a `beginTransaction` of this querier's. `undefined` outside one, or inside another flow's.
   */
  protected scopeHere(): TransactionScope | undefined {
    const held = this.#slot.held;
    if (!held) {
      return undefined;
    }
    const current = currentTransaction();
    if (current?.slot === this.#slot) {
      return current;
    }
    return held.manual && this.holds() ? held.scope : undefined;
  }

  /**
   * Runs `callback` in a transaction. Inside one this flow already runs, it is a savepoint: its failure undoes
   * its own writes alone. A transaction another flow holds on this connection is waited for, never joined.
   */
  async transaction<T>(callback: () => Promise<T>, opts?: TransactionOptions): Promise<T> {
    const here = this.scopeHere();
    if (here) {
      return this.nested(here, callback);
    }
    const scope = newScope(this, this.#slot);
    const result = await inTransaction(scope, async () => {
      await this.open(scope, false, opts);
      try {
        const value = await callback();
        await this.close(true);
        return value;
      } catch (err) {
        // Reported rather than thrown: the error being unwound is the useful one.
        await this.rollbackTransaction().catch((rollbackErr: unknown) => {
          this.logger.logError('rollback failed', rollbackErr);
        });
        throw err;
      }
    });
    await runCallbacks(scope.onCommit);
    return result;
  }

  /** A transaction inside `parent`, after any other it runs: a savepoint where the engine has them. */
  private nested<T>(parent: TransactionScope, callback: () => Promise<T>): Promise<T> {
    const scope = newScope(this, this.#slot, parent);
    const run = parent.nested.then(() => inTransaction(scope, () => this.savepointed(scope, parent, callback)));
    parent.nested = run.catch(noop);
    return run;
  }

  /** `callback` between a savepoint and its release, rolled back to it on failure, its `onCommit` callbacks kept only where it succeeds. */
  private async savepointed<T>(scope: TransactionScope, parent: TransactionScope, callback: () => Promise<T>) {
    const name = `${SAVEPOINT_PREFIX}${depthOf(scope)}`;
    await this.serialize(() => this.savepoint('open', name));
    try {
      const value = await callback();
      await this.serialize(() => this.savepoint('release', name));
      parent.onCommit.push(...scope.onCommit);
      return value;
    } catch (err) {
      await this.serialize(() => this.savepoint('rollback', name));
      throw err;
    }
  }

  /** Runs a write of several statements as one: in a transaction of its own, or the one already open. */
  protected atomically<T>(write: () => Promise<T>): Promise<T> {
    return this.scopeHere() || !this.dialect.features.transactions ? write() : this.transaction(write);
  }

  /**
   * Runs `work` so its failure undoes it, whatever its caller makes of the error: a savepoint inside a transaction, or,
   * on an engine with none, that transaction refused at its commit. Refused as `unable` says where nothing undoes it.
   */
  protected async undoable<T>(work: () => Promise<T>, unable: () => string): Promise<T> {
    if (this.dialect.features.transactions) {
      return this.transaction(work);
    }
    const scope = this.scopeHere();
    if (!scope) {
      throw new UqlUsageError(unable());
    }
    try {
      return await work();
    } catch (err) {
      rootOf(scope).refused = err;
      throw err;
    }
  }

  /**
   * Runs `callback` once the outermost transaction this flow is in commits, and dropped if it rolls back:
   * a mail sent for a row that never landed is not sent. With no transaction open it runs now.
   */
  async onCommit(callback: () => unknown): Promise<void> {
    const scope = this.scopeHere();
    if (scope) {
      scope.onCommit.push(callback);
      return;
    }
    await callback();
  }

  /** Opens a transaction that holds this querier until `commitTransaction` or `rollbackTransaction`, whatever flow calls them. */
  async beginTransaction(opts?: TransactionOptions): Promise<void> {
    if (this.scopeHere()) {
      throw new UqlUsageError('pending transaction');
    }
    await this.open(newScope(this, this.#slot), true, opts);
  }

  /** Strict: this is the check that catches a forgotten `beginTransaction`. */
  async commitTransaction(): Promise<void> {
    const held = this.#slot.held;
    if (!held?.manual || !this.holds()) {
      throw new UqlUsageError('not a pending transaction');
    }
    await this.close(true);
    await runCallbacks(held.scope.onCommit);
  }

  /**
   * Rolls back the transaction this querier holds, or does nothing when there is none: it is called from `catch`
   * and `finally`, where the caller cannot know whether `beginTransaction` got far enough to open one. A
   * transaction another flow's callback holds is waited for, and so has ended by then.
   */
  rollbackTransaction(): Promise<void> {
    return this.close(false);
  }

  /** Waits for the connection's transaction, if another flow holds one, then opens `scope`'s on it. */
  private async open(scope: TransactionScope, manual: boolean, opts?: TransactionOptions): Promise<void> {
    await claim(this.#slot, scope, manual);
    try {
      await this.serialize(() => this.openTransaction(opts));
    } catch (err) {
      free(this.#slot);
      throw err;
    }
  }

  /** Whether the transaction its connection holds is this querier's. */
  private holds(): boolean {
    return this.#slot.held?.scope.querier === this;
  }

  /**
   * Commits, or rolls back, the transaction this querier holds, in turn on its connection. With none held a
   * rollback has nothing to do, and a commit refuses: a `release` inside the callback rolled it back.
   */
  private close(commit: boolean): Promise<void> {
    return this.serialize(async () => {
      if (this.holds()) {
        const refused = commit && this.#slot.held?.scope.refused;
        if (refused) {
          throw refused;
        }
        return this.end(commit);
      }
      if (commit) {
        throw new UqlUsageError('the querier was released inside its transaction, which rolled back');
      }
    });
  }

  /**
   * Commits, or rolls back, the transaction this querier holds. A commit that fails can leave it open (SQLite
   * answers `SQLITE_BUSY` and keeps it) for the rollback after it; a failed rollback ends it, leaving the
   * connection unusable.
   */
  private async end(commit: boolean): Promise<void> {
    try {
      if (this.hasOpenTransaction) {
        await this.endTransaction(commit);
      }
    } catch (err) {
      this.#unusable ||= !commit;
      throw err;
    } finally {
      if (!this.hasOpenTransaction) {
        free(this.#slot);
      }
    }
  }

  /**
   * Closes a stream left open and rolls back an unfinished transaction, then hands the connection back,
   * discarding it where it is unusable: the pool would otherwise take one still reading, or in a state the
   * next borrower inherits. Never throws first, since `await using` has no other way to release.
   */
  async release(): Promise<void> {
    await this.#stream?.return(undefined).catch((err: unknown) => {
      this.logger.logError('closing an open stream failed; discarding the connection', err);
      this.#unusable = true;
    });
    await this.serialize(async () => {
      if (this.holds()) {
        this.logger.logWarn('rolling back a transaction left open at release');
        await this.end(false);
      }
    }).catch((err: unknown) => {
      this.logger.logError('rollback failed; discarding the connection', err);
    });
    this.#released = true;
    return this.enqueue(() => this.internalRelease(this.#unusable));
  }

  async [Symbol.asyncDispose](): Promise<void> {
    return this.release();
  }

  /**
   * Hands back what the querier holds, nothing where it holds no connection of its own. `discard` means the
   * connection must not be reused; backends with a pool evict it instead.
   */
  protected async internalRelease(_discard: boolean): Promise<void> {}
}
