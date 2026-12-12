import { Database } from "bun:sqlite"
import { type FSWatcher, watch, writeFileSync } from "node:fs"

export interface Post {
  id: number
  sent: string
  author: string
  body: string
}

export function format(post: Post) {
  return `#${post.id} ${post.sent} ${post.author}: ${post.body}`
}

const pageSize = 20

export class Board {
  private db: Database
  readonly signalFile: string
  private watcher?: FSWatcher
  private pending?: { check(): void; cancel(): void }
  private notified = 0
  run = 0

  constructor(readonly file: string, readonly actor: string) {
    this.signalFile = `${file}.signal`
    writeFileSync(this.signalFile, "", { flag: "a", mode: 0o600 })
    this.db = new Database(file, { create: true, readwrite: true, strict: true })
    this.db.exec(`
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS posts (
        run INTEGER, id INTEGER, sent TEXT DEFAULT (time('now')), author TEXT, body TEXT,
        PRIMARY KEY (run, id)
      ) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS mentions (
        run INTEGER, recipient TEXT COLLATE NOCASE, id INTEGER,
        PRIMARY KEY (run, recipient, id)
      ) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS cursors (
        run INTEGER, actor TEXT, stream TEXT, seen INTEGER,
        PRIMARY KEY (run, actor, stream)
      ) WITHOUT ROWID;
    `)
  }

  latest() {
    return this.db.query<{ run: number }, []>("SELECT coalesce(max(run), 0) AS run FROM posts").get()!.run
  }

  post(message: string, start = false) {
    const body = message.replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, " ").trim()
    if (!body) throw new Error("A post cannot be empty")
    if (!start && !this.run) throw new Error("Join a board with swarm_read first")
    // The opening goal is quoted user input, not a notification from the coordinator.
    const targets = new Set(start ? [] : Array.from(body.matchAll(/(?:^|\s)@([\w-]+(?:\.[\w-]+)*)/g), m => m[1].toLowerCase()))
    const post = this.db.transaction(() => {
      const run = start ? this.latest() + 1 : this.run
      const { id } = this.db.query<{ id: number }, [number, string, string, number]>(`
        INSERT INTO posts(run, id, author, body)
        SELECT ?, coalesce(max(id), 0) + 1, ?, ? FROM posts WHERE run = ? RETURNING id
      `).get(run, this.actor, body, run)!
      for (const target of targets) {
        this.db.query("INSERT INTO mentions VALUES (?, ?, ?)").run(run, target, id)
      }
      return { run, id }
    }).immediate()
    // macOS can coalesce SQLite file events until close. Signal only after commit.
    writeFileSync(this.signalFile, `${post.run}:${post.id}`)
    return post
  }

  history(run: number, since: number, limit = -1) {
    return this.db.query<Post, [number, number, number]>(
      "SELECT * FROM posts WHERE run = ? AND id > ? ORDER BY id LIMIT ?",
    ).all(run, since, limit)
  }

  private addressed(since: number, limit: number) {
    return this.db.query<Post, [number, string, number, number, string, number]>(`
      SELECT * FROM posts WHERE run = ? AND author <> ? AND id IN (
        SELECT id FROM mentions WHERE run = ? AND id > ? AND recipient IN (?, 'all')
      ) ORDER BY id LIMIT ?
    `).all(this.run, this.actor, this.run, since, this.actor, limit)
  }

  private cursor(mentions: boolean) {
    return this.db.query<{ seen: number }, [number, string, string]>(`
      SELECT coalesce(max(seen), 0) AS seen FROM cursors
      WHERE run = ? AND actor = ? AND stream IN ('all', ?)
    `).get(this.run, this.actor, mentions ? "mentions" : "all")!.seen
  }

  read(mentions: boolean, since?: number, peersOnly = false) {
    const after = since ?? this.cursor(mentions)
    const rows = mentions ? this.addressed(after, pageSize + 1) : peersOnly
      ? this.db.query<Post, [number, number, string, number]>(
          "SELECT * FROM posts WHERE run = ? AND id > ? AND author <> ? ORDER BY id LIMIT ?",
        ).all(this.run, after, this.actor, pageSize + 1)
      : this.history(this.run, after, pageSize + 1)
    if (!rows.length) return ""
    const more = rows.length > pageSize
    if (more) rows.pop()
    const last = rows.at(-1)!.id
    // Replay is non-consuming. A mention-only read must not skip intervening public notes.
    if (since === undefined) {
      this.db.query(`INSERT INTO cursors VALUES (?, ?, ?, ?) ON CONFLICT DO UPDATE SET seen = max(seen, excluded.seen)`)
        .run(this.run, this.actor, mentions ? "mentions" : "all", last)
    }
    return rows.map(format).join("\n") + (more ? `\nMore after #${last}.` : "")
  }

  join(run: number, notify: (text: string) => void) {
    if (this.run === run && this.watcher) return
    if (!run || !this.db.query("SELECT 1 FROM posts WHERE run = ? AND id = 1").get(run)) {
      throw new Error(`No such swarm board: ${run}`)
    }
    this.leave()
    this.run = run
    this.notified = this.db.query<{ last: number }, [number]>("SELECT max(id) AS last FROM posts WHERE run = ?").get(run)!.last
    const refresh = () => {
      if (this.pending) return this.pending.check()
      const rows = this.addressed(Math.max(this.notified, this.cursor(true)), -1)
      if (!rows.length) return
      this.notified = rows.at(-1)!.id
      notify(`Board ${run}: ${rows.map(p => `#${p.id} from ${p.author}`).join(", ")}. Read swarm_read with mentions=true.`)
    }
    this.watcher = watch(this.signalFile, refresh)
    this.watcher.unref()
    refresh()
  }

  async wait(mentions: boolean, seconds: number, signal?: AbortSignal) {
    if (this.pending) throw new Error("Already waiting on this board")
    signal?.throwIfAborted()
    const { promise, resolve, reject } = Promise.withResolvers<string>()
    const cancel = () => resolve("Board wait cancelled.")
    const check = () => {
      try {
        const text = this.read(mentions, undefined, true)
        if (text) resolve(text)
      } catch (error) {
        reject(error)
      }
    }
    const timer = setTimeout(() => resolve("No matching posts before timeout."), seconds * 1000)
    this.pending = { check, cancel }
    signal?.addEventListener("abort", cancel, { once: true })
    try {
      check()
      return await promise
    } finally {
      this.pending = undefined
      clearTimeout(timer)
      signal?.removeEventListener("abort", cancel)
    }
  }

  private leave() {
    this.watcher?.close()
    this.pending?.cancel()
  }

  close() {
    this.leave()
    this.db.close()
  }
}
