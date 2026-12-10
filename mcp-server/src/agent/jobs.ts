/**
 * Background jobs: multi-step macro actions (travel, explore, collect, craft) that run inside the
 * runtime instead of the model's tool loop. The model starts one, keeps thinking or waits on
 * `job_status`, and gets a summary at the end — the tick-level feedback loop stays out of the LLM.
 *
 * One job runs at a time because there is one body; starting another requires cancelling first. One more
 * can wait in a queue ({@link JobManager.queue}) and starts by itself when the running one ends done, so
 * the model can decide the next step while a job runs instead of after it.
 * A script holds the body the same way (see {@link JobManager.hold}), so no job starts while it runs.
 * A job belongs to the MCP session that started it: only that session sees and cancels it, and
 * closing the session cancels it. Every job also stops at an overall time limit.
 */

export type JobState = "queued" | "running" | "done" | "failed" | "cancelled";

export interface Job {
  id: number;
  kind: string;
  /** One-line description of what was asked. */
  summary: string;
  state: JobState;
  startedAt: number;
  endedAt?: number;
  progress: string;
  log: string[];
  result?: string;
  /** Id of the MCP session that started the job; undefined = visible to every session. */
  owner?: string;
  /** A queued job that started: how the job before it ended (its id, state and result). */
  after?: string;
}

/** Thrown inside a job to stop it with a readable reason. */
export class JobFailure extends Error {}

export class JobCancelled extends Error {
  constructor() {
    super("cancelled");
  }
}

export interface JobContext {
  readonly signal: AbortSignal;
  log(message: string): void;
  progress(message: string): void;
  /** Abortable sleep; throws {@link JobCancelled} when the job is cancelled. */
  sleep(ms: number): Promise<void>;
  /** Throws {@link JobCancelled} if the job was cancelled. */
  checkpoint(): void;
}

const LOG_LINES = 40;
const HISTORY = 10;
/** Overall cap on one job; collect_blocks' own budget (up to 30 min) ends just before it. */
export const JOB_MAX_MS = 31 * 60_000;

/** Can a session with this id see the job? */
const visibleTo = (job: Job, owner: string | undefined) => job.owner === undefined || owner === undefined || job.owner === owner;

export class JobManager {
  private nextId = 1;
  private current?: { job: Job; abort: AbortController; done: Promise<void> };
  /** The job waiting for the running one to end done. */
  private pending?: { job: Job; run: (ctx: JobContext) => Promise<string>; afterId: number };
  private readonly history: Job[] = [];
  private readonly endListeners = new Set<(job: Job) => void>();
  /** What holds the body instead of a job (a script), if anything. */
  private held?: { what: string };

  constructor(
    /** Called once when a job ends (not when cancelled): record it in episodic memory, etc. */
    private readonly onFinish: (job: Job) => void = () => {},
    /** Called when a job stops for any reason, to release the body (stop navigation, ...). */
    private readonly onStop: () => Promise<void> = async () => {},
    private readonly maxMs: number = JOB_MAX_MS,
  ) {}

  /** Calls `listener` whenever a job ends as done or failed (not when cancelled); returns an unsubscribe. */
  onEnd(listener: (job: Job) => void): () => void {
    this.endListeners.add(listener);
    return () => this.endListeners.delete(listener);
  }

  /** The running job, whoever started it. */
  running(): Job | undefined {
    return this.current?.job;
  }

  /**
   * Keep the body for something that is not a job (a script): until `release` is called, no job
   * starts. Throws if a job is running or the body is already held.
   */
  hold(what: string, owner?: string): () => void {
    if (this.current) {
      const cur = this.current.job;
      throw new Error(
        visibleTo(cur, owner)
          ? `Job #${cur.id} (${cur.kind}) is running; wait for it or job_cancel it first.`
          : "Another MCP session is running a job; wait for it to finish.",
      );
    }
    if (this.held) throw new Error(`${this.held.what} is running; wait for it to finish.`);
    const token = { what };
    this.held = token;
    return () => {
      if (this.held === token) this.held = undefined;
    };
  }

  /**
   * Start the job when the running one ends done (or now, with none running). One job can wait: queuing
   * again replaces it. It is dropped (state cancelled) when the running job fails or is cancelled.
   */
  queue(kind: string, summary: string, run: (ctx: JobContext) => Promise<string>, owner?: string): Job {
    if (this.held) throw new Error(`${this.held.what} is running; wait for it to finish.`);
    const cur = this.current?.job;
    if (!cur) return this.start(kind, summary, run, owner);
    if (!visibleTo(cur, owner)) throw new Error("Another MCP session is running a job; wait for it to finish.");
    if (this.pending) this.drop(`replaced by a newer queued job`);
    const job: Job = { id: this.nextId++, kind, summary, state: "queued", startedAt: Date.now(), progress: `starts when job #${cur.id} ends done`, log: [] };
    if (owner !== undefined) job.owner = owner;
    this.pending = { job, run, afterId: cur.id };
    return job;
  }

  private drop(why: string): void {
    const p = this.pending;
    if (!p) return;
    this.pending = undefined;
    Object.assign(p.job, { state: "cancelled", result: `not started: ${why}`, endedAt: Date.now() });
    this.history.unshift(p.job);
    if (this.history.length > HISTORY) this.history.pop();
  }

  /** After job `prev` ended: start the job queued behind it if it ended done, else drop it. */
  private next(prev: Job): void {
    const p = this.pending;
    if (!p || p.afterId !== prev.id) return;
    if (prev.state !== "done") return this.drop(`job #${prev.id} ${prev.kind} ${prev.state}`);
    this.pending = undefined;
    try {
      this.start(p.job.kind, p.job.summary, p.run, p.job.owner, p.job);
      p.job.after = `job #${prev.id} ${prev.kind} done: ${(prev.result ?? "").slice(0, 300)}`;
    } catch (err) {
      Object.assign(p.job, { state: "failed", result: `could not start: ${(err as Error).message}`, endedAt: Date.now() });
      this.history.unshift(p.job);
    }
  }

  start(kind: string, summary: string, run: (ctx: JobContext) => Promise<string>, owner?: string, queued?: Job): Job {
    if (this.held) throw new Error(`${this.held.what} is running; wait for it to finish.`);
    if (this.current) {
      const cur = this.current.job;
      throw new Error(
        visibleTo(cur, owner)
          ? `Job #${cur.id} (${cur.kind}) is still running; job_cancel it first.`
          : "Another MCP session is running a job; wait for it to finish.",
      );
    }
    const job: Job = queued
      ? Object.assign(queued, { state: "running" as const, startedAt: Date.now(), progress: "starting" })
      : { id: this.nextId++, kind, summary, state: "running", startedAt: Date.now(), progress: "starting", log: [] };
    if (owner !== undefined) job.owner = owner;
    const abort = new AbortController();
    let timedOut = false;
    const limit = setTimeout(() => {
      timedOut = true;
      abort.abort();
    }, this.maxMs);
    limit.unref?.();
    const ctx: JobContext = {
      signal: abort.signal,
      log: (message) => {
        job.log.push(message);
        if (job.log.length > LOG_LINES) job.log.splice(0, job.log.length - LOG_LINES);
      },
      progress: (message) => {
        job.progress = message;
      },
      sleep: (ms) =>
        new Promise<void>((resolve, reject) => {
          if (abort.signal.aborted) return reject(new JobCancelled());
          const timer = setTimeout(() => {
            abort.signal.removeEventListener("abort", onAbort);
            resolve();
          }, ms);
          const onAbort = () => {
            clearTimeout(timer);
            reject(new JobCancelled());
          };
          abort.signal.addEventListener("abort", onAbort, { once: true });
        }),
      checkpoint: () => {
        if (abort.signal.aborted) throw new JobCancelled();
      },
    };

    const done = (async () => {
      try {
        job.result = await run(ctx);
        job.state = abort.signal.aborted ? "cancelled" : "done";
      } catch (err) {
        if (err instanceof JobCancelled || abort.signal.aborted) {
          job.state = "cancelled";
          job.result ??= "cancelled";
        } else {
          job.state = "failed";
          job.result = err instanceof Error ? err.message : String(err);
        }
      } finally {
        clearTimeout(limit);
        if (timedOut) {
          // A failure, not a cancel: it is recorded in memory so later plans can account for it.
          job.state = "failed";
          job.result = `stopped at the job time limit (${Math.round(this.maxMs / 1000)} s)`;
        }
        job.endedAt = Date.now();
        this.current = undefined;
        this.history.unshift(job);
        if (this.history.length > HISTORY) this.history.pop();
        try {
          await this.onStop();
        } catch {
          // releasing the body is best effort
        }
        if (job.state !== "cancelled") {
          try {
            this.onFinish(job);
          } catch {
            // recording the outcome must never break the job manager
          }
          for (const listener of this.endListeners) {
            try {
              listener(job);
            } catch {
              // a listener must never break the job manager either
            }
          }
        }
        this.next(job);
      }
    })();
    this.current = { job, abort, done };
    return job;
  }

  /** A job by id, or the running/last one; with `owner`, only jobs that session may see. */
  get(id?: number, owner?: string): Job | undefined {
    const cur = this.current?.job;
    if (id === undefined) {
      if (cur && visibleTo(cur, owner)) return cur;
      return this.history.find((j) => visibleTo(j, owner));
    }
    const job = cur?.id === id ? cur : this.pending?.job.id === id ? this.pending.job : this.history.find((j) => j.id === id);
    return job && visibleTo(job, owner) ? job : undefined;
  }

  /** Cancel the running job (optionally only if it has this id / this owner); resolves once it has stopped. */
  async cancel(id?: number, owner?: string): Promise<Job | undefined> {
    const queued = this.pending?.job;
    if (queued && id === queued.id && visibleTo(queued, owner)) {
      this.drop("cancelled");
      return queued;
    }
    const cur = this.current;
    if (!cur || (id !== undefined && cur.job.id !== id) || !visibleTo(cur.job, owner)) return undefined;
    cur.abort.abort();
    await cur.done;
    return cur.job;
  }

  /** Cancel the running job if `owner` started it (its MCP session closed). */
  async cancelOwnedBy(owner: string): Promise<Job | undefined> {
    return this.current?.job.owner === owner ? this.cancel(undefined, owner) : undefined;
  }

  /** Wait until the job ends or `timeoutMs` passes, whichever is first. */
  async wait(id: number | undefined, timeoutMs: number, owner?: string): Promise<Job | undefined> {
    return (await this.waitWatched(id, timeoutMs, owner)).job;
  }

  /**
   * {@link wait}, but `watch` is polled every `pollMs` meanwhile and the first non-empty answer ends
   * the wait early as `woke` (the job keeps running). A failing poll counts as nothing to report.
   */
  async waitWatched(
    id: number | undefined,
    timeoutMs: number,
    owner?: string,
    watch?: () => Promise<string | undefined>,
    pollMs = 500,
  ): Promise<{ job?: Job; woke?: string }> {
    const cur = this.current;
    let woke: string | undefined;
    if (cur && (id === undefined || cur.job.id === id) && visibleTo(cur.job, owner) && timeoutMs > 0) {
      let ended = false;
      const done = cur.done.then(() => void (ended = true));
      const end = Date.now() + timeoutMs;
      for (let left = timeoutMs; left > 0 && !ended; left = end - Date.now()) {
        let timer: NodeJS.Timeout | undefined;
        const step = watch ? Math.min(pollMs, left) : left;
        await Promise.race([done, new Promise<void>((r) => (timer = setTimeout(r, step)))]);
        clearTimeout(timer);
        if (ended || !watch || Date.now() >= end) continue;
        woke = await watch().catch(() => undefined);
        if (woke) break;
      }
      if (ended) woke = undefined; // the job finished: its result says what happened
    }
    return { job: this.get(id, owner), woke };
  }
}

export function formatJob(job: Job, now: number = Date.now()): string {
  const secs = Math.round(((job.endedAt ?? now) - job.startedAt) / 1000);
  const lines = [`job #${job.id} ${job.kind} [${job.state}] ${secs}s — ${job.summary}`];
  if (job.after) lines.push(`after ${job.after}`);
  if (job.state === "running" || job.state === "queued") lines.push(`progress: ${job.progress}`);
  if (job.result) lines.push(`result: ${job.result}`);
  if (job.log.length > 0) lines.push("log:", ...job.log.slice(-8).map((l) => `  ${l}`));
  return lines.join("\n");
}
