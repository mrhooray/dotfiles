import { existsSync, mkdirSync, readFileSync, watch } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent"
import { Board, format } from "./board"

export default function (pi: ExtensionAPI) {
  // Each worker has its own extension instance, including isolated workers.
  let member: Board | undefined
  let monitor: SwarmMonitor | undefined
  const pending = new Set<number>()
  const inContext: number[] = []
  function stop() {
    monitor?.stop()
    monitor = undefined
    pending.clear()
    inContext.length = 0
  }
  function leave() {
    stop()
    member?.close()
    member = undefined
  }
  function switchSession(_event: unknown, ctx: ExtensionContext) {
    leave()
    if (ctx.agent.kind === "main") restore(ctx)
  }
  pi.on("session_start", switchSession)
  pi.on("session_switch", switchSession)
  pi.on("session_branch", switchSession)
  pi.on("session_shutdown", leave)
  pi.on("turn_start", () => {
    if (member) member.idle = false
  })
  pi.on("agent_end", (event, ctx) => {
    if (!member || event.willContinue || event.awaitingAsyncWork) return
    if (member.actor !== "Main") {
      member.idle = true
      return
    }
    const last = event.messages.at(-1)
    if (!monitor || last?.role !== "assistant" || last.stopReason !== "stop") return
    const { warning } = member.post("Coordinator finished. Board closed.", { finish: true })
    stop()
    if (warning) ctx.ui.notify(warning, "warning")
  })

  function session(ctx: ExtensionContext) {
    const file = boardPath(ctx)
    if (member?.file !== file || member.actor !== ctx.agent.id) {
      leave()
      mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
      member = new Board(file, ctx.agent.id)
    }
    return member
  }

  function notify(content: string, ids?: number[]) {
    if (ids) for (const id of ids) pending.add(id)
    const details = ids && { run: member?.run, ids }
    pi.sendMessage({ customType: "swarm-mention", content, details, display: true }, { deliverAs: "aside" })
  }

  // Queuing an aside isn't delivery: an interrupt can prevent the model seeing it.
  pi.on("context", event => {
    if (!pending.size) return
    inContext.length = 0
    for (const m of event.messages) {
      if (m.role !== "custom" || m.customType !== "swarm-mention") continue
      const details = m.details as { run: number; ids: number[] } | undefined
      if (!details || details.run !== member?.run) continue
      for (const id of details.ids) if (pending.has(id)) inContext.push(id)
    }
  })
  pi.on("assistant_message", event => {
    if (!inContext.length || event.message.stopReason === "aborted" || event.message.stopReason === "error") return
    member?.acknowledge(inContext)
    for (const id of inContext) pending.delete(id)
    inContext.length = 0
  })

  function start(ctx: ExtensionContext, goal: string) {
    stop()
    const board = session(ctx)
    const { run, warning } = board.post(goal, { start: true })
    if (warning) ctx.ui.notify(warning, "warning")
    board.join(run, ctx, notify)
    monitor = monitorSwarm(board, ctx, pi.events, notify)
  }

  function restore(ctx: ExtensionContext) {
    if (!existsSync(boardPath(ctx))) return
    const board = session(ctx)
    const run = board.openRun()
    if (!run) return leave()
    board.join(run, ctx, notify)
    if (ctx.agent.kind === "main") monitor = monitorSwarm(board, ctx, pi.events, notify)
  }
  pi.on("message_start", ({ message }, ctx) => {
    if (ctx.agent.kind !== "main" || message.role !== "custom" || message.customType !== "skill-prompt") return
    const details = message.details as { name?: string; args?: string } | undefined
    if (details?.name === "swarm") start(ctx, details.args || "Swarm")
  })

  // Bind only native tasks launched during this run, not every agent in the session.
  pi.on("before_subagent_spawn", (event, ctx) => {
    const id = event.parentToolCallId
    if (ctx.agent.kind === "main" && id) monitor?.dispatch(id)
  })

  pi.registerCommand("swarm", {
    description: "Start a swarm, or /swarm board [number] to follow a run",
    async handler(args, ctx) {
      const goal = args.trim()
      const view = /^board(?:\s+(\d+))?$/.exec(goal)
      if (view) return showBoard(ctx, Number(view[1] ?? 0))
      if (!goal) return ctx.ui.notify("Usage: /swarm <goal> or /swarm board [number]", "info")
      if (!ctx.skills.some(s => s.name === "swarm")) throw new Error("Swarm skill not installed")
      if (!ctx.isIdle()) return ctx.ui.notify("Finish the current turn before starting another swarm.", "warning")
      start(ctx, goal)
      await pi.sendUserMessage(`/swarm ${goal}`)
    },
  })
  pi.registerShortcut("alt+s", { description: "Open swarm board", handler: ctx => showBoard(ctx) })
  pi.on("before_agent_start", (event, ctx) => {
    const protocol = `Already joined the swarm. Use swarm_post -j '{"message":"@Name handoff"}' for public coordination; bare names for references. Respond directly to inline peer reports. Use swarm_wait only when blocked. Post concise evidence and return; on wake address feedback, check and reply.`
    if (ctx.agent.kind === "sub") {
      if (event.reason === "revive") {
        restore(ctx)
        return
      }
      if (member?.run || !existsSync(boardPath(ctx))) return
      const init = ctx.sessionManager.getEntries().find(entry => entry.type === "session_init")
      if (!init?.parentToolCallId) return
      const board = session(ctx)
      const invite = board.invitation(init.parentToolCallId)
      if (!invite) return leave()
      board.join(invite.run, ctx, notify, invite.after)
      return { message: { customType: "swarm-instructions", content: protocol, display: false } }
    }
    if (!event.prompt.startsWith("/swarm ")) return
    const skill = ctx.skills.find(s => s.name === "swarm")
    if (!skill) return
    const instructions = readFileSync(skill.filePath, "utf8").replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, "")
    if (!monitor) start(ctx, event.prompt.slice(7))
    const content = `${instructions}\n${protocol} Workers join automatically. Post the verdict; the board closes when your final response settles.`
    return { message: { customType: "swarm-instructions", content, display: false } }
  })

  const z = pi.zod
  const boardId = z.number().int().positive().optional()
  pi.registerTool({
    name: "swarm_post",
    label: "Swarm post",
    description: `Publish on your joined board. @Name, @Main or @all notifies live members. Shell: swarm_post -j '{"message":"@Name handoff"}'`,
    parameters: z.object({ message: z.string().trim().min(1).max(2000) }),
    async execute(_id, { message }, _signal, _update, ctx) {
      const { run, id, warning } = session(ctx).post(message)
      return result(`Board ${run} · posted #${id} publicly${warning ? `\n${warning}` : ""}`)
    },
  })
  pi.registerTool({
    name: "swarm_read",
    label: "Read swarm board",
    description: "Read up to 20 unread posts. mentions filters to @you and @all. since=N replays after #N. Reading another board never changes membership.",
    parameters: z.object({
      board: boardId,
      since: z.number().int().nonnegative().optional(),
      mentions: z.boolean().optional(),
    }),
    async execute(_id, params, _signal, _update, ctx) {
      const board = session(ctx)
      const run = params.board ?? (board.run || (ctx.agent.kind === "main" ? board.latest() : 0))
      if (!run || run > board.latest()) throw new Error("No such swarm board")
      const text = board.read({ mentions: params.mentions, since: params.since, run })
      return result(`Board ${run}\n${text || "No matching posts."}`)
    },
  })
  pi.registerTool({
    name: "swarm_wait",
    label: "Wait for swarm",
    description: "On your joined board, wait for unread mentions (default) or any peer post. Returns posts and advances the corresponding cursor.",
    parameters: z.object({ until: z.enum(["mentioned", "any"]).optional(), seconds: z.number().int().min(1).max(120).optional() }),
    async execute(_id, { until, seconds }, signal, _update, ctx) {
      const board = session(ctx)
      if (!board.run) throw new Error("Not enrolled in an active swarm")
      return result(await board.wait({ until, seconds, signal }))
    },
  })
}

interface SwarmMonitor {
  dispatch(id: string): void
  stop(): void
}

export function monitorSwarm(
  board: Board,
  ctx: Pick<ExtensionContext, "setTimeout" | "clearTimer">,
  events: Pick<ExtensionAPI["events"], "on">,
  notify: (text: string) => void,
): SwarmMonitor {
  const { calls, running } = board.participants()
  let cancel: (() => void) | undefined
  function reset() {
    cancel?.()
    if (!running.size) return
    const timer = ctx.setTimeout(() => {
      if (board.openRun() !== board.run) return
      const note = "[Monitor] No worker progress for 90 seconds. Check Agent Hub for blockers."
      board.post(note)
      notify(note)
    }, 90_000)
    cancel = () => ctx.clearTimer(timer)
  }
  const belongs = (frame: object) => "parentToolCallId" in frame
    && typeof frame.parentToolCallId === "string" && calls.has(frame.parentToolCallId)
  const progress = events.on("task:subagent:progress", frame => {
    if (frame && typeof frame === "object" && belongs(frame)) reset()
  })
  const lifecycle = events.on("task:subagent:lifecycle", frame => {
    if (!frame || typeof frame !== "object" || !("id" in frame) || typeof frame.id !== "string" || !("status" in frame)) return
    if (!belongs(frame) && !running.has(frame.id)) return
    if (frame.status === "started") running.add(frame.id)
    else {
      running.delete(frame.id)
      board.markIdle(frame.id)
    }
    reset()
  })
  reset()
  return {
    dispatch(id) {
      if (calls.has(id)) return
      board.dispatch(id)
      calls.add(id)
    },
    stop() {
      cancel?.()
      progress()
      lifecycle()
    },
  }
}

function result(text: string) {
  return { content: [{ type: "text" as const, text }], details: {} }
}

// local:// is shared by the session's workers, including isolated checkouts.
function boardPath(ctx: ExtensionContext) {
  const local = ctx.localProtocolOptions
  const artifacts = local?.getArtifactsDir?.()
  const id = local?.getSessionId?.() ?? ctx.sessionManager.getSessionId()
  const dir = artifacts ? join(artifacts, "local") : join(tmpdir(), "omp-local", id.replace(/[^a-zA-Z0-9_.-]/g, "_"))
  return join(dir, "swarm.sqlite")
}

async function showBoard(ctx: ExtensionContext, selection = 0) {
  // Only the omp host provides the TUI module, not standalone Bun.
  const { truncate, wrap } = await import("@oh-my-pi/pi-tui/text/width")
  const file = boardPath(ctx)
  if (!existsSync(file)) return ctx.ui.notify("No boards yet. Start with /swarm <goal>.", "info")
  const board = new Board(file, ctx.agent.id)
  try {
    const run = selection || board.latest()
    if (!run || !board.history(run, 0, 1).length) return ctx.ui.notify("No such board. Start with /swarm <goal>.", "info")
    await ctx.ui.custom<void>((ui, theme, _keys, done) => {
      const posts: string[] = []
      const rows: string[] = []
      let wrapped = 0
      let lastWidth = 0
      let top: number | undefined
      let last = 0
      function refresh() {
        const next = board.history(run, posts.length)
        if (!next.length) return
        for (const post of next) posts.push(format(post))
        ui.requestRender()
      }
      const watcher = watch(board.signalFile, () => {
        try {
          refresh()
        } catch (error) {
          watcher.close()
          ctx.ui.notify(`Swarm updates stopped: ${error}`, "error")
        }
      })
      refresh()
      return {
        dispose() { watcher.close() },
        handleInput(key) {
          if (["q", "\x1b", "\x03", "\x1bs"].includes(key)) return done()
          if (key === "k" || key === "\x1b[A") top = Math.max(0, (top ?? last) - 1)
          if (key === "j" || key === "\x1b[B") top = Math.min(last, (top ?? last) + 1)
          if (key === "g") top = 0
          if (key === "G") top = undefined
          if (key === " ") top = top === undefined ? last : undefined
          ui.requestRender()
        },
        render(width) {
          const height = Math.max(1, ui.size().rows - 4)
          if (width !== lastWidth) {
            rows.length = 0
            wrapped = 0
            lastWidth = width
          }
          while (wrapped < posts.length) rows.push(...wrap(posts[wrapped++], width))
          last = Math.max(0, rows.length - height)
          const start = Math.min(top ?? last, last)
          const header = `Swarm board ${run} · ${posts.length} posts · UTC · ${top === undefined ? "Live" : "Paused"}`
          return [
            theme.fg("accent", truncate(header, width)),
            ...rows.slice(start, start + height),
            theme.fg("muted", truncate("j/k scroll · g first · G latest · Space follow · q close", width)),
          ]
        },
      }
    }, { overlay: true, fullscreen: true })
  } finally {
    board.close()
  }
}
