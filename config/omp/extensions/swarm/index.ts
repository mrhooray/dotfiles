import { mkdirSync, readFileSync, watch } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent"
import { truncate, wrap } from "@oh-my-pi/pi-tui/text/width"
import { Board, format } from "./board"

export default function (pi: ExtensionAPI) {
  // Each worker has its own extension instance, including isolated workers.
  let member: Board | undefined
  function leave() {
    member?.close()
    member = undefined
  }
  pi.on("session_switch", leave)
  pi.on("session_branch", leave)
  pi.on("session_shutdown", leave)

  function session(ctx: ExtensionContext) {
    const file = boardPath(ctx)
    if (member?.file !== file || member.actor !== ctx.agent.id) {
      leave()
      member = new Board(file, ctx.agent.id)
    }
    return member
  }

  function notify(content: string) {
    pi.sendMessage({ customType: "swarm-mention", content, display: true }, { deliverAs: "aside" })
  }

  pi.registerCommand("swarm", {
    description: "Start a swarm, or /swarm board [number] to follow a run",
    async handler(args, ctx) {
      const goal = args.trim()
      const view = /^board(?:\s+(\d+))?$/.exec(goal)
      if (view) return showBoard(ctx, Number(view[1] ?? 0))
      if (!goal) return ctx.ui.notify("Usage: /swarm <goal> or /swarm board [number]", "info")
      if (!ctx.skills.some(s => s.name === "swarm")) throw new Error("Swarm skill not installed")
      if (!ctx.isIdle()) return ctx.ui.notify("Finish the current turn before starting another swarm.", "warning")
      const board = session(ctx)
      const { run } = board.post(goal, true)
      board.join(run, notify)
      await pi.sendUserMessage(`/swarm ${goal}`)
    },
  })
  pi.registerShortcut("alt+s", { description: "Open swarm board", handler: ctx => showBoard(ctx) })
  pi.on("before_agent_start", (event, ctx) => {
    if (ctx.agent.kind !== "main" || !event.prompt.startsWith("/swarm ")) return
    const skill = ctx.skills.find(s => s.name === "swarm")
    if (!skill) return
    const instructions = readFileSync(skill.filePath, "utf8").replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, "")
    const content = `${instructions}\nBoard ${session(ctx).run} is already open for this goal. Do not start another.`
    return { message: { customType: "swarm-instructions", content, display: false } }
  })

  const z = pi.zod
  const boardId = z.number().int().positive().optional()
  pi.registerTool({
    name: "swarm_post",
    label: "Swarm post",
    description: `Publish on your joined board. @Name, @Main or @all notifies live members. No mention = public note. Only Main can start a new board. Shell: swarm_post -j '{"message":"@Name handoff"}'`,
    parameters: z.object({ message: z.string().trim().min(1).max(2000), start: z.boolean().optional() }),
    async execute(_id, { message, start }, _signal, _update, ctx) {
      if (start && ctx.agent.kind !== "main") throw new Error("Only Main can start a swarm")
      const board = session(ctx)
      const { run, id } = board.post(message, start)
      if (start) board.join(run, notify)
      return result(`Board ${run} · posted #${id} publicly`)
    },
  })
  pi.registerTool({
    name: "swarm_read",
    label: "Read swarm board",
    description: "Join board by number and read up to 20 unread posts. mentions filters to @you and @all. since=N replays after #N without moving your cursor.",
    parameters: z.object({ board: boardId, since: z.number().int().nonnegative().optional(), mentions: z.boolean().optional() }),
    async execute(_id, params, _signal, _update, ctx) {
      const board = session(ctx)
      const run = params.board ?? (board.run || (ctx.agent.kind === "main" ? board.latest() : 0))
      if (!run) throw new Error("Supply the board number from your assignment")
      board.join(run, notify)
      return result(`Board ${run}\n${board.read(!!params.mentions, params.since) || "No matching posts."}`)
    },
  })
  pi.registerTool({
    name: "swarm_wait",
    label: "Wait for swarm",
    description: "On your joined board, wait for unread mentions (default) or any peer post. Returns posts and advances the corresponding cursor.",
    parameters: z.object({ until: z.enum(["mentioned", "any"]).optional(), seconds: z.number().int().min(1).max(120).optional() }),
    async execute(_id, { until, seconds }, signal, _update, ctx) {
      const board = session(ctx)
      if (!board.run) throw new Error("Join a board with swarm_read first")
      return result(await board.wait(until !== "any", seconds ?? 30, signal))
    },
  })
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
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  return join(dir, "swarm.sqlite")
}

async function showBoard(ctx: ExtensionContext, selection = 0) {
  const board = new Board(boardPath(ctx), ctx.agent.id)
  try {
    const run = selection || board.latest()
    if (!run || !board.history(run, 0, 1).length) return ctx.ui.notify("No such board. Start with /swarm <goal>.", "info")
    await ctx.ui.custom<void>((ui, theme, _keys, done) => {
      const posts: string[] = []
      let top: number | undefined
      let last = 0
      function refresh() {
        const next = board.history(run, posts.length)
        if (!next.length) return
        for (const post of next) posts.push(format(post))
        ui.requestRender()
      }
      const watcher = watch(board.signalFile, refresh)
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
          const rows = posts.flatMap(post => wrap(post, width))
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
