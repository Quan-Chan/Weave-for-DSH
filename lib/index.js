/**
 * weave-for-dsh — Host half of the fixed Weave user plugin.
 *
 * Registers the model-facing `weave` tool that directly drives the Weave
 * node-graph editor embedded in the harness page: the tool evaluates a
 * JavaScript snippet inside the page's embedded app and returns the
 * JSON-serialized result. It also registers the `/weave` generic Connection
 * RPC channel over which the browser half pulls pending commands and posts
 * results back, and serves the single-file Weave app from
 * `assets/Weave.html` at `/weave/app` so the client half can embed it
 * same-origin (which keeps `contentWindow.App` reachable).
 *
 * Fixed plugin row (composed via the web profile's cordis.patch.yml), not a
 * dynamic package.
 */

import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'

/** Cordis plugin name. */
export const name = 'weave'

/** Required services: the model tool registry, the Host Connection transport, and the webserver. */
export const inject = ['tools', 'connection', 'webServer']

/** Where the single-file app is served from (exact route, same origin as the GUI). */
const APP_ROUTE = '/weave/app'

/** Generic Connection RPC channel owned by this plugin (client pulls tasks, posts results). */
const CHANNEL = '/weave'

/** How long a `take` long-poll holds before answering null. */
const TAKE_HOLD_MS = 20_000

/** Default budget for one page execution when the model does not set timeoutMs. */
const DEFAULT_TIMEOUT_MS = 60_000

/**
 * Read the bundled SKILL.md and split it into a runtime skill registration:
 * frontmatter supplies `name`/`description`, the remainder is `content`.
 */
function loadBundledSkill() {
  const raw = readFileSync(new URL('../skills/weave/SKILL.md', import.meta.url), 'utf8')
  const front = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(raw)
  const meta = new Map()
  if (front) {
    for (const line of front[1].split(/\r?\n/)) {
      const pair = /^([A-Za-z0-9_-]+):\s*(.+)$/.exec(line)
      if (pair) meta.set(pair[1], pair[2].trim())
    }
  }
  return {
    name: meta.get('name'),
    description: meta.get('description'),
    content: raw.slice(front ? front[0].length : 0).replace(/^\r?\n+/, ''),
  }
}

/**
 * The application root Context. Cordis 4.1+ exposes it only as
 * `ctx[Context.root]` (the 4.0 line has no `Context.root` symbol and instead
 * had `ctx.root`). Reading `ctx.root` on 4.1+ throws, so only touch it when
 * the symbol lookup found nothing.
 */
function rootContext(ctx) {
  const viaSymbol = Context.root === undefined ? undefined : ctx[Context.root]
  return viaSymbol ?? ctx.root
}

/** Apply: register the AI tool, the command channel, and the app route. */
export function apply(ctx) {
  // The single-file editor, read once. The client iframe renders it inline in
  // the harness page (same origin), so the parent can reach contentWindow.App
  // directly — no postMessage bridge, no backend service.
  let appHtml
  try {
    appHtml = readFileSync(new URL('../assets/Weave.html', import.meta.url), 'utf8')
  } catch (error) {
    ctx.logger.warn(`weave: failed to read assets/Weave.html — the page cannot be served: ${String(error)}`)
    appHtml = '<!doctype html><html><body><p>Weave app asset missing.</p></body></html>'
  }

  ctx.effect(
    () => ctx.webServer.register({
      kind: 'exact',
      path: APP_ROUTE,
      handler: (_req, res) => {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
        res.end(appHtml)
      },
    }),
    'weave: app route',
  )

  /** Pending tool executions by commandId: { resolve, reject, timer }. */
  const pending = new Map()
  /** Commands waiting to be pulled by the page: { commandId, code, timeoutMs }. */
  const queue = []
  /** Resolvers of in-flight `take` long-polls. */
  const waiters = new Set()

  /** Hand a queued command to the oldest `take` waiter, if any. */
  const settleWaiters = () => {
    while (waiters.size > 0 && queue.length > 0) {
      const resolve = waiters.values().next().value
      waiters.delete(resolve)
      resolve({ ok: true, value: queue.shift() })
    }
  }

  // The harness discovers skills only from filesystem roots, never from
  // installed plugin packages, so the bundled AI-teaching skill is registered
  // here as a runtime skill. The skills service is optional: compositions
  // without the skill capability simply skip it.
  const skills = ctx.get('skills')
  if (skills === undefined) {
    ctx.logger.warn('weave: no skills service on this composition — bundled skill not registered')
  } else {
    const skill = loadBundledSkill()
    if (!skill.name || !skill.description || !skill.content.trim()) {
      ctx.logger.warn('weave: skills/weave/SKILL.md lacks frontmatter name/description or a body — skill not registered')
    } else {
      ctx.effect(() => skills.register({
        name: skill.name,
        description: skill.description,
        // The registry materializes only invocation/provider defaults; every
        // loaded definition must carry a string source itself.
        source: 'plugin',
        content: skill.content,
      }), 'weave: bundled skill')
    }
  }

  ctx.effect(() => {
    // `rpc.handle()` publishes the channel's HTTP route through
    // `owner.webServer`, where `owner` is whichever Context read `.rpc`. In
    // dsh-client-connection 0.2.0-rc.2 that Context cannot resolve
    // `webServer` from a plugin fiber — the read throws "cannot get property
    // webServer without inject" even on a fiber that injects it — so the call
    // has to go through the root Context (`ctx[Context.root]` since Cordis
    // 4.1; the helper above also keeps the older `ctx.root` spelling working).
    // The disposer below is what removes the route again, since it is now
    // owned by root rather than by us.
    const dispose = rootContext(ctx).connection.rpc.handle(CHANNEL, async (endpoint, payload, signal) => {
      if (endpoint === 'take') {
        if (queue.length > 0) return { ok: true, value: queue.shift() }
        return await new Promise((resolve) => {
          const wrap = (value) => {
            clearTimeout(timer)
            waiters.delete(wrap)
            resolve(value)
          }
          const timer = setTimeout(() => wrap({ ok: true, value: null }), TAKE_HOLD_MS)
          signal?.addEventListener('abort', () => wrap({ ok: true, value: null }), { once: true })
          waiters.add(wrap)
          settleWaiters()
        })
      }
      if (endpoint === 'submit') {
        const body = payload
        const commandId = body?.commandId
        const entry = commandId === undefined ? undefined : pending.get(commandId)
        if (entry === undefined) return { ok: true, value: { accepted: false } }
        pending.delete(commandId)
        clearTimeout(entry.timer)
        if (body?.ok === true) entry.resolve({ ok: true, value: body.value })
        else entry.reject(new Error(body?.error ?? 'weave: page evaluation failed'))
        return { ok: true, value: { accepted: true } }
      }
      return { ok: false, error: { code: 'internal', message: `unknown weave endpoint: ${String(endpoint)}`, details: {} } }
    })
    return () => { void dispose?.() }
  }, 'weave: command channel')

  ctx.tools.register(defineTool({
    name: 'weave',
    description:
      '此工具可以在内联 Weave 画布编辑器内直接运行一段 JavaScript 表达式，并返回 JSON 结果。'
      + '编辑器有节点图与时序图两种画布模式（weave.getMode()/setMode() 查看与切换），'
      + '可以做到添加 / 删除节点与连线或时序消息、修改节点属性、整体读写画布、查看当前图内容、导出 PNG 等。'
      + '画布以网格定位：1 格 = 20px。生成节点按格规划跨度：横向 15 格（300px）、纵向 10 格（200px）为相邻节点间隔；'
      + 'weave.addNode 的 x/y/w/h 是像素值，传格数前先乘 20（如横向隔 15 格填 x: 300）。'
      + '若要调用，请先加载 weave Skills 来了解接口信息。',
    parameters: {
      code: {
        type: 'string',
        required: true,
        description:
          'One JavaScript expression evaluated inside the embedded Weave editor page (not in this host). '
          + 'Globals in scope: App, Weave, and weave (the bridge above). It may be async and return anything '
          + 'JSON-serializable. The editor has two canvas modes (node graph / sequence diagram); '
          + 'weave.getMode()/setMode() read and switch them. Spacing is planned in grid units '
          + '(1 grid = 20px; horizontal 15 grids = 300px, vertical 10 grids = 200px); '
          + 'addNode/addRegion take pixel values, multiply grids by 20. '
          + 'Example: `weave.addNode({label:"需求分析", color:"blue", x:0, y:0})`.',
      },
      timeoutMs: {
        type: 'integer',
        description: 'Optional maximum milliseconds to wait for the page to finish executing (default 60000).',
      },
    },
    output: {
      schema: { type: 'json' },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
    },
    execute(args, exec) {
      const commandId = randomUUID()
      const timeoutMs = args.timeoutMs ?? DEFAULT_TIMEOUT_MS
      return new Promise((resolve, reject) => {
        const entry = {
          timer: setTimeout(() => {
            pending.delete(commandId)
            reject(new Error('weave: timed out waiting for the editor page to answer'))
          }, timeoutMs),
          resolve,
          reject,
        }
        pending.set(commandId, entry)
        queue.push({ commandId, code: args.code, timeoutMs })
        settleWaiters()
        exec.signal?.addEventListener('abort', () => {
          const at = queue.findIndex((command) => command.commandId === commandId)
          if (at !== -1) queue.splice(at, 1)
          const got = pending.get(commandId)
          if (got !== undefined) {
            pending.delete(commandId)
            clearTimeout(got.timer)
            got.reject(new Error('weave: aborted before the page answered'))
          }
        }, { once: true })
      })
    },
    presentCall: (callArgs) => ({
      card: 'generic',
      title: 'Run JS in Weave editor',
      kind: 'other',
      rawInput: callArgs,
    }),
  }))
}
