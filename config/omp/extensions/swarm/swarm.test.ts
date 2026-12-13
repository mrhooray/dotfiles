import { afterEach, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { Database } from "bun:sqlite"
import swarm, { monitorSwarm } from "./index"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Board } from "./board"

const timers = { setTimeout, clearTimer: clearTimeout }
const cleanup: (() => void)[] = []
afterEach(() => {
  while (cleanup.length) cleanup.pop()!()
})

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "swarm-test-"))
  cleanup.push(() => rmSync(dir, { recursive: true }))
  function open(actor: string) {
    const board = new Board(join(dir, "test.sqlite"), actor)
    cleanup.push(() => board.close())
    return board
  }
  const main = open("Main")
  main.post("goal", { start: true })
  main.join(1, timers, () => {})
  return { main, open }
}

test("only progress in this swarm postpones its single quiet-period warning", () => {
  const { main } = fixture()
  const handlers = new Map<string, (event: unknown) => void>()
  const events = {
    on(name: string, handler: (event: unknown) => void) {
      handlers.set(name, handler)
      return () => handlers.delete(name)
    },
  }
  const due = new Map<() => void, number>()
  let now = 0
  function advance(seconds: number) {
    now += seconds * 1000
    for (const [fire, deadline] of due) {
      if (deadline > now) continue
      due.delete(fire)
      fire()
    }
  }
  const clock = {
    setTimeout(fire: () => void, ms: number) { due.set(fire, now + ms); return fire },
    clearTimer(fire: () => void) { due.delete(fire) },
  }
  const warnings: string[] = []
  const monitor = monitorSwarm(main, clock, events, text => warnings.push(text))
  monitor.dispatch("batch")
  const progress = (id: string) => handlers.get("task:subagent:progress")!({ parentToolCallId: id })
  const lifecycle = (id: string, status: string) => handlers.get("task:subagent:lifecycle")!({ parentToolCallId: "batch", id, status })
  lifecycle("A", "started")
  lifecycle("B", "started")
  lifecycle("A", "completed")
  advance(80)
  progress("batch")
  advance(80)
  expect(warnings).toHaveLength(0)
  progress("other")
  advance(10)
  advance(100)
  expect(warnings).toHaveLength(1)
  expect(main.read()).toContain(warnings[0])
  progress("batch")
  advance(90)
  expect(warnings).toHaveLength(2)
  progress("batch")
  lifecycle("B", "completed")
  progress("batch")
  advance(90)
  expect(warnings).toHaveLength(2)
  monitor.stop()
})

test("restoration replays only unacknowledged direct messages, not broadcasts", () => {
  const { main, open } = fixture()
  const worker = open("Owner")
  main.post("@Owner before parking")
  worker.join(1, timers, () => {}, 1)
  worker.acknowledge([2])
  cleanup.pop()!()
  main.post("@all team")
  main.post("@Owner correction")
  for (const acknowledged of [false, true]) {
    const restored = open("Owner")
    const received: number[] = []
    restored.join(restored.openRun()!, timers, (_, ids) => received.push(...ids!))
    expect(received).toEqual([4])
    if (acknowledged) restored.acknowledge(received)
    cleanup.pop()!()
  }
  const again = open("Owner")
  again.join(1, timers, () => { throw new Error("duplicate delivery") })
  expect(again.read({ mentions: true, since: 0 })).toContain("correction")
})

test("archived reads preserve membership; waits skip delivered posts but retain earlier handoffs", async () => {
  const { main, open } = fixture()
  main.post("@Owner old")
  main.post("second", { start: true })
  main.join(2, timers, () => {})
  main.dispatch("new")
  main.post("@Owner early")
  main.dispatch("new")
  const worker = open("Owner")
  const invite = worker.invitation("new")!
  worker.join(invite.run, timers, () => {}, invite.after)
  expect(worker.read({ mentions: true, run: 1 })).toContain("old")
  main.post("@Owner inline")
  worker.acknowledge([3])
  expect(await worker.wait({ seconds: 1 })).toMatch(/^#2 .*early$/)
  const wait = worker.wait({ seconds: 2 })
  main.post("@Owner correction")
  expect(await wait).toMatch(/^#4 .*correction$/)
  expect(worker.post("done").run).toBe(2)
  expect(worker.read()).not.toContain("early")
  const next = worker.wait({ until: "any", seconds: 2 })
  main.post("public note")
  expect(await next).toMatch(/^#6 .*public note$/)
  main.post("end", { finish: true })
  expect(worker.invitation("new")).toBeNull()
  expect(() => worker.post("late")).toThrow("closed")
})

test("closure ends both kinds of pending wait without consuming the final post", async () => {
  const { main, open } = fixture()
  const owner = open("Owner")
  const peer = open("Peer")
  owner.join(1, timers, () => {}, 1)
  peer.join(1, timers, () => {}, 1)
  const mentions = owner.wait({ seconds: 2 })
  const anyPost = peer.wait({ until: "any", seconds: 2 })
  main.post("@Owner finished", { finish: true })
  expect(await mentions).toBe("Board closed.")
  expect(await anyPost).toBe("Board closed.")
  expect(await owner.wait()).toBe("Board closed.")
  expect(peer.read()).toContain("@Owner finished")
})

test("aborting a wait leaves the board open", async () => {
  const { main } = fixture()
  const controller = new AbortController()
  const waiting = main.wait({ seconds: 2, signal: controller.signal })
  controller.abort()
  expect(await waiting).toBe("Board wait cancelled.")
  expect(main.openRun()).toBe(1)
})

test("a failed signal reports the committed post and still wakes other recipients", async () => {
  const { main, open } = fixture()
  const broken = open("Broken")
  const peer = open("Peer")
  broken.join(1, timers, () => {}, 1)
  peer.join(1, timers, () => {}, 1)
  const signal = `${main.signalFile}.broken`
  rmSync(signal)
  mkdirSync(signal)
  const waiting = peer.wait({ seconds: 2 })
  const post = main.post("@Broken @Peer shared")
  expect(post.warning).toContain("Do not repost")
  expect(post.warning).toContain("Broken")
  expect(await waiting).toContain(`#${post.id} `)
  expect(broken.read({ mentions: true })).toMatch(/^#2 .*shared$/)
  expect(broken.read()).toBe("")
  expect(broken.read({ since: 0 })).toContain("shared")
})

test("a write during notification delivery belongs to the next batch only", async () => {
  const { main, open } = fixture()
  const owner = open("Owner")
  const peer = open("Peer")
  peer.join(1, timers, () => {})
  const batches: number[][] = []
  const done = Promise.withResolvers<void>()
  owner.join(1, timers, (_, ids) => {
    batches.push(ids!)
    if (batches.length === 1) peer.post("@Owner next")
    else done.resolve()
  }, 1)
  main.post("@Owner first")
  peer.post("@Owner second")
  await done.promise
  expect(batches).toEqual([[2, 3], [4]])
})

test("restored monitors track pending workers, not finished owners", () => {
  const { main, open } = fixture()
  const worker = open("Owner")
  main.dispatch("batch")
  worker.join(1, timers, () => {}, 1)
  const restored = open("Main")
  restored.join(restored.openRun()!, timers, () => {})
  const handlers = new Map<string, (event: unknown) => void>()
  const due = new Set<() => void>()
  const monitor = monitorSwarm(restored, {
    setTimeout(fn: () => void) { due.add(fn); return fn },
    clearTimer(fn: () => void) { due.delete(fn) },
  }, {
    on(name, handler) { handlers.set(name, handler); return () => handlers.delete(name) },
  }, () => {})
  for (const fire of due) fire()
  expect(main.read()).toContain("[Monitor]")
  handlers.get("task:subagent:lifecycle")!({ parentToolCallId: "batch", id: "Owner", status: "failed" })
  expect(due.size).toBe(0)
  monitor.stop()
})

test("enrollment, interrupted delivery and final settlement use native events", () => {
  const dir = mkdtempSync(join(tmpdir(), "swarm-hooks-"))
  cleanup.push(() => rmSync(dir, { recursive: true }))
  function session(id: string, call = "batch") {
    const hooks = new Map<string, Function>()
    const inbox: object[] = []
    const ctx = {
      ...timers, agent: { id, kind: id === "Main" ? "main" : "sub" },
      localProtocolOptions: { getArtifactsDir: () => dir, getSessionId: () => "test" },
      sessionManager: { getEntries: () => [{ type: "session_init", parentToolCallId: call }] },
    }
    const schema: object = new Proxy(() => schema, { get: () => schema })
    swarm({
      zod: schema, on: (name: string, handler: Function) => hooks.set(name, handler),
      events: { on: () => () => {} }, registerCommand() {}, registerShortcut() {}, registerTool() {},
      sendMessage: (message: object) => inbox.push({ role: "custom", ...message }),
    } as unknown as Parameters<typeof swarm>[0])
    const emit = (name: string, data: object = {}) => hooks.get(name)?.(data, ctx)
    cleanup.push(() => emit("session_shutdown"))
    return { emit, inbox }
  }
  const main = session("Main")
  main.emit("message_start", { message: { role: "custom", customType: "skill-prompt", details: { name: "swarm", args: "goal" } } })
  const path = join(dir, "local/swarm.sqlite")
  const db = new Database(path, { readonly: true })
  cleanup.push(() => db.close())
  const board = new Board(path, "Main")
  cleanup.push(() => board.close())
  board.join(1, timers, () => {})
  main.emit("before_subagent_spawn", { parentToolCallId: "batch" })
  board.post("@Owner early")
  const other = session("Other", "unrelated")
  other.emit("before_agent_start", { prompt: "other" })
  expect(db.query("SELECT actor FROM members").all()).toEqual([])
  const owner = session("Owner")
  owner.emit("before_agent_start", { prompt: "assignment" })
  expect(owner.inbox).toHaveLength(1)
  const [mention] = owner.inbox
  owner.emit("context", { messages: [{ ...mention, details: { run: 99, ids: [2] } }] })
  owner.emit("assistant_message", { message: { stopReason: "stop" } })
  expect(db.query("SELECT id FROM delivered").all()).toEqual([])
  owner.emit("context", { messages: owner.inbox })
  owner.emit("assistant_message", { message: { stopReason: "aborted" } })
  expect(db.query("SELECT id FROM delivered").all()).toEqual([])
  owner.emit("context", { messages: [{ ...mention, content: "reformatted" }] })
  owner.emit("assistant_message", { message: { stopReason: "stop" } })
  expect(db.query("SELECT id FROM delivered").all()).toEqual([{ id: 2 }])
  const messages = [{ role: "assistant", stopReason: "stop" }]
  main.emit("session_stop", { signal: new AbortController().signal, last_assistant_message: messages[0] })
  main.emit("agent_end", { messages, willContinue: true })
  expect(board.openRun()).toBe(1)
  main.emit("agent_end", { messages })
  expect(board.openRun()).toBeUndefined()
})
