/**
 * hands.ts — Phase 0 spike: headless sidecar for SST OpenCode.
 *
 * Proves the decapitation seam with ONE read-only tool (glob). Zero edits
 * to upstream files. Imports nothing from src/provider/, src/session/,
 * src/cli/cmd/tui/, or src/server/.
 *
 * Two documented compromises (Phase 0 only):
 * - Agent.Service is imported from ../agent/agent ONLY for its Service tag,
 *   so a minimal stub can be provided. That module transitively imports the
 *   provider/auth/config modules at load time, but none of their code ever
 *   runs: the real Agent layer (and Provider) is never provided. A future
 *   refinement could extract the Agent tag into a lighter module.
 * - Instruction.Service (./session/instruction) and Format.Service (./format) are imported ONLY for their
 *   Service tags (ReadTool and EditTool require them); stubs are provided, the real layers are never built.
 * - InstanceContext.project is a minimal cast stub. GlobTool only reads
 *   directory/worktree from the instance context, so the project record is
 *   never inspected at runtime.
 *
 * State isolation: v1.19.5 does not read OPENCODE_DATA_DIR. Isolation is via
 * HOME / XDG_* env vars (truncation writes go under $XDG_DATA_HOME/opencode
 * or $HOME/.local/share/opencode). Run with an isolated HOME.
 *
 * Usage:
 *   bun run packages/opencode/src/hands.ts list --cwd /target/dir
 *   bun run packages/opencode/src/hands.ts call glob --cwd /target/dir --timeout 10000 --args '{"pattern":"**\/*.ts"}'
 *
 * stdout carries ONLY the JSON result (list array, or call envelope).
 * All logs are suppressed (minimum log level pinned to "None") so stdout
 * stays JSON-only.
 */

import path from "path"
import fs from "fs"
import { createHash, randomBytes } from "crypto"
import { StringDecoder } from "string_decoder"
import net from "net"
import dns from "dns"
import http from "http"
import https from "https"
import zlib from "zlib"
import { spawn } from "child_process"
import { HttpClient, HttpClientError, HttpClientResponse } from "effect/unstable/http"
import { Cause, Duration, Effect, Exit, Layer, ManagedRuntime, References, Schema } from "effect"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { AppNodeBuilderV1 } from "@/effect/app-node-builder-v1"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { Ripgrep } from "@opencode-ai/core/ripgrep"
import { PermissionV1 } from "@opencode-ai/core/v1/permission"
import { InstanceRef } from "@/effect/instance-ref"
import type { InstanceContext } from "@/project/instance-context"
import * as Truncate from "./tool/truncate"
import { Agent } from "./agent/agent"
import { GlobTool } from "./tool/glob"
import { GrepTool } from "./tool/grep"
import { WriteTool } from "./tool/write"
import { ApplyPatchTool } from "./tool/apply_patch"
import { Patch } from "./patch"
import { ReadTool } from "./tool/read"
import { EditTool } from "./tool/edit"
import { TodoWriteTool } from "./tool/todo"
import { InvalidTool } from "./tool/invalid"
import { WebFetchTool } from "./tool/webfetch"
import { SkillTool } from "./tool/skill"
import { Todo } from "./session/todo"
import { Skill } from "./skill"
import { ConfigMarkdown } from "@/config/markdown"
import { Format } from "./format"
import { Instruction } from "./session/instruction"
import * as Tool from "./tool/tool"
import { ToolJsonSchema } from "./tool/json-schema"
import { LSP } from "./lsp/lsp"
import * as LSPServer from "./lsp/server"
import { Config } from "@/config/config"
import { EventV2Bridge } from "@/event-v2-bridge"
import { InstanceState } from "@/effect/instance-state"
import { disposeInstance } from "@/effect/instance-registry"
import { MCP } from "./mcp"
import { McpCatalog } from "./mcp/catalog"

// ---------------------------------------------------------------------------
// Minimal Agent stub. Tool.define's wrapper calls agents.get(ctx.agent) and
// passes the result to Truncate.output, which only reads agent.permission
// (to pick the truncation hint). The real Agent layer is never provided —
// it would drag in Config/Auth/Plugin/Skill/Provider. This stub satisfies
// the Agent.Interface with a fail-closed permission set (empty ruleset).
// ---------------------------------------------------------------------------
const agentStub: Agent.Interface = {
  get: (name) =>
    Effect.succeed({
      name,
      mode: "primary",
      permission: [],
      options: {},
    }),
  list: () => Effect.succeed([{ name: "hands", mode: "primary", permission: [], options: {} }]),
  defaultInfo: () => Effect.succeed({ name: "hands", mode: "primary", permission: [], options: {} }),
  defaultAgent: () => Effect.succeed("hands"),
  generate: () => Effect.die(new Error("Agent.generate is not available in hands mode")),
}

// Minimal layer: filesystem + ripgrep + truncation + stubbed agent.
// No provider, session, TUI, or server layers are ever built.
// Logs are silenced by pinning the minimum log level to "None" so stdout
// stays JSON-only (the repo's own observability layer does the same via
// References.MinimumLogLevel).
const HandsLayer = Layer.mergeAll(
  AppNodeBuilderV1.build(LayerNode.group([FSUtil.node, Ripgrep.node, Truncate.node])),
  Layer.succeed(Agent.Service, agentStub),
  Layer.succeed(References.MinimumLogLevel, "None"),
)

// ---------------------------------------------------------------------------
// Phase 1B-2: FileTime (v1.19.5 has no FileTime module, so hands.ts owns it). One table per workspace,
// keyed by sessionID "hands:" + sha256(canonical cwd).slice(0, 12), persistent for the life of the slot.
// A stamp is (mtimeMs, size, sha256 for files up to 16 MB), recorded only for a read that saw a stable
// file, and refreshed after a successful edit. An edit needs a stamp that still matches the file on disk.
// Dropping the slot (eviction, TTL, reset, evict op) drops the table, so a later edit must read first.
// ---------------------------------------------------------------------------
const sessionIdFor = (cwd: string) => "hands:" + createHash("sha256").update(cwd).digest("hex").slice(0, 12)

interface Stamp {
  mtimeMs: number
  size: number
  sha: string | null
}
const fileTimes = new Map<string, Map<string, Stamp>>()
const FILE_TIMES_CAP = 2000
const HASH_CAP_BYTES = 16 * 1024 * 1024
// Counters for the Format stub: proof that the edit path never starts a formatter.
const formatCalls = { init: 0, file: 0 }

function stampOfSync(file: string): Stamp | undefined {
  try {
    const st = fs.statSync(file)
    if (!st.isFile()) return undefined
    const sha = st.size <= HASH_CAP_BYTES ? createHash("sha256").update(fs.readFileSync(file)).digest("hex") : null
    return { mtimeMs: st.mtimeMs, size: st.size, sha }
  } catch {
    return undefined
  }
}
const sameStamp = (a: Stamp, b: Stamp) => a.mtimeMs === b.mtimeMs && a.size === b.size && a.sha === b.sha

function insideDir(dir: string, target: string) {
  const rel = path.relative(dir, target)
  return !(rel === ".." || rel.startsWith(".." + path.sep) || path.isAbsolute(rel))
}

// Canonical path of a file inside the workspace. A missing file resolves through its parent so that
// "not found" and "outside" stay distinguishable. Symlinks that leave the workspace are refused.
function realInside(cwd: string, filePath: unknown, opts: { mustExist: boolean }): string {
  if (typeof filePath !== "string" || filePath.length === 0) throw new HandsError("INVALID_ARGS", "filePath is required")
  const requested = path.isAbsolute(filePath) ? filePath : path.resolve(cwd, filePath)
  let real: string | undefined
  try {
    real = fs.realpathSync(requested)
  } catch {
    real = undefined
  }
  if (real === undefined) {
    let parentReal: string | undefined
    try {
      parentReal = fs.realpathSync(path.dirname(requested))
    } catch {
      parentReal = undefined
    }
    const guess = parentReal ? path.join(parentReal, path.basename(requested)) : requested
    if (!insideDir(cwd, guess)) throw new HandsError("OUTSIDE_WORKSPACE", `file is outside the working directory: ${guess}`)
    if (opts.mustExist) throw new HandsError("FILE_NOT_FOUND", `file not found: ${requested}`)
    return guess
  }
  if (!insideDir(cwd, real)) throw new HandsError("OUTSIDE_WORKSPACE", `file is outside the working directory: ${real}`)
  return real
}

// Canonical path for a file that may not exist yet (write, apply_patch add). The file itself must be a regular
// path (a dangling symlink is refused) and its PARENT directory must already exist: hands never creates
// directories. Symlinks anywhere in the resolved path must stay inside the workspace.
function realInsideNew(cwd: string, filePath: unknown): { real: string; exists: boolean } {
  if (typeof filePath !== "string" || filePath.length === 0) throw new HandsError("INVALID_ARGS", "filePath is required")
  const requested = path.isAbsolute(filePath) ? filePath : path.resolve(cwd, filePath)
  let linkStat: fs.Stats | undefined
  try {
    linkStat = fs.lstatSync(requested)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw new HandsError("WRITE_TARGET_INVALID", `cannot inspect ${requested}: ${(error as Error).message}`)
    }
  }
  if (linkStat) {
    let real: string
    try {
      real = fs.realpathSync(requested)
    } catch {
      throw new HandsError("WRITE_TARGET_INVALID", `${requested} is a dangling or looping symlink`)
    }
    if (!insideDir(cwd, real)) throw new HandsError("OUTSIDE_WORKSPACE", `file is outside the working directory: ${real}`)
    return { real, exists: true }
  }
  let parentReal: string
  try {
    parentReal = fs.realpathSync(path.dirname(requested))
  } catch {
    throw new HandsError("PARENT_NOT_FOUND", `parent directory does not exist (hands does not create directories): ${path.dirname(requested)}`)
  }
  const guess = path.join(parentReal, path.basename(requested))
  if (!insideDir(cwd, guess)) throw new HandsError("OUTSIDE_WORKSPACE", `file is outside the working directory: ${guess}`)
  if (!fs.statSync(parentReal).isDirectory()) throw new HandsError("PARENT_NOT_FOUND", `parent is not a directory: ${parentReal}`)
  return { real: guess, exists: false }
}

function assertFresh(cwd: string, real: string) {
  const recorded = fileTimes.get(sessionIdFor(cwd))?.get(real)
  if (!recorded) throw new HandsError("EDIT_REQUIRES_READ", `read ${real} in this workspace before editing it`)
  const now = stampOfSync(real)
  if (!now || !sameStamp(recorded, now)) {
    throw new HandsError("FILE_MODIFIED_EXTERNALLY", `${real} changed since it was read; read it again before editing`)
  }
}

function recordStamp(cwd: string, real: string, stamp: Stamp) {
  const id = sessionIdFor(cwd)
  let table = fileTimes.get(id)
  if (!table) fileTimes.set(id, (table = new Map()))
  table.delete(real) // re-insert so Map order is least-recently-recorded first
  table.set(real, stamp)
  while (table.size > FILE_TIMES_CAP) {
    const oldest = table.keys().next().value
    if (oldest === undefined) break
    table.delete(oldest)
  }
}

// ---------------------------------------------------------------------------
// Tool.Context stub. ask() approves ONLY the "glob" permission and dies with
// PermissionRejectedError for anything else (notably "external_directory",
// which keeps glob confined to the instance directory). metadata() is a
// no-op collector: GlobTool reports everything in its ExecuteResult.
// ---------------------------------------------------------------------------
function makeToolContext(
  abortSignal: AbortSignal,
  cwd?: string,
  editHook?: (filepath: unknown) => void,
  patchHook?: (metadata: unknown) => void,
): Tool.Context {
  return {
    sessionID: (cwd ? sessionIdFor(cwd) : "ses_hands") as Tool.Context["sessionID"],
    messageID: "msg_hands" as Tool.Context["messageID"],
    agent: "hands",
    abort: abortSignal,
    messages: [],
    metadata: () => Effect.void,
    ask: (input) => {
      if (input.permission === "glob" || input.permission === "lsp" || input.permission === "grep" || input.permission === "todowrite") return Effect.void
      if (input.permission === "webfetch") {
        const patterns = input.patterns as unknown
        try {
          if (Array.isArray(patterns) && patterns.length === 1) {
            checkFetchUrl(patterns[0])
            return Effect.void
          }
        } catch {
          // fall through to the rejection
        }
        return Effect.die(new PermissionV1.RejectedError())
      }
      // skill: only a skill name that passes the name rule (the stub Skill service only knows workspace-local skills).
      if (input.permission === "skill") {
        const patterns = input.patterns as unknown
        return Array.isArray(patterns) && patterns.length === 1 && typeof patterns[0] === "string" && SKILL_NAME_RE.test(patterns[0]) ? Effect.void : Effect.die(new PermissionV1.RejectedError())
      }
      // read: only for a path inside the workspace. (external_directory is never approved.)
      if (input.permission === "read" && cwd) {
        const patterns = input.patterns as unknown
        const ok =
          Array.isArray(patterns) &&
          patterns.length > 0 &&
          patterns.every((pt) => typeof pt === "string" && insideDir(cwd, path.resolve(cwd, pt)))
        return ok ? Effect.void : Effect.die(new PermissionV1.RejectedError())
      }
      // edit: only when the edit hook (FileTime check, run inside the tool's per-file lock) passes.
      if (input.permission === "edit" && cwd && (editHook || patchHook)) {
        return Effect.suspend(() => {
          try {
            if (patchHook) patchHook(input.metadata)
            else editHook!((input.metadata as { filepath?: unknown } | undefined)?.filepath)
            return Effect.void
          } catch (error) {
            return Effect.die(error)
          }
        })
      }
      return Effect.die(new PermissionV1.RejectedError())
    },
  }
}

// Minimal InstanceContext. worktree is set to the working directory so
// containsPath() treats the directory itself as the project boundary and
// no external_directory permission is triggered for in-directory searches.
function makeInstanceContext(cwd: string): InstanceContext {
  return {
    directory: cwd,
    worktree: cwd,
    project: {
      id: "hands",
      worktree: cwd,
      time: { created: 0, updated: 0 },
      sandboxes: [],
    },
  } as unknown as InstanceContext
}

// ---------------------------------------------------------------------------
// Phase 1A: lsp_diagnostics tool + serve mode (NDJSON over a Unix socket).
//
// Differences from the written spec, forced by v1.19.5:
// - There is no Instance.provide here. Per-request instance context is
//   Effect.provideService(InstanceRef, ctx), with ctx = makeInstanceContext(realpath(cwd)).
//   The context is never captured once at startup.
// - LSP.touchFile takes "document" | "full", not a boolean. Default is "document" (what
//   OpenCode's own edit, write, apply_patch and lsp tools pass: single-file wait). "full"
//   (workspace-wide wait, used only by the debug lsp command) is opt-in via args.mode.
//   Never call it with no mode: that returns without waiting for diagnostics.
// - LSP.diagnostics() has no operation in src/tool/lsp.ts, so lsp_diagnostics is
//   a synthetic tool defined here, calling hasClients, touchFile, diagnostics.
// - Config and EventV2Bridge are replaced with stubs (Config returns { lsp: true }),
//   so no provider, auth, account or network code is ever built.
// ---------------------------------------------------------------------------
class HandsError extends Error {
  readonly code: string
  constructor(code: string, message: string) {
    super(`${code}: ${message}`)
    this.name = "HandsError"
    this.code = code
  }
}

const MAX_DIAGNOSTICS = 200
const MAX_DIAGNOSTIC_BYTES = 32 * 1024

const LspDiagnosticsParameters = Schema.Struct({
  filePath: Schema.String.annotate({
    description: "Absolute path, or a path relative to the working directory, of the file to get LSP diagnostics for",
  }),
  mode: Schema.optional(Schema.Literals(["document", "full"])).annotate({
    description: "Wait mode. Default document (single-file diagnostics, same as OpenCode's edit/write tools). full waits for workspace-wide diagnostics.",
  }),
})

const severityName = (severity: number | undefined) =>
  severity === 1 ? "error" : severity === 2 ? "warning" : severity === 3 ? "info" : severity === 4 ? "hint" : "error"

const LspDiagnosticsTool = Tool.define(
  "lsp_diagnostics",
  Effect.gen(function* () {
    const lsp = yield* LSP.Service
    return {
      description:
        "Read-only. Returns language server diagnostics (errors, warnings) for one file inside the working directory. Fails with LSP_UNAVAILABLE when no language server could start for the file, and with retryable DIAGNOSTICS_PENDING when the server has not published diagnostics for it yet.",
      parameters: LspDiagnosticsParameters,
      execute: (args: Schema.Schema.Type<typeof LspDiagnosticsParameters>, ctx: Tool.Context) =>
        Effect.gen(function* () {
          const ins = yield* InstanceState.context
          const requested = path.isAbsolute(args.filePath) ? args.filePath : path.resolve(ins.directory, args.filePath)
          const real = yield* Effect.promise(() => fs.promises.realpath(requested).catch(() => undefined))
          if (!real) return yield* Effect.die(new HandsError("FILE_NOT_FOUND", `file not found: ${requested}`))
          const rel = path.relative(ins.directory, real)
          if (rel === ".." || rel.startsWith(".." + path.sep) || path.isAbsolute(rel)) {
            return yield* Effect.die(new HandsError("OUTSIDE_WORKSPACE", `file is outside the working directory: ${real}`))
          }
          yield* ctx.ask({
            permission: "lsp",
            patterns: ["*"],
            always: ["*"],
            metadata: { operation: "diagnostics", filePath: real },
          })
          const available = yield* lsp.hasClients(real)
          if (!available) {
            return yield* Effect.die(new HandsError("LSP_UNAVAILABLE", `no LSP server is available for ${rel}`))
          }
          yield* lsp.touchFile(real, args.mode ?? "document")
          // hasClients() only checks extension and the broken set, and status() counts clients of ANY
          // language in this workspace. A failed spawn adds the server to the broken set, so check again
          // after touchFile, then require a connected client whose server handles this extension and whose
          // root contains this file. Otherwise another language's warm server would give a false clean.
          const stillAvailable = yield* lsp.hasClients(real)
          const status = yield* lsp.status()
          const ext = path.extname(real) || real
          const candidateIds = new Set(
            (Object.values(LSPServer) as unknown[])
              .filter(
                (s): s is { id: string; extensions: string[] } =>
                  typeof s === "object" && s !== null && Array.isArray((s as { extensions?: unknown }).extensions),
              )
              .filter((s) => s.extensions.length === 0 || s.extensions.includes(ext))
              .map((s) => s.id),
          )
          const serving = status.filter((c) => {
            if (!candidateIds.has(c.id)) return false
            const rootRel = path.relative(path.resolve(ins.directory, c.root), real)
            return rootRel !== ".." && !rootRel.startsWith(".." + path.sep) && !path.isAbsolute(rootRel)
          })
          if (!stillAvailable || serving.length === 0) {
            return yield* Effect.die(
              new HandsError("LSP_UNAVAILABLE", `no connected LSP client for ${rel} (${ext}); other-language servers do not count`),
            )
          }
          const all = yield* lsp.diagnostics()
          const entries = Object.entries(all).filter(
            ([key]) => key === real || key === requested || path.resolve(key) === real,
          )
          // A language server that has published for this file leaves an entry (possibly an empty list).
          // No entry means nothing arrived before the wait ended (slow start, CPU or memory pressure), so
          // an empty result would be a false clean. Fail closed and let the caller retry.
          if (entries.length === 0) {
            return yield* Effect.die(
              new HandsError("DIAGNOSTICS_PENDING", `no diagnostics have been published for ${rel} yet, retry`),
            )
          }
          const mine = entries.flatMap(([, list]) => list)
          const diagnostics = mine.map((d) => ({
            severity: severityName(d.severity),
            line: d.range.start.line + 1,
            column: d.range.start.character + 1,
            message: d.message.length > 2000 ? d.message.slice(0, 2000) + "..." : d.message,
            source: d.source ?? null,
            code: d.code ?? null,
          }))
          // Keep the JSON well under Truncate.output's 50 KB cut so it always parses.
          const kept: typeof diagnostics = []
          let bytes = 0
          for (const d of diagnostics) {
            const size = Buffer.byteLength(JSON.stringify(d)) + 1
            if (kept.length >= MAX_DIAGNOSTICS || bytes + size > MAX_DIAGNOSTIC_BYTES) break
            kept.push(d)
            bytes += size
          }
          return {
            title: `lsp_diagnostics ${rel}`,
            metadata: { count: kept.length, total_count: diagnostics.length, clients: serving.length },
            output: JSON.stringify({
              file: real,
              total_count: diagnostics.length,
              count: kept.length,
              truncated: kept.length < diagnostics.length,
              diagnostics: kept,
            }),
          }
        }).pipe(Effect.orDie),
    }
  }),
)

// ---------------------------------------------------------------------------
// Phase 1B-1: MCP bridge. Servers come from the isolated config file
// $XDG_CONFIG_HOME/opencode/opencode.json (key "mcp"), read by hands.ts itself and handed to the MCP
// service through the config stub. Only "local" (stdio) servers and "remote" servers with token headers
// are accepted. No interactive OAuth is ever started: hands.ts never calls startAuth/authenticate, and a
// server that answers needs_auth or needs_client_registration fails closed.
// ---------------------------------------------------------------------------
type McpConfigMap = Record<string, any>

function mcpConfigPath(): string | undefined {
  const base = process.env["XDG_CONFIG_HOME"]
  return base ? path.join(base, "opencode", "opencode.json") : undefined
}

// Remote servers may carry token headers, so plain http is only accepted for loopback hosts
// (localhost, 127.0.0.0/8, ::1). Everything else must be https.
function remoteUrlAllowed(raw: string): boolean {
  let u: URL
  try {
    u = new URL(raw)
  } catch {
    return false
  }
  if (u.protocol === "https:") return true
  if (u.protocol !== "http:") return false
  const host = u.hostname.toLowerCase()
  return host === "localhost" || host === "[::1]" || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)
}

function readMcpConfig(): { config: McpConfigMap; rejected: string[] } {
  const file = mcpConfigPath()
  if (!file || !fs.existsSync(file)) return { config: {}, rejected: [] }
  let parsed: unknown
  try {
    parsed = JSON.parse(fs.readFileSync(file, "utf8"))
  } catch (error) {
    throw new HandsError("MCP_CONFIG_INVALID", `could not read ${file}: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new HandsError("MCP_CONFIG_INVALID", `${file} must contain a JSON object`)
  }
  const raw = (parsed as { mcp?: unknown }).mcp
  if (raw === undefined) return { config: {}, rejected: [] }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new HandsError("MCP_CONFIG_INVALID", `"mcp" in ${file} must be an object`)
  }
  const config: McpConfigMap = {}
  const rejected: string[] = []
  for (const [name, entry] of Object.entries(raw as Record<string, unknown>)) {
    const e = entry as Record<string, any> | null
    const okName = /^[A-Za-z0-9_-]{1,40}$/.test(name)
    const okLocal =
      e?.type === "local" && Array.isArray(e.command) && e.command.length > 0 && e.command.every((c: unknown) => typeof c === "string")
    const okRemote = e?.type === "remote" && typeof e.url === "string" && remoteUrlAllowed(e.url)
    if (!okName || !(okLocal || okRemote)) {
      rejected.push(name)
      continue
    }
    const copy = { ...e }
    // Never take OAuth client settings from the file: no interactive flow, no callback port.
    delete copy["oauth"]
    config[name] = copy
  }
  return { config, rejected }
}

let mcpConfig: McpConfigMap = {}

const mcpToolName = (server: string, tool: string) => `mcp__${McpCatalog.sanitize(server)}__${McpCatalog.sanitize(tool)}`

interface McpCatalogEntry {
  name: string
  server: string
  tool: MCP.McpTool
}

// Built from the cached definitions in the MCP service (s.defs): no listTools request is made here.
const mcpCatalogEffect = Effect.gen(function* () {
  const svc = yield* MCP.Service
  const status = yield* svc.status()
  const clients = yield* svc.clients()
  const tools = yield* svc.tools()
  const all: McpCatalogEntry[] = []
  for (const [server, client] of Object.entries(clients)) {
    if (status[server]?.status !== "connected") continue
    for (const t of Object.values(tools)) {
      if (t.client !== client) continue
      all.push({ name: mcpToolName(server, t.def.name), server, tool: t })
    }
  }
  // Fail closed on duplicate catalog names (sanitize() can map different servers/tools to one name):
  // every entry that shares a name is withheld, so a call can never reach the wrong tool.
  const counts = new Map<string, number>()
  for (const e of all) counts.set(e.name, (counts.get(e.name) ?? 0) + 1)
  const collisions = [...counts.entries()].filter(([, n]) => n > 1).map(([name]) => name)
  const entries = all.filter((e) => (counts.get(e.name) ?? 0) === 1)
  return { status, entries, collisions }
})

function mcpStatusError(server: string, st: { status: string; error?: string } | undefined): HandsError {
  switch (st?.status) {
    case "needs_auth":
      return new HandsError("MCP_NEEDS_AUTH", `MCP server ${server} needs authentication; interactive OAuth is not available in hands mode`)
    case "needs_client_registration":
      return new HandsError("MCP_NEEDS_CLIENT_REGISTRATION", `MCP server ${server} needs a pre-registered OAuth client; not available in hands mode`)
    case "failed":
      return new HandsError("MCP_SERVER_FAILED", `MCP server ${server} failed: ${st.error ?? "unknown error"}`)
    default:
      return new HandsError("MCP_NOT_CONNECTED", `MCP server ${server} is not connected`)
  }
}

const MCP_OUTPUT_CAP = 40_000

const mcpCallProgram = (toolName: string, rawArgs: unknown, signal: AbortSignal, timeoutMs: number) =>
  Effect.gen(function* () {
    const { status, entries, collisions } = yield* mcpCatalogEffect
    if (collisions.includes(toolName)) {
      return yield* Effect.die(
        new HandsError("MCP_TOOL_NAME_COLLISION", `tool name ${toolName} is ambiguous (several MCP tools map to it); it is disabled`),
      )
    }
    const hit = entries.find((e) => e.name === toolName)
    if (!hit) {
      const server = Object.keys(status).find((name) => toolName.startsWith(`mcp__${McpCatalog.sanitize(name)}__`))
      if (server && status[server]?.status !== "connected") return yield* Effect.die(mcpStatusError(server, status[server] as never))
      return yield* Effect.die(new HandsError("UNKNOWN_TOOL", `unknown tool: ${toolName}`))
    }
    if (typeof rawArgs !== "object" || rawArgs === null || Array.isArray(rawArgs)) {
      return yield* Effect.die(new HandsError("INVALID_ARGS", "args must be a JSON object"))
    }
    const result = yield* Effect.tryPromise({
      try: () =>
        hit.tool.client.callTool(
          { name: hit.tool.def.name, arguments: rawArgs as Record<string, unknown> },
          undefined,
          { timeout: timeoutMs, signal },
        ),
      catch: (error) => (error instanceof Error ? error : new Error(String(error))),
    })
    const text = JSON.stringify(result)
    let output = text
    if (text.length > MCP_OUTPUT_CAP) {
      // The preview is escaped a second time inside the envelope, so shrink it until the envelope fits the cap.
      let keep = 20_000
      do {
        output = JSON.stringify({ truncated: true, bytes: text.length, preview: text.slice(0, keep) })
        keep = Math.floor(keep / 2)
      } while (output.length > MCP_OUTPUT_CAP && keep > 0)
    }
    return {
      title: `${toolName}`,
      metadata: { server: hit.server, tool: hit.tool.def.name, is_error: (result as { isError?: boolean }).isError === true },
      output,
    }
  })

// Config stub: LSP only calls config.get() and reads .lsp. Everything else fails closed.
const configStub: Config.Interface = {
  get: () => Effect.succeed({ lsp: true, mcp: mcpConfig } as never),
  getGlobal: () => Effect.succeed({ lsp: true, mcp: mcpConfig } as never),
  getConsoleState: () => Effect.die(new Error("Config.getConsoleState is not available in hands mode")),
  update: () => Effect.void,
  updateGlobal: () => Effect.die(new Error("Config.updateGlobal is not available in hands mode")),
  invalidate: () => Effect.void,
  directories: () => Effect.succeed([]),
  waitForDependencies: () => Effect.void,
}

// EventV2Bridge stub: events are dropped. No bus, no sync, no durable writes.
const eventsStub = {
  publish: () => Effect.void,
  listen: () => Effect.succeed(() => Effect.void),
} as never

// Format stub: no formatter is ever started. file() reports "not formatted" so EditTool leaves the
// bytes it wrote alone; the counters are exposed in health as proof.
const formatStub = {
  init: () => Effect.sync(() => void formatCalls.init++),
  status: () => Effect.succeed([]),
  file: () => Effect.sync(() => (formatCalls.file++, false)),
} as never

// Instruction stub: no AGENTS.md or instruction-file discovery on read.
const instructionStub = {
  clear: () => Effect.void,
  systemPaths: () => Effect.succeed(new Set<string>()),
  system: () => Effect.succeed([] as string[]),
  find: () => Effect.succeed(undefined),
  resolve: () => Effect.succeed([]),
} as never

// ---------------------------------------------------------------------------
// Phase 2C: todowrite + skill.
// Todo: upstream persists to SQLite and publishes events. hands keeps the list in daemon memory, one list per
// workspace (same sessionID as FileTime), dropped with the slot on eviction, TTL, reset or evict.
// Skill: upstream also scans ~/.claude, ~/.agents, global config dirs and downloads skills from config URLs.
// hands serves only skills that live INSIDE the workspace (.opencode/skill(s), .claude/skills, .agents/skills),
// found without following symlinks, with SKILL.md resolved inside the workspace. No global dirs, no network.
// ---------------------------------------------------------------------------
const SKILL_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/
const TODO_MAX_ITEMS = 100
const TODO_MAX_CONTENT = 2000
const SKILL_MAX_BYTES = 256 * 1024
const SKILL_MAX_COUNT = 100
const SKILL_ROOTS = [".opencode/skill", ".opencode/skills", ".claude/skills", ".agents/skills"]
const todoLists = new Map<string, Todo.Info[]>()

const todoStub: Todo.Interface = {
  update: (input) => Effect.sync(() => void todoLists.set(String(input.sessionID), [...input.todos])),
  get: (sessionID) => Effect.sync(() => todoLists.get(String(sessionID)) ?? []),
}

// Walk a skills root without following symlinks, to a depth of 3 directories. Returns SKILL.md paths.
function findSkillFiles(cwdReal: string, rootRel: string): string[] {
  const out: string[] = []
  const walk = (dir: string, depth: number) => {
    if (depth > 3 || out.length >= SKILL_MAX_COUNT) return
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const e of entries) {
      const full = path.join(dir, e.name)
      if (e.isSymbolicLink()) continue
      if (e.isDirectory()) walk(full, depth + 1)
      else if (e.isFile() && e.name === "SKILL.md") {
        try {
          const real = fs.realpathSync(full)
          if (insideDir(cwdReal, real) && fs.statSync(real).size <= SKILL_MAX_BYTES) out.push(real)
        } catch {
          // unreadable
        }
      }
    }
  }
  const root = path.join(cwdReal, rootRel)
  try {
    if (fs.lstatSync(root).isSymbolicLink()) return out
    if (!insideDir(cwdReal, fs.realpathSync(root))) return out
  } catch {
    return out
  }
  walk(root, 0)
  return out
}

const loadWorkspaceSkills = (cwd: string) =>
  Effect.gen(function* () {
    const cwdReal = fs.realpathSync(cwd)
    const skills: Record<string, Skill.Info> = Object.create(null)
    for (const rootRel of SKILL_ROOTS) {
      for (const file of findSkillFiles(cwdReal, rootRel)) {
        const md = yield* Effect.promise(() => ConfigMarkdown.parse(file).catch(() => undefined))
        const data = md?.data as { name?: unknown; description?: unknown } | undefined
        if (!md || !data || typeof data.name !== "string" || !SKILL_NAME_RE.test(data.name)) continue
        if (data.description !== undefined && typeof data.description !== "string") continue
        if (skills[data.name]) continue // first root wins
        skills[data.name] = { name: data.name, description: data.description as string | undefined, location: file, content: md.content }
      }
    }
    return skills
  })

const skillStub: Skill.Interface = {
  get: (name) => Effect.gen(function* () { const ins = yield* InstanceState.context; return (yield* loadWorkspaceSkills(ins.directory))[name] }) as never,
  require: (name) =>
    Effect.gen(function* () {
      const ins = yield* InstanceState.context
      const all = yield* loadWorkspaceSkills(ins.directory)
      const hit = all[name]
      if (!hit) return yield* Effect.fail(new Skill.NotFoundError({ name, available: Object.keys(all) }))
      return hit
    }) as never,
  all: () => Effect.gen(function* () { const ins = yield* InstanceState.context; return Object.values(yield* loadWorkspaceSkills(ins.directory)) }) as never,
  dirs: () => Effect.succeed([]),
  available: () => Effect.gen(function* () { const ins = yield* InstanceState.context; return Object.values(yield* loadWorkspaceSkills(ins.directory)) }) as never,
}

// ---------------------------------------------------------------------------
// Phase 2D: webfetch. Upstream WebFetchTool runs unchanged, but its HTTP transport is replaced by safeFetch:
// - https only; http only for a loopback host literal (localhost, 127.0.0.0/8, [::1]); no credentials in the URL.
// - The host is resolved ONCE here, every address is checked, and the connection is pinned to that address
//   (no second DNS lookup, so no rebinding). Private, link-local, CGNAT/tailnet (100.64/10), metadata, multicast
//   and other non-global ranges are refused. A DNS name that resolves to loopback is refused too.
// - Redirects are followed by hand: at most 5, every hop re-checked, no https -> http, and no hop from a
//   non-loopback URL to a loopback one.
// - GET only, 5 MB cap (also on decompressed size), 30 s socket idle limit, 125 s total limit, abort honoured.
// websearch is not served: it sends the query to a third-party search API, so it fails closed (SEARCH_UNAVAILABLE).
// ---------------------------------------------------------------------------
class FetchError extends Error {
  constructor(readonly code: string, message: string) {
    super(`${code}: ${message}`)
  }
}
const FETCH_MAX_BYTES = 5 * 1024 * 1024
const FETCH_MAX_REDIRECTS = 5
const FETCH_TOTAL_MS = 125_000
const FETCH_CODES = /\b(FETCH_[A-Z_]+|SEARCH_UNAVAILABLE)\b/

function isLoopbackHost(h: string): boolean {
  return h === "localhost" || h === "::1" || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h)
}

function blockedIp(ip: string): boolean {
  if (net.isIPv4(ip)) {
    const [a, b, c] = ip.split(".").map(Number) as [number, number, number]
    if (a === 0 || a === 10 || a === 127 || a >= 224) return true
    if (a === 100 && b >= 64 && b <= 127) return true
    if (a === 169 && b === 254) return true
    if (a === 172 && b >= 16 && b <= 31) return true
    if (a === 192 && b === 168) return true
    if (a === 192 && b === 0 && (c === 0 || c === 2)) return true
    if (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) return true
    if (a === 203 && b === 0 && c === 113) return true
    return false
  }
  if (net.isIPv6(ip)) {
    const parts = ip.toLowerCase().split(":")
    const first = parseInt(parts[0] || "0", 16)
    const second = parseInt(parts[1] || "0", 16)
    if ((first & 0xe000) !== 0x2000) return true
    if (first === 0x2001 && (second === 0 || second === 0xdb8)) return true
    if (first === 0x2002) return true
    return false
  }
  return true
}

// Validates scheme, credentials and host form. Throws FetchError. Returns the parsed URL.
function checkFetchUrl(raw: unknown): URL {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 2048) throw new FetchError("FETCH_URL_INVALID", "url must be a string of 1 to 2048 characters")
  let u: URL
  try {
    u = new URL(raw)
  } catch {
    throw new FetchError("FETCH_URL_INVALID", "url could not be parsed")
  }
  if (u.username !== "" || u.password !== "") throw new FetchError("FETCH_CREDENTIALS_IN_URL", "credentials in the URL are not allowed")
  const host = u.hostname.replace(/^\[|\]$/g, "")
  if (u.protocol === "https:") return u
  if (u.protocol === "http:" && isLoopbackHost(host)) return u
  throw new FetchError("FETCH_SCHEME_NOT_ALLOWED", "only https is allowed (http only for localhost, 127.0.0.0/8 and [::1])")
}

async function resolveFetchTarget(u: URL): Promise<{ ip: string; host: string; loopback: boolean }> {
  const host = u.hostname.replace(/^\[|\]$/g, "")
  if (isLoopbackHost(host)) return { ip: host === "localhost" ? "127.0.0.1" : host, host, loopback: true }
  if (net.isIP(host)) {
    if (blockedIp(host)) throw new FetchError("FETCH_BLOCKED_ADDRESS", `${host} is not a public address`)
    return { ip: host, host, loopback: false }
  }
  let addrs: { address: string }[]
  try {
    addrs = await dns.promises.lookup(host, { all: true, verbatim: true })
  } catch {
    throw new FetchError("FETCH_DNS_FAILED", `could not resolve ${host}`)
  }
  if (addrs.length === 0) throw new FetchError("FETCH_DNS_FAILED", `could not resolve ${host}`)
  for (const a of addrs) {
    if (blockedIp(a.address)) throw new FetchError("FETCH_BLOCKED_ADDRESS", `${host} resolves to a non-public address`)
  }
  return { ip: addrs[0]!.address, host, loopback: false }
}

function fetchOnce(
  u: URL,
  target: { ip: string; host: string },
  headers: Record<string, string>,
  signal: AbortSignal | undefined,
  deadline: number,
): Promise<{ status: number; headers: Headers; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const isHttps = u.protocol === "https:"
    const lib = isHttps ? https : http
    let settled = false
    const fail = (e: unknown) => {
      if (settled) return
      settled = true
      clearTimeout(total)
      reject(e)
    }
    const remaining = deadline - Date.now()
    const total = setTimeout(() => {
      fail(new FetchError("FETCH_TIMEOUT", "request exceeded the total time limit"))
      req.destroy()
    }, Math.max(1, remaining))
    const req = lib.request(
      {
        host: target.ip,
        family: net.isIPv6(target.ip) ? 6 : 4,
        port: u.port ? Number(u.port) : isHttps ? 443 : 80,
        path: u.pathname + u.search,
        method: "GET",
        headers: { ...headers, host: u.host, "accept-encoding": "gzip, deflate, br" },
        servername: !net.isIP(target.host) ? target.host : undefined,
        agent: false,
        timeout: 30_000,
      } as never,
      (res) => {
        const chunks: Buffer[] = []
        let size = 0
        res.on("data", (c: Buffer) => {
          size += c.length
          if (size > FETCH_MAX_BYTES) {
            fail(new FetchError("FETCH_TOO_LARGE", "Response too large (exceeds 5MB limit)"))
            req.destroy()
            return
          }
          chunks.push(c)
        })
        res.on("error", fail)
        res.on("end", () => {
          if (settled) return
          let body = Buffer.concat(chunks)
          const enc = String(res.headers["content-encoding"] ?? "").toLowerCase().trim()
          try {
            const opts = { maxOutputLength: FETCH_MAX_BYTES }
            if (enc === "gzip" || enc === "x-gzip") body = zlib.gunzipSync(body, opts)
            else if (enc === "deflate") body = zlib.inflateSync(body, opts)
            else if (enc === "br") body = zlib.brotliDecompressSync(body, opts)
            else if (enc !== "" && enc !== "identity") throw new FetchError("FETCH_ENCODING_UNSUPPORTED", `content-encoding ${enc.slice(0, 30)}`)
          } catch (e) {
            if (e instanceof FetchError) return fail(e)
            const code = (e as { code?: string }).code
            return fail(new FetchError(code === "ERR_BUFFER_TOO_LARGE" ? "FETCH_TOO_LARGE" : "FETCH_DECODE_FAILED", "Response too large (exceeds 5MB limit) or undecodable"))
          }
          const h = new Headers()
          for (const [k, v] of Object.entries(res.headers)) {
            if (k === "content-encoding" || k === "content-length" || v === undefined) continue
            h.set(k, Array.isArray(v) ? v.join(", ") : String(v))
          }
          settled = true
          clearTimeout(total)
          resolve({ status: res.statusCode ?? 0, headers: h, body })
        })
      },
    )
    req.on("timeout", () => {
      fail(new FetchError("FETCH_TIMEOUT", "no data for 30 seconds"))
      req.destroy()
    })
    req.on("error", (e) => fail(e instanceof FetchError ? e : new FetchError("FETCH_TRANSPORT_ERROR", String((e as Error).message).slice(0, 200))))
    if (signal) {
      if (signal.aborted) {
        fail(new FetchError("FETCH_ABORTED", "aborted"))
        req.destroy()
      } else signal.addEventListener("abort", () => (fail(new FetchError("FETCH_ABORTED", "aborted")), req.destroy()), { once: true })
    }
    req.end()
  })
}

const safeFetch = async (input: unknown, init?: { method?: string; headers?: unknown; signal?: AbortSignal }): Promise<globalThis.Response> => {
  let u = checkFetchUrl(input instanceof URL ? input.href : String(input))
  if ((init?.method ?? "GET").toUpperCase() !== "GET") throw new FetchError("FETCH_METHOD_NOT_ALLOWED", "only GET is allowed")
  const headers: Record<string, string> = {}
  new Headers(init?.headers as never).forEach((v, k) => {
    if (k !== "host" && k !== "content-length" && k !== "accept-encoding") headers[k] = v
  })
  const deadline = Date.now() + FETCH_TOTAL_MS
  let currentLoopback = isLoopbackHost(u.hostname.replace(/^\[|\]$/g, ""))
  for (let hop = 0; ; hop++) {
    const target = await resolveFetchTarget(u)
    const r = await fetchOnce(u, target, headers, init?.signal, deadline)
    const loc = r.headers.get("location")
    if ([301, 302, 303, 307, 308].includes(r.status) && loc) {
      if (hop >= FETCH_MAX_REDIRECTS) throw new FetchError("FETCH_TOO_MANY_REDIRECTS", `more than ${FETCH_MAX_REDIRECTS} redirects`)
      let next: URL
      try {
        next = new URL(loc, u)
      } catch {
        throw new FetchError("FETCH_URL_INVALID", "redirect target could not be parsed")
      }
      if (u.protocol === "https:" && next.protocol === "http:") throw new FetchError("FETCH_REDIRECT_DENIED", "redirect from https to http is not allowed")
      next = checkFetchUrl(next.href)
      const nextLoopback = isLoopbackHost(next.hostname.replace(/^\[|\]$/g, ""))
      if (nextLoopback && !currentLoopback) throw new FetchError("FETCH_REDIRECT_DENIED", "redirect to a loopback address is not allowed")
      u = next
      currentLoopback = nextLoopback
      continue
    }
    const noBody = r.status === 204 || r.status === 205 || r.status === 304 || r.status < 200
    return new globalThis.Response(noBody ? null : new Uint8Array(r.body), { status: r.status, headers: r.headers })
  }
}
// The transport is wired straight into the client (the stock FetchHttpClient reads its fetch function from the
// running fiber, so a layer cannot replace it). Every request the webfetch tool makes goes through safeFetch.
const safeHttpClient = HttpClient.make((request, url, signal) =>
  Effect.tryPromise({
    try: () => safeFetch(url, { method: request.method, headers: request.headers, signal }),
    catch: (cause) => new HttpClientError.HttpClientError({ reason: new HttpClientError.TransportError({ request, cause }) }),
  }).pipe(Effect.map((response) => HttpClientResponse.fromWeb(request, response))),
)
const fetchClientLayer = Layer.succeed(HttpClient.HttpClient, safeHttpClient)

const ServeLayer = Layer.mergeAll(
  AppNodeBuilderV1.build(LayerNode.group([FSUtil.node, Ripgrep.node, Truncate.node, LSP.node, MCP.node]), [
    [Config.node, Layer.succeed(Config.Service, configStub)],
    [EventV2Bridge.node, Layer.succeed(EventV2Bridge.Service, eventsStub)],
  ] as const),
  Layer.succeed(Agent.Service, agentStub),
  Layer.succeed(References.MinimumLogLevel, "None"),
  Layer.succeed(EventV2Bridge.Service, eventsStub),
  Layer.succeed(Format.Service, formatStub),
  Layer.succeed(Instruction.Service, instructionStub),
  Layer.succeed(Todo.Service, todoStub),
  Layer.succeed(Skill.Service, skillStub),
  fetchClientLayer,
)

// ---------------------------------------------------------------------------
// Phase 2E: bash tool. There is NO shell. The command string is parsed by hands into ONE argv (plain words and
// quotes only) and run with spawn(shell:false). Pipes, redirects, ;, &&, ||, $(), backticks, globs, env
// assignments, heredocs, newlines and & are rejected (SHELL_SYNTAX_NOT_ALLOWED). The binary must be on a fixed
// allowlist, resolved to an absolute path in /usr/bin, and every argument is checked against a per-binary table
// (unknown flags are rejected, never passed through). Every path argument is realpath-checked inside the workspace.
// There is no kernel sandbox on this host (no user namespaces, no bwrap), so this is a policy filter, not a jail:
// the allowlist deliberately has no interpreter, no network client, no writer and no process tool.
// Environment is rebuilt from scratch. Limits: 30 s default / 120 s max, process-group kill, output capped,
// prlimit on cpu/address space/file size/open files, 1 call per workspace (slot is serial), 2 daemon-wide,
// every call and rejection audit-logged to stderr and counted in health.
// ---------------------------------------------------------------------------
const SHELL_MAX_COMMAND = 4096
const SHELL_MAX_ARGS = 64
const SHELL_MAX_ARG = 2048
const SHELL_DEFAULT_MS = 30_000
const SHELL_MAX_MS = 120_000
const SHELL_STREAM_CAP = 256 * 1024
const SHELL_FLOOD_BYTES = 8 * 1024 * 1024
const SHELL_GLOBAL_MAX = 2
const PRLIMIT_BIN = "/usr/bin/prlimit"
let shellRunning = 0
const shellStats = {
  accepted: 0,
  rejected: {} as Record<string, number>,
  timeouts: 0,
  killed_leftovers: 0,
  flood_kills: 0,
}
const shellReject = (code: string, message: string) => {
  shellStats.rejected[code] = (shellStats.rejected[code] ?? 0) + 1
  return new HandsError(code, message)
}

function shellTokenize(cmd: unknown): string[] {
  if (typeof cmd !== "string" || cmd.trim().length === 0) throw shellReject("INVALID_ARGS", "command must be a non-empty string")
  if (cmd.length > SHELL_MAX_COMMAND) throw shellReject("SHELL_COMMAND_TOO_LONG", `command is over ${SHELL_MAX_COMMAND} characters`)
  for (const ch of cmd) {
    const c = ch.codePointAt(0)!
    if ((c < 0x20 && c !== 0x20 && c !== 0x09) || c === 0x7f) {
      throw shellReject("SHELL_SYNTAX_NOT_ALLOWED", "control characters (including newlines) are not allowed: one command per call")
    }
  }
  const args: string[] = []
  let cur = ""
  let has = false
  let i = 0
  while (i < cmd.length) {
    const ch = cmd[i]!
    if (ch === " " || ch === "\t") {
      if (has) {
        args.push(cur)
        cur = ""
        has = false
      }
      i++
      continue
    }
    if (ch === "'") {
      const end = cmd.indexOf("'", i + 1)
      if (end < 0) throw shellReject("SHELL_SYNTAX_NOT_ALLOWED", "unterminated single quote")
      cur += cmd.slice(i + 1, end)
      has = true
      i = end + 1
      continue
    }
    if (ch === '"') {
      let j = i + 1
      let s = ""
      for (;;) {
        if (j >= cmd.length) throw shellReject("SHELL_SYNTAX_NOT_ALLOWED", "unterminated double quote")
        const d = cmd[j]!
        if (d === '"') break
        if (d === "$" || d === "`" || d === "\\" || d === "!") {
          throw shellReject("SHELL_SYNTAX_NOT_ALLOWED", `${JSON.stringify(d)} is not allowed inside double quotes (use single quotes for literal text)`)
        }
        s += d
        j++
      }
      cur += s
      has = true
      i = j + 1
      continue
    }
    if (";&|<>()$`\\*?[]{}~#!".includes(ch)) {
      throw shellReject(
        "SHELL_SYNTAX_NOT_ALLOWED",
        `shell syntax is not available: found ${JSON.stringify(ch)} outside quotes. There is no shell: one command, no pipes, redirects, chaining, substitution or globs (quote literal text with single quotes)`,
      )
    }
    cur += ch
    has = true
    i++
  }
  if (has) args.push(cur)
  if (args.length === 0) throw shellReject("INVALID_ARGS", "command must be a non-empty string")
  if (args.length > SHELL_MAX_ARGS) throw shellReject("SHELL_TOO_MANY_ARGS", `more than ${SHELL_MAX_ARGS} arguments`)
  for (const a of args) if (a.length > SHELL_MAX_ARG) throw shellReject("SHELL_ARG_TOO_LONG", `an argument is over ${SHELL_MAX_ARG} characters`)
  return args
}

type FlagTable = Record<string, "none" | RegExp>
const SH_NUM = /^\d{1,9}$/
const SH_SNUM = /^[+-]?\d{1,9}$/
const SH_ANY = /^[^\x00-\x1f]{1,2000}$/
const SH_RANGE = /^[0-9,-]{1,40}$/

// Splits args into flags (validated against the table) and positionals. "--" ends flags.
function shellParseFlags(
  bin: string,
  table: FlagTable,
  args: string[],
): { flags: Array<[string, string | undefined]>; pos: string[]; afterDashes: string[] } {
  const flags: Array<[string, string | undefined]> = []
  const pos: string[] = []
  const afterDashes: string[] = []
  const bad = (what: string) => shellReject("SHELL_ARG_NOT_ALLOWED", `${bin}: ${what} is not allowed`)
  let i = 0
  let dashes = false
  while (i < args.length) {
    const a = args[i]!
    i++
    if (dashes) {
      afterDashes.push(a)
      continue
    }
    if (a === "--") {
      dashes = true
      continue
    }
    if (a === "-") throw bad("reading stdin ('-')")
    if (a.startsWith("--")) {
      const eq = a.indexOf("=")
      const name = eq < 0 ? a : a.slice(0, eq)
      const rule = Object.hasOwn(table, name) ? table[name] : undefined
      if (rule === undefined) throw bad(`flag ${name.slice(0, 40)}`)
      if (rule === "none") {
        if (eq >= 0) throw bad(`a value for ${name}`)
        flags.push([name, undefined])
      } else {
        let value: string | undefined = eq >= 0 ? a.slice(eq + 1) : undefined
        if (value === undefined) {
          if (i >= args.length) throw bad(`${name} without a value`)
          value = args[i]!
          i++
        }
        if (!rule.test(value)) throw bad(`this value for ${name}`)
        flags.push([name, value])
      }
      continue
    }
    if (a.startsWith("-") && a.length > 1) {
      if (/^-\d+$/.test(a) && Object.hasOwn(table, "-N")) {
        if (!SH_NUM.test(a.slice(1))) throw bad(`flag ${a.slice(0, 40)}`)
        flags.push(["-N", a.slice(1)])
        continue
      }
      for (let k = 1; k < a.length; k++) {
        const key = "-" + a[k]
        const rule = Object.hasOwn(table, key) ? table[key] : undefined
        if (rule === undefined) throw bad(`flag ${key}`)
        if (rule === "none") {
          flags.push([key, undefined])
          continue
        }
        let value = a.slice(k + 1)
        if (value.length === 0) {
          if (i >= args.length) throw bad(`${key} without a value`)
          value = args[i]!
          i++
        }
        if (!rule.test(value)) throw bad(`this value for ${key}`)
        flags.push([key, value])
        break
      }
      continue
    }
    pos.push(a)
  }
  return { flags, pos, afterDashes }
}

const shellInside = (cwdReal: string, arg: string, lexicalOnly = false): string => {
  if (arg.length === 0 || arg.includes("\0")) throw shellReject("SHELL_PATH_NOT_ALLOWED", "empty path argument")
  const abs = path.resolve(cwdReal, arg)
  if (!insideDir(cwdReal, abs)) throw shellReject("OUTSIDE_WORKSPACE", `path is outside the working directory: ${arg.slice(0, 200)}`)
  let real: string | undefined
  try {
    real = fs.realpathSync(abs)
  } catch {
    real = undefined
  }
  if (real !== undefined) {
    if (!insideDir(cwdReal, real)) throw shellReject("OUTSIDE_WORKSPACE", `path resolves outside the working directory: ${arg.slice(0, 200)}`)
    return abs
  }
  if (lexicalOnly) return abs
  let pr: string
  try {
    pr = fs.realpathSync(path.dirname(abs))
  } catch {
    throw shellReject("SHELL_PATH_NOT_ALLOWED", `parent directory does not exist: ${arg.slice(0, 200)}`)
  }
  if (!insideDir(cwdReal, path.join(pr, path.basename(abs)))) throw shellReject("OUTSIDE_WORKSPACE", `path resolves outside the working directory: ${arg.slice(0, 200)}`)
  return abs
}

type ShellPlan = { bin: string; argv: string[]; cwd: string; env: Record<string, string>; timeoutMs: number; display: string[]; py?: { root: string; rel: string; args: string[] } }

// python3 (2G): the one interpreter. Runs as the unprivileged user hands_py through the root-owned helper
// /usr/local/libexec/hands-pyrun (seccomp network deny, rlimits, wall timeout) on a throwaway copy of the workspace.
const PY_HELPER = "/usr/local/libexec/hands-pyrun"
const PY_RUN_DIR = "/var/lib/hands-py"
let pyRunning = 0
const PY_DEFAULT_MS = 15_000
const PY_MAX_MS = 60_000
const PY_COPY_MAX_FILES = 2000
const PY_COPY_MAX_BYTES = 20 * 1024 * 1024
const PY_ARG_OK = /^[A-Za-z0-9_.\/=:,+@%-]{1,256}$/
function pyPlan(cwdReal: string, cwd: string, rest: string[], timeoutMs: number, timeoutGiven: boolean, env: Record<string, string>): ShellPlan {
  const bad = (what: string) => shellReject("SHELL_ARG_NOT_ALLOWED", `python3: ${what}`)
  if (rest.length === 0) throw bad("expected `script.py [args]` or `-m unittest|py_compile ...` (no -c, no stdin, no interactive mode)")
  if (timeoutGiven && timeoutMs > PY_MAX_MS) throw shellReject("INVALID_ARGS", `python3 timeout must be from 1 to ${PY_MAX_MS} milliseconds`)
  const ms = timeoutGiven ? timeoutMs : PY_DEFAULT_MS
  const args: string[] = []
  // Trailing arguments: at most 32; a flag-like token needs a leading "--"; path-like tokens must stay inside the workspace.
  const tail = (list: string[], allowFlags: boolean): string[] => {
    if (list.length > 32) throw bad("at most 32 arguments after the script")
    const out: string[] = []
    let afterDashes = false
    for (const a of list) {
      if (a === "--" && !afterDashes) {
        afterDashes = true
        out.push(a)
        continue
      }
      if (a.startsWith("-") && !afterDashes && !allowFlags) throw bad(`flag ${JSON.stringify(a.slice(0, 40))} must come after "--"`)
      if (a.startsWith("/")) throw bad("use relative paths: the script runs on a copy of the working directory")
      if (a.startsWith(".") || a.includes("..")) shellInside(cwd, a, true)
      out.push(a)
    }
    return out
  }
  if (rest[0] === "-m") {
    if (rest[1] !== "unittest" && rest[1] !== "py_compile") throw bad("only -m unittest and -m py_compile are allowed")
    args.push("-m", rest[1])
    for (const a of rest.slice(2)) {
      if (!PY_ARG_OK.test(a)) throw bad(`argument ${JSON.stringify(a.slice(0, 40))} is not allowed (plain relative names and flags only)`)
    }
    args.push(...tail(rest.slice(2), true))
  } else {
    const script = rest[0]!
    if (script.startsWith("-") || !script.endsWith(".py")) throw bad("first argument must be a .py script inside the working directory (flags such as -c, -i, -m other than unittest/py_compile are not allowed)")
    const abs = shellInside(cwd, script)
    let st: fs.Stats
    try {
      st = fs.statSync(abs)
    } catch {
      throw shellReject("SHELL_PATH_NOT_ALLOWED", `script does not exist: ${script.slice(0, 200)}`)
    }
    if (!st.isFile()) throw shellReject("SHELL_PATH_NOT_ALLOWED", "script is not a regular file")
    args.push(path.relative(cwd, abs), ...tail(rest.slice(1), false))
  }
  return { bin: "/usr/bin/python3", argv: args, cwd, env, timeoutMs: ms, display: ["python3", ...args], py: { root: cwdReal, rel: path.relative(cwdReal, cwd), args } }
}
// Copies the workspace to a fresh directory the daemon owns (group hands_py through the setgid parent, 750/640).
function pyCopyIn(root: string): string {
  const dest = path.join(PY_RUN_DIR, "run-" + randomBytes(8).toString("hex"))
  const oldUmask = process.umask(0o022) // the copy must be 750/640 whatever the daemon's umask is (synchronous below)
  fs.mkdirSync(dest, { mode: 0o750 })
  let files = 0
  let bytes = 0
  try {
    const walk = (src: string, dst: string) => {
      for (const ent of fs.readdirSync(src, { withFileTypes: true })) {
        if (ent.isSymbolicLink()) continue
        const s = path.join(src, ent.name)
        const d = path.join(dst, ent.name)
        if (ent.isDirectory()) {
          if (ent.name.startsWith(".") || ent.name === "node_modules" || ent.name === "__pycache__") continue
          fs.mkdirSync(d, { mode: 0o750 })
          walk(s, d)
        } else if (ent.isFile()) {
          // Bounded read: the size is checked on the open file before anything is read, and the read itself never
          // takes more than the remaining allowance (plus one byte to notice growth), so memory use stays under the cap.
          const fd = fs.openSync(s, "r")
          let buf: Buffer
          try {
            const remaining = Math.max(0, PY_COPY_MAX_BYTES - bytes)
            const size = fs.fstatSync(fd).size
            buf = Buffer.alloc(Math.min(size, remaining) + 1)
            const n = fs.readSync(fd, buf, 0, buf.length, 0)
            buf = buf.subarray(0, n)
            if (size > remaining || n > remaining) bytes = PY_COPY_MAX_BYTES + 1
          } finally {
            fs.closeSync(fd)
          }
          files++
          if (bytes <= PY_COPY_MAX_BYTES) bytes += buf.length
          if (files > PY_COPY_MAX_FILES || bytes > PY_COPY_MAX_BYTES) {
            throw shellReject("PY_WORKSPACE_TOO_LARGE", `python3 runs on a copy of the working directory, which is limited to ${PY_COPY_MAX_FILES} files and ${PY_COPY_MAX_BYTES / 1048576} MiB (dot directories, symlinks and node_modules are skipped); use a smaller workspace`)
          }
          fs.writeFileSync(d, buf, { mode: 0o640 })
        }
      }
    }
    walk(root, dest)
  } catch (e) {
    try {
      fs.rmSync(dest, { recursive: true, force: true })
    } catch {}
    throw e
  } finally {
    process.umask(oldUmask)
  }
  return dest
}

const SIMPLE_BINS: Record<string, { flags: FlagTable; min: number; max: number }> = {
  ls: { flags: { "-a": "none", "-A": "none", "-l": "none", "-h": "none", "-R": "none", "-1": "none", "-S": "none", "-t": "none", "-r": "none", "-d": "none", "-F": "none", "-p": "none", "-s": "none", "-i": "none" }, min: 0, max: 32 },
  cat: { flags: { "-n": "none", "-b": "none", "-s": "none", "-A": "none", "-E": "none", "-T": "none" }, min: 1, max: 16 },
  head: { flags: { "-n": SH_SNUM, "-c": SH_SNUM, "-N": SH_NUM, "-q": "none" }, min: 1, max: 16 },
  tail: { flags: { "-n": SH_SNUM, "-c": SH_SNUM, "-N": SH_NUM, "-q": "none" }, min: 1, max: 16 },
  wc: { flags: { "-l": "none", "-w": "none", "-c": "none", "-m": "none", "-L": "none" }, min: 1, max: 16 },
  sort: { flags: { "-r": "none", "-n": "none", "-u": "none", "-f": "none", "-b": "none", "-d": "none", "-g": "none", "-h": "none", "-V": "none", "-s": "none", "-k": /^\d{1,3}(,\d{1,3})?[A-Za-z]{0,3}$/, "-t": /^[^\x00-\x1f]$/ }, min: 1, max: 16 },
  uniq: { flags: { "-c": "none", "-d": "none", "-u": "none", "-i": "none" }, min: 1, max: 1 },
  cut: { flags: { "-d": /^[^\x00-\x1f]$/, "-f": SH_RANGE, "-c": SH_RANGE, "-s": "none" }, min: 1, max: 16 },
  diff: { flags: { "-u": "none", "-q": "none", "-w": "none", "-b": "none", "-B": "none", "-i": "none", "-U": SH_NUM }, min: 2, max: 2 },
  stat: { flags: { "-c": /^[%A-Za-z0-9 :._-]{0,64}$/ }, min: 1, max: 16 },
}

const FIND_PRIMARIES: Record<string, "none" | "path" | RegExp> = {
  "-name": SH_ANY, "-iname": SH_ANY, "-path": SH_ANY, "-ipath": SH_ANY, "-wholename": SH_ANY,
  "-type": /^[fdl]$/, "-maxdepth": SH_NUM, "-mindepth": SH_NUM, "-size": /^[+-]?\d{1,9}[ckMG]?$/,
  "-mtime": SH_SNUM, "-mmin": SH_SNUM, "-newer": "path",
  "-empty": "none", "-print": "none", "-print0": "none", "-not": "none", "-and": "none", "-or": "none", "-a": "none", "-o": "none",
}

const RG_FLAGS: FlagTable = {
  "-i": "none", "-n": "none", "-w": "none", "-F": "none", "-l": "none", "-c": "none", "-v": "none", "-S": "none", "-s": "none", "-H": "none", "-I": "none",
  "--files": "none", "--hidden": "none", "--no-ignore": "none", "--json": "none", "--no-heading": "none", "--heading": "none", "--line-number": "none", "--no-line-number": "none",
  "--files-with-matches": "none", "--files-without-match": "none", "--count": "none", "--ignore-case": "none", "--smart-case": "none", "--fixed-strings": "none",
  "--word-regexp": "none", "--invert-match": "none", "--stats": "none",
  "-A": SH_NUM, "-B": SH_NUM, "-C": SH_NUM, "-m": SH_NUM, "--max-depth": SH_NUM, "--max-count": SH_NUM,
  "-g": /^[^\x00-\x1f]{1,200}$/, "--glob": /^[^\x00-\x1f]{1,200}$/, "-t": /^[a-z0-9]{1,20}$/, "--type": /^[a-z0-9]{1,20}$/, "-T": /^[a-z0-9]{1,20}$/, "--type-not": /^[a-z0-9]{1,20}$/,
  "-e": SH_ANY, "--regexp": SH_ANY,
}

const GIT_REV = /^[A-Za-z0-9._\/@^~:{}+,-]{1,200}$/
const GIT_SUBS: Record<string, { flags: FlagTable; inject: string[]; positional: "path" | "rev" | "none"; maxPos: number }> = {
  status: { flags: { "-s": "none", "-b": "none", "--short": "none", "--branch": "none", "--porcelain": "none" }, inject: [], positional: "path", maxPos: 16 },
  diff: { flags: { "--stat": "none", "--name-only": "none", "--name-status": "none", "--cached": "none", "--staged": "none", "--no-color": "none", "--shortstat": "none", "--numstat": "none", "-w": "none", "-b": "none", "-U": SH_NUM }, inject: ["--no-ext-diff", "--no-textconv"], positional: "rev", maxPos: 16 },
  log: { flags: { "--oneline": "none", "--stat": "none", "--name-only": "none", "--name-status": "none", "--graph": "none", "--decorate": "none", "--no-color": "none", "-n": SH_NUM, "-N": SH_NUM, "--max-count": SH_NUM, "--author": /^[\w .@<>+-]{1,100}$/, "--pretty": /^(oneline|short|medium|full|fuller)$/ }, inject: ["--no-ext-diff", "--no-textconv"], positional: "rev", maxPos: 16 },
  show: { flags: { "--stat": "none", "--name-only": "none", "--name-status": "none", "--no-color": "none", "-s": "none" }, inject: ["--no-ext-diff", "--no-textconv"], positional: "rev", maxPos: 4 },
  branch: { flags: { "-a": "none", "-r": "none", "-v": "none", "--list": "none" }, inject: [], positional: "none", maxPos: 0 },
  "rev-parse": { flags: { "--show-toplevel": "none", "--abbrev-ref": "none", "--short": "none", "--is-inside-work-tree": "none", "--git-dir": "none" }, inject: [], positional: "rev", maxPos: 4 },
  "ls-files": { flags: { "-s": "none", "-m": "none", "-o": "none", "-c": "none", "-d": "none", "--others": "none", "--modified": "none", "--cached": "none", "--stage": "none", "--exclude-standard": "none", "--deleted": "none" }, inject: [], positional: "path", maxPos: 16 },
}

const SHELL_BIN_DIRS = ["/usr/bin/"]
const shellResolveBin = (name: string): string => {
  const abs = "/usr/bin/" + name
  let real: string
  try {
    real = fs.realpathSync(abs)
  } catch {
    throw shellReject("SHELL_BINARY_UNAVAILABLE", `${name} is not installed on this host`)
  }
  if (!SHELL_BIN_DIRS.some((d) => real.startsWith(d)) || path.basename(real) !== name) {
    throw shellReject("SHELL_BINARY_UNAVAILABLE", `${name} does not resolve to a plain binary in /usr/bin`)
  }
  return real
}

function shellPlan(cwdIn: string, params: { command: unknown; timeout?: unknown; workdir?: unknown }): ShellPlan {
  const cwdReal = fs.realpathSync(cwdIn)
  let cwd = cwdReal
  if (params.workdir !== undefined) {
    if (typeof params.workdir !== "string" || params.workdir.length === 0) throw shellReject("INVALID_ARGS", "workdir must be a non-empty string")
    const w = shellInside(cwdReal, params.workdir)
    let st: fs.Stats
    try {
      st = fs.statSync(w)
    } catch {
      throw shellReject("SHELL_PATH_NOT_ALLOWED", `workdir does not exist: ${params.workdir.slice(0, 200)}`)
    }
    if (!st.isDirectory()) throw shellReject("SHELL_PATH_NOT_ALLOWED", "workdir is not a directory")
    cwd = fs.realpathSync(w)
  }
  let timeoutMs = SHELL_DEFAULT_MS
  if (params.timeout !== undefined) {
    if (typeof params.timeout !== "number" || !Number.isInteger(params.timeout) || params.timeout < 1 || params.timeout > SHELL_MAX_MS) {
      throw shellReject("INVALID_ARGS", `timeout must be an integer number of milliseconds from 1 to ${SHELL_MAX_MS}`)
    }
    timeoutMs = params.timeout
  }
  const words = shellTokenize(params.command)
  const name = words[0]!
  if (name.includes("=")) throw shellReject("SHELL_SYNTAX_NOT_ALLOWED", "environment assignments are not available")
  if (!/^[a-z][a-z0-9-]{0,20}$/.test(name)) throw shellReject("SHELL_BINARY_NOT_ALLOWED", `${name.slice(0, 60)} is not an allowed command (give a bare command name, not a path)`)
  const rest = words.slice(1)
  const env: Record<string, string> = {
    PATH: "/usr/bin:/bin",
    HOME: "/nonexistent",
    LANG: "C.UTF-8",
    TERM: "dumb",
    NO_COLOR: "1",
  }
  if (name === "python3") return pyPlan(cwdReal, cwd, rest, timeoutMs, params.timeout !== undefined, env)
  let argv: string[]
  const pathsOf = (list: string[]) => list.map((p) => shellInside(cwd, p))
  if (Object.hasOwn(SIMPLE_BINS, name)) {
    const spec = SIMPLE_BINS[name]!
    const bin = shellResolveBin(name)
    const { flags, pos, afterDashes } = shellParseFlags(name, spec.flags, rest)
    const files = [...pos, ...afterDashes]
    if (files.length < spec.min || files.length > spec.max) throw shellReject("SHELL_ARG_NOT_ALLOWED", `${name}: expected ${spec.min === spec.max ? spec.min : `${spec.min} to ${spec.max}`} path argument(s)`)
    pathsOf(files)
    const flagArgs = flags.flatMap(([f, v]) => (v === undefined ? [f] : [f === "-N" ? `-${v}` : f, ...(f === "-N" ? [] : [v])]))
    argv = [...flagArgs, ...(files.length > 0 ? ["--", ...files] : name === "ls" ? ["--", "."] : [])]
    return finish(bin, argv)
  }
  if (name === "find") {
    const bin = shellResolveBin("find")
    const starts: string[] = []
    let i = 0
    while (i < rest.length && !rest[i]!.startsWith("-")) {
      starts.push(rest[i]!)
      i++
    }
    pathsOf(starts)
    const expr: string[] = []
    while (i < rest.length) {
      const t = rest[i]!
      i++
      const rule = Object.hasOwn(FIND_PRIMARIES, t) ? FIND_PRIMARIES[t] : undefined
      if (rule === undefined) throw shellReject("SHELL_ARG_NOT_ALLOWED", `find: ${t.slice(0, 40)} is not allowed (no -exec, -delete, -fprint, -ok or anything that writes or runs commands)`)
      expr.push(t)
      if (rule === "none") continue
      if (i >= rest.length) throw shellReject("SHELL_ARG_NOT_ALLOWED", `find: ${t} needs a value`)
      const v = rest[i]!
      i++
      if (rule === "path") shellInside(cwd, v)
      else if (!rule.test(v)) throw shellReject("SHELL_ARG_NOT_ALLOWED", `find: this value for ${t} is not allowed`)
      expr.push(v)
    }
    argv = [...(starts.length > 0 ? starts : ["."]), ...expr]
    return finish(bin, argv)
  }
  if (name === "rg") {
    const bin = shellResolveBin("rg")
    const { flags, pos, afterDashes } = shellParseFlags("rg", RG_FLAGS, rest)
    const all = [...pos, ...afterDashes]
    const patterns = flags.filter(([f]) => f === "-e" || f === "--regexp").map(([, v]) => v!)
    const filesMode = flags.some(([f]) => f === "--files")
    let paths = all
    if (patterns.length === 0 && !filesMode) {
      if (all.length === 0) throw shellReject("INVALID_ARGS", "rg: a pattern is required")
      patterns.push(all[0]!)
      paths = all.slice(1)
    }
    if (paths.length > 16) throw shellReject("SHELL_ARG_NOT_ALLOWED", "rg: at most 16 paths")
    pathsOf(paths)
    const flagArgs = flags.filter(([f]) => f !== "-e" && f !== "--regexp").flatMap(([f, v]) => (v === undefined ? [f] : [f, v]))
    argv = ["--no-config", "--no-follow", ...flagArgs, ...patterns.flatMap((p) => ["-e", p]), "--", ...(paths.length > 0 ? paths : ["."])]
    return finish(bin, argv)
  }
  if (name === "git") {
    const bin = shellResolveBin("git")
    const sub = rest[0]
    if (sub === undefined || !Object.hasOwn(GIT_SUBS, sub)) {
      throw shellReject("SHELL_ARG_NOT_ALLOWED", `git: only ${Object.keys(GIT_SUBS).join(", ")} are available (read-only; no global options such as -c)`)
    }
    const spec = GIT_SUBS[sub]!
    const { flags, pos, afterDashes } = shellParseFlags("git " + sub, spec.flags, rest.slice(1))
    if (spec.positional === "none" && pos.length + afterDashes.length > 0) throw shellReject("SHELL_ARG_NOT_ALLOWED", `git ${sub}: no positional arguments are allowed`)
    if (pos.length + afterDashes.length > spec.maxPos) throw shellReject("SHELL_ARG_NOT_ALLOWED", `git ${sub}: too many arguments`)
    for (const p of pos) {
      if (spec.positional !== "path" && !GIT_REV.test(p)) throw shellReject("SHELL_ARG_NOT_ALLOWED", `git ${sub}: this revision or path is not allowed`)
      shellInside(cwd, p, true)
    }
    for (const p of afterDashes) shellInside(cwd, p, true)
    // The repository must really live in the workspace: a .git file (gitdir: pointer) or a symlinked .git is refused.
    const gitDir = path.join(cwd, ".git")
    let gst: fs.Stats
    try {
      gst = fs.lstatSync(gitDir)
    } catch {
      throw shellReject("SHELL_GIT_NO_REPO", "git: the working directory has no .git directory")
    }
    if (!gst.isDirectory()) throw shellReject("SHELL_GIT_GITDIR_REFUSED", "git: .git must be a real directory inside the workspace (gitdir pointers and symlinks are refused)")
    env["GIT_DIR"] = gitDir
    env["GIT_WORK_TREE"] = cwd
    env["GIT_CEILING_DIRECTORIES"] = path.dirname(cwd)
    env["GIT_CONFIG_NOSYSTEM"] = "1"
    env["GIT_CONFIG_GLOBAL"] = "/dev/null"
    env["GIT_CONFIG_COUNT"] = "2"
    env["GIT_CONFIG_KEY_0"] = "core.fsmonitor"
    env["GIT_CONFIG_VALUE_0"] = "false"
    env["GIT_CONFIG_KEY_1"] = "core.pager"
    env["GIT_CONFIG_VALUE_1"] = "cat"
    env["GIT_OPTIONAL_LOCKS"] = "0"
    env["GIT_TERMINAL_PROMPT"] = "0"
    env["GIT_PAGER"] = "cat"
    const flagArgs = flags.flatMap(([f, v]) => (v === undefined ? [f] : f === "-N" ? [`-${v}`] : [f.startsWith("--") ? `${f}=${v}` : f, ...(f.startsWith("--") ? [] : [v])]))
    argv = ["--no-pager", sub, ...spec.inject, ...flagArgs, ...pos, ...(afterDashes.length > 0 ? ["--", ...afterDashes] : [])]
    return finish(bin, argv)
  }
  throw shellReject("SHELL_BINARY_NOT_ALLOWED", `${name.slice(0, 60)} is not an allowed command. Allowed: ${[...Object.keys(SIMPLE_BINS), "find", "rg", "git (read-only)", "python3 (script.py or -m unittest/py_compile)"].join(", ")}`)

  function finish(bin: string, a: string[]): ShellPlan {
    return { bin, argv: a, cwd, env, timeoutMs, display: [path.basename(bin), ...a] }
  }
}

type ShellRun = { stdout: string; stderr: string; exit: number | null; signal: string | null; timedOut: boolean; truncated: boolean; flood: boolean; leftover: boolean; ms: number }

function spawnShell(plan: ShellPlan, abort: AbortSignal): Promise<ShellRun> {
  return new Promise((resolve, reject) => {
    const started = Date.now()
    let copyRoot: string | undefined
    let child: ReturnType<typeof spawn>
    if (plan.py) {
      try {
        copyRoot = pyCopyIn(plan.py.root)
      } catch (e) {
        reject(e)
        return
      }
      const inCopy = path.join(copyRoot, plan.py.rel)
      const secs = Math.max(1, Math.ceil(plan.timeoutMs / 1000))
      child = spawn("/usr/bin/sudo", ["-n", "-u", "hands_py", PY_HELPER, String(secs), inCopy, ...plan.py.args], { cwd: "/", env: plan.env, stdio: ["pipe", "pipe", "pipe"], detached: true, shell: false })
      child.stdin?.on("error", () => {}) // EPIPE when the helper is already gone must not crash the daemon
    } else {
      const limits = ["--cpu=60", "--as=1073741824", "--fsize=52428800", "--core=0", "--nofile=256", "--", plan.bin, ...plan.argv]
      child = spawn(PRLIMIT_BIN, limits, { cwd: plan.cwd, env: plan.env, stdio: ["ignore", "pipe", "pipe"], detached: true, shell: false })
    }
    const pid = child.pid
    const out: Buffer[] = []
    const err: Buffer[] = []
    let outBytes = 0
    let errBytes = 0
    let total = 0
    let truncated = false
    let flood = false
    let timedOut = false
    let leftover = false
    let finished = false
    const killGroup = (sig: NodeJS.Signals): boolean => {
      if (pid === undefined) return false
      // python3 runs as another user: ubuntu cannot signal it. Closing the helper's stdin tells it to stop (TERM, then KILL).
      if (plan.py) {
        try {
          child.stdin?.destroy()
        } catch {}
      }
      try {
        process.kill(-pid, sig)
        return true
      } catch {
        return false
      }
    }
    const take = (chunks: Buffer[], size: number, c: Buffer): number => {
      total += c.length
      if (size < SHELL_STREAM_CAP) {
        const keep = c.subarray(0, SHELL_STREAM_CAP - size)
        chunks.push(keep)
        if (keep.length < c.length) truncated = true
        size += keep.length
      } else truncated = true
      if (total > SHELL_FLOOD_BYTES && !flood) {
        flood = true
        shellStats.flood_kills++
        killGroup("SIGKILL")
      }
      return size
    }
    child.stdout!.on("data", (c: Buffer) => {
      outBytes = take(out, outBytes, c)
    })
    child.stderr!.on("data", (c: Buffer) => {
      errBytes = take(err, errBytes, c)
    })
    const termTimer = setTimeout(() => {
      timedOut = true
      shellStats.timeouts++
      killGroup("SIGTERM")
      setTimeout(() => killGroup("SIGKILL"), 2000).unref()
    }, plan.timeoutMs + (plan.py ? 4000 : 0))
    const onAbort = () => {
      killGroup("SIGTERM")
      setTimeout(() => killGroup("SIGKILL"), 2000).unref()
    }
    if (abort.aborted) onAbort()
    else abort.addEventListener("abort", onAbort, { once: true })
    const finish = (exit: number | null, signal: string | null) => {
      if (finished) return
      finished = true
      clearTimeout(termTimer)
      abort.removeEventListener("abort", onAbort)
      if (copyRoot) {
        try {
          fs.rmSync(copyRoot, { recursive: true, force: true })
        } catch {}
      }
      if (plan.py && exit === 124) timedOut = true
      const stderrText = Buffer.concat(err).toString("utf8")
      // For python3 the helper kills leftovers itself (the daemon cannot signal the hands_py group) and says so on stderr.
      if (plan.py && /\[hands-pyrun\] SHELL_LEFTOVER_KILLED/.test(stderrText)) leftover = true
      resolve({
        stdout: Buffer.concat(out).toString("utf8"),
        stderr: stderrText,
        exit,
        signal,
        timedOut,
        truncated,
        flood,
        leftover,
        ms: Date.now() - started,
      })
    }
    child.on("error", (e) => {
      err.push(Buffer.from(`spawn failed: ${String(e.message).slice(0, 200)}`))
      finish(null, null)
    })
    child.on("exit", (code, signal) => {
      // Anything still alive in the process group is killed now, and reported.
      if (killGroup("SIGKILL")) {
        leftover = true
        shellStats.killed_leftovers++
      }
      setTimeout(() => finish(code, signal), 3000).unref()
    })
    child.on("close", (code, signal) => finish(code, signal))
  })
}

const maskArg = (s: string) => s.replace(/((?:token|secret|passw\w*|key|auth\w*)=)[^\s]+/gi, "$1***").slice(0, 300)
const shellAudit = (entry: Record<string, unknown>) => {
  try {
    console.error(`[hands bash] ${JSON.stringify({ t: new Date().toISOString(), ...entry })}`)
  } catch {
    /* audit must never break a call */
  }
}

const ShellParameters = Schema.Struct({
  command: Schema.String.annotate({
    description:
      "ONE command to run, as plain words and quotes. There is no shell: no pipes, redirects, ;, &&, ||, $(), backticks, globs, env assignments or newlines. Use single quotes for literal text.",
  }),
  timeout: Schema.optional(Schema.Number).annotate({ description: "Timeout in milliseconds (default 30000, max 120000)." }),
  workdir: Schema.optional(Schema.String).annotate({ description: "Directory inside the working directory to run in (default: the working directory)." }),
  description: Schema.optional(Schema.String).annotate({ description: "Short description of what the command does." }),
})

const ShellHandsTool = Tool.define(
  "bash",
  Effect.gen(function* () {
    return {
      description:
        "Runs ONE allowlisted command inside the working directory, without a shell. Allowed: ls, cat, head, tail, wc, sort, uniq, cut, diff, stat, find (no -exec/-delete/-fprint), rg, and read-only git (status, diff, log, show, branch, rev-parse, ls-files). Every path must be inside the working directory. No pipes, redirects, chaining, substitution, globs, network clients or writers. python3 is the one interpreter, in two forms only: `python3 script.py [args]` (script inside the working directory) and `python3 -m unittest|py_compile ...`. It runs as an unprivileged user with no network on a throwaway copy of the working directory (at most 2000 files / 20 MiB), so nothing it writes is kept: print results to stdout. Extra arguments after the script name are passed through as plain text (spaces allowed; paths and flags are still checked). `-m py_compile` can only report failures: on a valid file it exits 1 with a Permission denied error on __pycache__ because the copy is read-only, so use it to find syntax errors, not to confirm validity. Symlinks are not copied; asyncio.run() does not work (no network or socket sends). CPU 30 s, 1 GiB memory; default timeout 15 s, max 60 s; a non-zero exit returns the traceback as output. For every other command: output is capped; default timeout 30 s, max 120 s. Rejections carry a stable code (SHELL_SYNTAX_NOT_ALLOWED, SHELL_BINARY_NOT_ALLOWED, SHELL_ARG_NOT_ALLOWED, OUTSIDE_WORKSPACE).",
      parameters: ShellParameters,
      execute: (args: Schema.Schema.Type<typeof ShellParameters>, ctx: Tool.Context) =>
        Effect.gen(function* () {
          const ins = yield* InstanceState.context
          let plan: ShellPlan
          try {
            plan = shellPlan(ins.directory, args)
          } catch (e) {
            if (e instanceof HandsError) shellAudit({ ws: ins.directory, verdict: e.code, command: maskArg(String(args.command)) })
            return yield* Effect.die(e)
          }
          if (shellRunning >= SHELL_GLOBAL_MAX) {
            shellAudit({ ws: ins.directory, verdict: "SHELL_BUSY", argv: plan.display.map(maskArg) })
            return yield* Effect.die(shellReject("SHELL_BUSY", `already ${SHELL_GLOBAL_MAX} shell commands running daemon-wide, retry`))
          }
          if (plan.py && pyRunning >= 1) {
            shellAudit({ ws: ins.directory, verdict: "SHELL_BUSY", argv: plan.display.map(maskArg) })
            return yield* Effect.die(shellReject("SHELL_BUSY", "another python3 run is in progress (one at a time, daemon-wide), retry"))
          }
          shellRunning++
          if (plan.py) pyRunning++
          shellStats.accepted++
          const run = yield* Effect.promise(() => spawnShell(plan, ctx.abort)).pipe(
            Effect.ensuring(
              Effect.sync(() => {
                shellRunning--
                if (plan.py) pyRunning--
              }),
            ),
          )
          shellAudit({
            ws: ins.directory,
            verdict: "run",
            argv: plan.display.map(maskArg),
            exit: run.exit,
            signal: run.signal,
            ms: run.ms,
            out_bytes: run.stdout.length,
            err_bytes: run.stderr.length,
            truncated: run.truncated,
            timed_out: run.timedOut,
            flood: run.flood,
            leftover_killed: run.leftover,
          })
          const parts = [run.stdout]
          if (run.stderr.length > 0) parts.push(`${run.stdout.length > 0 && !run.stdout.endsWith("\n") ? "\n" : ""}[stderr]\n${run.stderr}`)
          const notes: string[] = []
          if (run.timedOut) notes.push(`timed out after ${plan.timeoutMs} ms and was killed`)
          if (run.flood) notes.push(`killed: output went over ${SHELL_FLOOD_BYTES} bytes`)
          if (run.truncated) notes.push(`output capped at ${SHELL_STREAM_CAP} bytes per stream`)
          if (run.leftover) notes.push("SHELL_LEFTOVER_KILLED: background processes left by the command were killed")
          notes.push(run.signal ? `terminated by ${run.signal}` : `exit code ${run.exit}`)
          return {
            title: plan.display.join(" ").slice(0, 120),
            metadata: { exit: run.exit, signal: run.signal, timed_out: run.timedOut, truncated: run.truncated, flood_killed: run.flood, leftover_killed: run.leftover, ...(run.leftover ? { code: "SHELL_LEFTOVER_KILLED" } : {}), duration_ms: run.ms },
            output: `${parts.join("")}\n[${notes.join("; ")}]`,
          }
        }),
    }
  }),
)

// Registry of tools the daemon serves. edit is the only mutating tool and is gated by FileTime.
const SERVE_TOOLS: Record<
  string,
  { info: Effect.Effect<Tool.Info<any, any>, never, any>; stateful: boolean; usesLsp: boolean; mutating?: boolean }
> = {
  glob: { info: GlobTool as never, stateful: false, usesLsp: false },
  grep: { info: GrepTool as never, stateful: false, usesLsp: false },
  write: { info: WriteTool as never, stateful: true, usesLsp: true, mutating: true },
  apply_patch: { info: ApplyPatchTool as never, stateful: true, usesLsp: true, mutating: true },
  lsp_diagnostics: { info: LspDiagnosticsTool as never, stateful: true, usesLsp: true },
  read: { info: ReadTool as never, stateful: true, usesLsp: true },
  edit: { info: EditTool as never, stateful: true, usesLsp: true, mutating: true },
  todowrite: { info: TodoWriteTool as never, stateful: true, usesLsp: false },
  skill: { info: SkillTool as never, stateful: false, usesLsp: false },
  bash: { info: ShellHandsTool as never, stateful: false, usesLsp: false, mutating: true },
  invalid: { info: InvalidTool as never, stateful: false, usesLsp: false },
  webfetch: { info: WebFetchTool as never, stateful: false, usesLsp: false },
}

interface Slot {
  cwd: string
  ctx: InstanceContext
  lastUsed: number
  inFlight: number
  tail: Promise<unknown>
  lspServers: number
  // Set when a call hit the hard wall-clock cap: its work may still be running, so the slot is reset
  // (disposed) once no request is in flight, and requests that reach it meanwhile fail fast.
  poisoned: boolean
  // True once an MCP operation touched this workspace (its MCP state is built lazily, on first use).
  mcpActive: boolean
  mcpServers: number
}

const SKIP_LSP_TOOLS = new Set(["edit", "write", "apply_patch"])
const withSkipLsp = (schema: Record<string, unknown>): Record<string, unknown> => {
  const props = (schema["properties"] ?? {}) as Record<string, unknown>
  return {
    ...schema,
    properties: {
      ...props,
      skip_lsp: {
        type: "boolean",
        description:
          "Optional. true skips the post-write language-server wait (no tsserver spawn, no *_APPLIED_UNVERIFIED from a missing tsconfig). Run lsp_diagnostics yourself afterwards.",
      },
    },
  }
}

interface ServeOpts {
  socket: string
  maxInstances: number
  idleTtlMs: number
  defaultTimeoutMs: number
}

interface Response {
  id: unknown
  ok: boolean
  result: unknown
  error: { code: string; message: string; retryable: boolean } | null
  duration_ms: number
}

const slog = (message: string) => {
  process.stderr.write(`[hands ${new Date().toISOString()}] ${message}\n`)
}

// All descendants of this process (children, grandchildren such as tsserver), one pass over /proc.
function childPids(): number[] {
  const byParent = new Map<number, number[]>()
  try {
    for (const name of fs.readdirSync("/proc")) {
      if (!/^\d+$/.test(name)) continue
      try {
        const stat = fs.readFileSync(`/proc/${name}/stat`, "utf8")
        const rest = stat.slice(stat.lastIndexOf(")") + 2).split(" ")
        const ppid = Number(rest[1])
        const list = byParent.get(ppid)
        if (list) list.push(Number(name))
        else byParent.set(ppid, [Number(name)])
      } catch {
        // process exited while scanning
      }
    }
  } catch {
    // /proc not readable
  }
  const out: number[] = []
  const queue = [process.pid]
  while (queue.length > 0) {
    const next = queue.shift() as number
    for (const child of byParent.get(next) ?? []) {
      out.push(child)
      queue.push(child)
    }
  }
  return out
}

// cgroup v2 memory of the daemon's own cgroup, when readable. Null fields when absent (not under cgroup v2, or hidden).
function cgroupMemory(): { memory_current_mb: number | null; memory_max_mb: number | null } {
  const readNum = (file: string): number | null => {
    try {
      const raw = fs.readFileSync(file, "utf8").trim()
      if (!/^\d+$/.test(raw)) return null
      return round1(Number(raw) / 1048576)
    } catch {
      return null
    }
  }
  try {
    const line = fs.readFileSync("/proc/self/cgroup", "utf8").split("\n").find((l) => l.startsWith("0::"))
    if (!line) return { memory_current_mb: null, memory_max_mb: null }
    const dir = path.join("/sys/fs/cgroup", line.slice(3).trim())
    return { memory_current_mb: readNum(path.join(dir, "memory.current")), memory_max_mb: readNum(path.join(dir, "memory.max")) }
  } catch {
    return { memory_current_mb: null, memory_max_mb: null }
  }
}

function rssMb(pid: number): number {
  try {
    const status = fs.readFileSync(`/proc/${pid}/status`, "utf8")
    const match = /VmRSS:\s+(\d+)\s+kB/.exec(status)
    return match ? Number(match[1]) / 1024 : 0
  } catch {
    return 0
  }
}

const round1 = (n: number) => Math.round(n * 10) / 10
// Phase 2A: grep output cap (bytes), same 50 KB budget as read.
const GREP_OUTPUT_CAP = 50 * 1024
// Phase 2B: largest content one write call or one patch may carry.
const WRITE_MAX_BYTES = 2 * 1024 * 1024
const PATCH_MAX_BYTES = 1024 * 1024
const RETRYABLE_CODES = new Set(["LSP_UNAVAILABLE", "DIAGNOSTICS_PENDING", "MCP_SERVER_FAILED", "SHELL_BUSY"])
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

function classify(cause: Cause.Cause<unknown>): { code: string; message: string; retryable: boolean } {
  const err = Cause.squash(cause)
  if (err instanceof HandsError) return { code: err.code, message: err.message, retryable: RETRYABLE_CODES.has(err.code) }
  if (err instanceof PermissionV1.RejectedError) {
    return { code: "PERMISSION_DENIED", message: "tool asked for a permission hands mode does not allow", retryable: false }
  }
  const text = Cause.pretty(cause)
  if (err instanceof HttpClientError.HttpClientError && err.reason._tag === "TransportError" && err.reason.cause instanceof FetchError) {
    const fe = err.reason.cause
    return { code: fe.code, message: fe.message, retryable: fe.code === "FETCH_TIMEOUT" || fe.code === "FETCH_DNS_FAILED" }
  }
  const fetchHit = FETCH_CODES.exec(text)
  if (fetchHit && fetchHit[1] !== "SEARCH_UNAVAILABLE") {
    const m = text.length > 4000 ? text.slice(0, 4000) + "..." : text
    return { code: fetchHit[1]!, message: m, retryable: fetchHit[1] === "FETCH_TIMEOUT" || fetchHit[1] === "FETCH_DNS_FAILED" }
  }
  if (/Request timed out/.test(text)) return { code: "FETCH_TIMEOUT", message: text.slice(0, 4000), retryable: true }
  const known = /\b(LSP_UNAVAILABLE|DIAGNOSTICS_PENDING|FILE_NOT_FOUND|OUTSIDE_WORKSPACE)\b/.exec(text)
  const message = text.length > 4000 ? text.slice(0, 4000) + "..." : text
  if (known) return { code: known[1], message, retryable: known[1] === "LSP_UNAVAILABLE" || known[1] === "DIAGNOSTICS_PENDING" }
  if (/Skill "[^"]*" not found/.test(text)) return { code: "SKILL_NOT_FOUND", message, retryable: false }
  if (/timed out after/.test(text)) return { code: "TIMEOUT", message, retryable: true }
  if (/apply_patch verification failed|patch rejected/i.test(text)) return { code: "PATCH_DOES_NOT_APPLY", message, retryable: false }
  if (/invalid arguments/i.test(text) || /Ripgrep\.InvalidPatternError/.test(text)) return { code: "INVALID_ARGS", message, retryable: false }
  return { code: "TOOL_ERROR", message, retryable: false }
}

async function probeSocket(socketPath: string): Promise<"active" | "stale" | "unknown"> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve("unknown"), 2000)
    const done = (value: "active" | "stale" | "unknown") => {
      clearTimeout(timer)
      resolve(value)
    }
    Bun.connect({
      unix: socketPath,
      socket: {
        open(socket) {
          socket.end()
          done("active")
        },
        data() {},
        close() {},
        error() {},
        connectError(_socket, error) {
          const code = (error as { code?: string }).code
          done(code === "ECONNREFUSED" || code === "ENOENT" ? "stale" : "unknown")
        },
      },
    }).catch((error: { code?: string }) => {
      done(error?.code === "ECONNREFUSED" || error?.code === "ENOENT" ? "stale" : "unknown")
    })
  })
}

// Fail closed on a live socket (EADDRINUSE). Unlink only a stale socket (ECONNREFUSED).
async function prepareSocket(socketPath: string): Promise<void> {
  if (!path.isAbsolute(socketPath)) throw new HandsError("BAD_SOCKET", "--socket must be an absolute path")
  if (!fs.existsSync(path.dirname(socketPath))) {
    throw new HandsError("BAD_SOCKET", `socket directory does not exist: ${path.dirname(socketPath)}`)
  }
  let stat: fs.Stats | undefined
  try {
    stat = fs.lstatSync(socketPath)
  } catch {
    stat = undefined
  }
  if (!stat) return
  if (!stat.isSocket()) throw new HandsError("BAD_SOCKET", `${socketPath} exists and is not a socket`)
  const state = await probeSocket(socketPath)
  if (state === "active") throw new HandsError("EADDRINUSE", `another daemon is listening on ${socketPath}`)
  if (state === "unknown") throw new HandsError("BAD_SOCKET", `could not tell if ${socketPath} is live, failing closed`)
  fs.unlinkSync(socketPath)
  slog(`removed stale socket ${socketPath}`)
}

const LLM_ENV = /(_API_KEY$|_API_TOKEN$|^OPENAI|^ANTHROPIC|^OPENROUTER|^GEMINI|^GOOGLE_GENERATIVE|^AZURE_|^MISTRAL|^GROQ|^XAI|^DEEPSEEK|^AWS_BEARER)/

async function runServe(flags: Record<string, string>): Promise<void> {
  const int = (name: string, fallback: number) => {
    const raw = flags[name]
    if (raw === undefined) return fallback
    const n = Number(raw)
    if (!Number.isInteger(n) || n <= 0) throw new HandsError("BAD_FLAG", `--${name} must be a positive integer`)
    return n
  }
  const socketPath = flags["socket"]
  if (!socketPath || socketPath === "true") throw new HandsError("BAD_FLAG", "serve requires --socket")
  const opts: ServeOpts = {
    socket: socketPath,
    maxInstances: int("max-instances", 3),
    idleTtlMs: int("idle-ttl-ms", 1_800_000),
    defaultTimeoutMs: int("default-timeout-ms", 30_000),
  }

  // No keys, no providers, no downloads. Set before any layer is built.
  process.env["OPENCODE_DISABLE_LSP_DOWNLOAD"] = "true"
  for (const key of Object.keys(process.env)) {
    if (LLM_ENV.test(key)) delete process.env[key]
  }
  const xdgConfig = process.env["XDG_CONFIG_HOME"]
  if (xdgConfig) {
    const configDir = path.join(xdgConfig, "opencode")
    const configFile = path.join(configDir, "opencode.json")
    if (!fs.existsSync(configFile)) {
      fs.mkdirSync(configDir, { recursive: true })
      fs.writeFileSync(configFile, "{}\n")
    }
  }

  try {
    const loaded = readMcpConfig()
    mcpConfig = loaded.config
    slog(`mcp config: ${Object.keys(mcpConfig).length} server(s) [${Object.keys(mcpConfig).join(",")}], rejected [${loaded.rejected.join(",")}]`)
  } catch (error) {
    slog(`mcp config not loaded, MCP stays empty: ${error instanceof Error ? error.message : String(error)}`)
  }

  await prepareSocket(opts.socket)

  const runtime = ManagedRuntime.make(ServeLayer)
  const slots = new Map<string, Slot>()
  const controllers = new Set<AbortController>()
  let reloading = false
  const startedAt = Date.now()
  let shuttingDown = false

  // One lock serialises slot creation, eviction and sweep, so the LRU cap is exact.
  let lock: Promise<unknown> = Promise.resolve()
  const withLock = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = lock.then(fn, fn)
    lock = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  // 2H counters (cumulative since daemon start) and fileTimes retention across WALL resets.
  const counters = { evictions_lru: 0, evictions_ttl: 0, evictions_explicit: 0, slot_resets: 0 }
  const errorsByCode = new Map<string, number>()
  // fileTimes of a slot reset after a WALL timeout stay for this long (the idle TTL) so the driver need not re-read;
  // assertFresh still checks mtime, size and sha256 on disk before every write.
  const retainedFileTimes = new Map<string, number>()
  type DisposeReason = "lru" | "ttl" | "explicit" | "reset"
  const disposeSlot = async (slot: Slot, reason: DisposeReason = "explicit") => {
    const before = childPids()
    slots.delete(slot.cwd)
    if (reason === "reset") {
      counters.slot_resets++
      if (fileTimes.has(sessionIdFor(slot.cwd))) retainedFileTimes.set(sessionIdFor(slot.cwd), Date.now())
    } else {
      fileTimes.delete(sessionIdFor(slot.cwd))
      retainedFileTimes.delete(sessionIdFor(slot.cwd))
      if (reason === "lru") counters.evictions_lru++
      else if (reason === "ttl") counters.evictions_ttl++
      else counters.evictions_explicit++
    }
    todoLists.delete(sessionIdFor(slot.cwd))
    await disposeInstance(slot.cwd)
    Bun.gc(false)
    const othersUseLsp = [...slots.values()].some((s) => s.lspServers > 0 || s.mcpServers > 0 || s.inFlight > 0)
    let after = childPids()
    let killed: number[] = []
    if (!othersUseLsp) {
      for (let i = 0; i < 40 && after.length > 0; i++) {
        await sleep(50)
        after = childPids()
      }
      if (after.length > 0) {
        killed = after
        for (const pid of after) {
          try {
            process.kill(pid, "SIGKILL")
          } catch {
            // already gone
          }
        }
        slog(`evict ${slot.cwd}: child pids ${after.join(",")} survived dispose, sent SIGKILL`)
      }
    }
    slog(`evicted ${slot.cwd} (children ${before.length} -> ${after.length})`)
    return { children_before: before.length, children_after: after.length, killed_pids: killed }
  }

  // Returns a slot with inFlight already incremented. Caller must release().
  const acquire = (cwd: string) =>
    withLock(async () => {
      let slot = slots.get(cwd)
      if (slot && slot.poisoned && slot.inFlight === 0) {
        await disposeSlot(slot, "reset")
        slot = undefined
      }
      if (!slot) {
        if (slots.size >= opts.maxInstances) {
          const idle = [...slots.values()].filter((s) => s.inFlight === 0).sort((a, b) => a.lastUsed - b.lastUsed)
          if (idle.length === 0) {
            throw new HandsError("CAPACITY_EXCEEDED", `all ${opts.maxInstances} workspace slots are busy, retry later`)
          }
          await disposeSlot(idle[0], "lru")
        }
        slot = {
          cwd,
          ctx: makeInstanceContext(cwd),
          lastUsed: Date.now(),
          inFlight: 0,
          tail: Promise.resolve(),
          lspServers: 0,
          poisoned: false,
          mcpActive: false,
          mcpServers: 0,
        }
        slots.set(cwd, slot)
      }
      slot.inFlight++
      slot.lastUsed = Date.now()
      return slot
    })

  const release = (slot: Slot) => {
    slot.inFlight--
    slot.lastUsed = Date.now()
  }

  // Release a slot; if a hard cap poisoned it and nothing else is in flight, reset it so the abandoned
  // work cannot overlap the next request.
  const finishSlot = (slot: Slot) => {
    release(slot)
    if (slot.poisoned && slot.inFlight === 0 && !shuttingDown) {
      void withLock(async () => {
        if (slots.get(slot.cwd) === slot && slot.inFlight === 0) await disposeSlot(slot, slot.poisoned ? "reset" : "explicit")
      }).catch((error) => slog(`reset of ${slot.cwd} failed: ${String(error)}`))
    }
  }

  // Concurrency 1 per canonical cwd. Different cwds run in parallel.
  const runSerial = <T>(slot: Slot, fn: () => Promise<T>): Promise<T> => {
    const run = slot.tail.then(fn, fn)
    slot.tail = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  const refreshLsp = async (slot: Slot) => {
    const exit = await runtime.runPromiseExit(
      LSP.Service.use((lsp) => lsp.status()).pipe(Effect.provideService(InstanceRef, slot.ctx)) as never,
    )
    if (Exit.isSuccess(exit)) slot.lspServers = (exit.value as unknown[]).length
  }

  const refreshMcp = async (slot: Slot) => {
    if (slot.poisoned) return
    const run = runtime.runPromiseExit(
      MCP.Service.use((svc) => svc.status()).pipe(Effect.provideService(InstanceRef, slot.ctx)) as never,
    )
    let timer: ReturnType<typeof setTimeout> | undefined
    const cap = new Promise<"WALL">((resolve) => {
      timer = setTimeout(() => resolve("WALL"), 5000)
    })
    const exit = await Promise.race([run, cap]).finally(() => timer && clearTimeout(timer))
    if (exit === "WALL") {
      slot.poisoned = true
      void run.catch(() => {})
      return
    }
    if (Exit.isSuccess(exit)) {
      const st = exit.value as Record<string, { status: string }>
      slot.mcpServers = Object.values(st).filter((x) => x.status === "connected").length
    }
  }

  // Run one MCP management effect inside the slot's instance with a hard wall-clock cap.
  const MCP_OP_WALL_MS = 40_000
  const mcpRun = async (
    slot: Slot,
    effect: Effect.Effect<unknown, unknown, any>,
  ): Promise<{ ok: true; value: unknown } | { ok: false; error: { code: string; message: string; retryable: boolean } }> => {
    // Runs inside runSerial. A poisoned slot is being reset: refuse instead of running over abandoned work.
    if (slot.poisoned) {
      return { ok: false, error: { code: "SLOT_RESET", message: `${slot.cwd} is being reset after a timeout, retry`, retryable: true } }
    }
    if (shuttingDown) return { ok: false, error: { code: "SHUTTING_DOWN", message: "daemon is shutting down", retryable: true } }
    slot.mcpActive = true
    const abort = new AbortController()
    controllers.add(abort)
    let timer: ReturnType<typeof setTimeout> | undefined
    const wall = new Promise<"WALL">((resolve) => {
      timer = setTimeout(() => resolve("WALL"), MCP_OP_WALL_MS)
    })
    try {
      const run = runtime.runPromiseExit(
        effect.pipe(Effect.provideService(InstanceRef, slot.ctx)) as never,
        { signal: abort.signal } as never,
      )
      const exit = await Promise.race([run, wall])
      if (exit === "WALL") {
        slot.poisoned = true
        void run.catch(() => {})
        abort.abort()
        return { ok: false, error: { code: "TIMEOUT", message: `MCP operation hit the ${MCP_OP_WALL_MS} ms wall cap`, retryable: true } }
      }
      // Count live children whatever the outcome (lazy init can connect some servers and fail on another).
      await refreshMcp(slot).catch(() => {})
      if (Exit.isSuccess(exit)) return { ok: true, value: exit.value }
      if (shuttingDown) return { ok: false, error: { code: "SHUTTING_DOWN", message: "daemon is shutting down", retryable: true } }
      return { ok: false, error: classify(exit.cause as Cause.Cause<unknown>) }
    } finally {
      if (timer) clearTimeout(timer)
      controllers.delete(abort)
      abort.abort()
    }
  }

  // Caps GrepTool output at GREP_OUTPUT_CAP bytes and says so in the text and the metadata.
  const capGrepOutput = (value: unknown): unknown => {
    const v = value as { output?: unknown; metadata?: Record<string, unknown> } | undefined
    if (!v || typeof v.output !== "string") return value
    const bytes = Buffer.byteLength(v.output, "utf8")
    if (bytes <= GREP_OUTPUT_CAP) return value
    const kept = Buffer.from(v.output, "utf8").subarray(0, GREP_OUTPUT_CAP).toString("utf8")
    return {
      ...v,
      output: `${kept}\n\n(Output capped at ${GREP_OUTPUT_CAP} bytes of ${bytes}. Use a more specific path, include or pattern.)`,
      metadata: { ...(v.metadata ?? {}), truncated: true, output_capped: true },
    }
  }

  const execTool = async (
    toolName: string,
    slot: Slot,
    timeoutMs: number,
    rawArgs: unknown,
  ): Promise<{ ok: true; result: unknown } | { ok: false; error: { code: string; message: string; retryable: boolean } }> => {
    const isMcp = toolName.startsWith("mcp__")
    const entry = isMcp ? undefined : SERVE_TOOLS[toolName]
    if (!isMcp && !entry) return { ok: false, error: { code: "UNKNOWN_TOOL", message: `unknown tool: ${toolName}`, retryable: false } }
    // skip_lsp (2H): honoured on edit, write and apply_patch only, stripped before the tool's own schema sees the args.
    let skipLsp = false
    if (typeof rawArgs === "object" && rawArgs !== null && !Array.isArray(rawArgs) && Object.hasOwn(rawArgs, "skip_lsp")) {
      const { skip_lsp: skipRaw, ...restArgs } = rawArgs as Record<string, unknown>
      if (typeof skipRaw !== "boolean") return { ok: false, error: { code: "INVALID_ARGS", message: "skip_lsp must be a boolean", retryable: false } }
      if (!SKIP_LSP_TOOLS.has(toolName)) {
        return { ok: false, error: { code: "INVALID_ARGS", message: "skip_lsp only applies to edit, write and apply_patch", retryable: false } }
      }
      skipLsp = skipRaw
      rawArgs = restArgs
    }
    // Requested absolute paths (not resolved) of files this call creates (write, apply_patch add). Their write goes through
    // O_CREAT|O_EXCL|O_NOFOLLOW on parent-realpath + the unresolved basename, so a symlink planted at that name after the
    // pre-checks (to anywhere, including an existing file inside the workspace) fails instead of being followed.
    const exclNew = new Set<string>()
    // FileTime guard for read and edit (runs before the tool, on the canonical path).
    let afterRun: ((ok: boolean) => { code: string; message: string } | void) | undefined
    let editHook: ((filepath: unknown) => void) | undefined
    let patchHook: ((metadata: unknown) => void) | undefined
    // Set only when the FileTime re-check inside EditTool's per-file lock passed, i.e. the write was allowed to proceed.
    let editApproved = false
    if (toolName === "webfetch") {
      const args = (typeof rawArgs === "object" && rawArgs !== null ? rawArgs : {}) as Record<string, unknown>
      try {
        checkFetchUrl(args["url"])
      } catch (e) {
        if (e instanceof FetchError) return { ok: false as const, error: { code: e.code, message: e.message, retryable: false } }
        throw e
      }
    }
    if (toolName === "todowrite" || toolName === "skill") {
      const args = (typeof rawArgs === "object" && rawArgs !== null ? rawArgs : {}) as Record<string, unknown>
      const bad = (code: string, message: string) => ({ ok: false as const, error: { code, message, retryable: false } })
      if (toolName === "todowrite") {
        const todos = args["todos"]
        if (!Array.isArray(todos)) return bad("INVALID_ARGS", "todos must be an array")
        if (todos.length > TODO_MAX_ITEMS) return bad("TODO_TOO_MANY", `at most ${TODO_MAX_ITEMS} todos`)
        for (const t of todos) {
          if (typeof t !== "object" || t === null || typeof (t as { content?: unknown }).content !== "string") return bad("INVALID_ARGS", "each todo needs a string content")
          if ((t as { content: string }).content.length > TODO_MAX_CONTENT) return bad("TODO_TOO_LARGE", `todo content is over ${TODO_MAX_CONTENT} characters`)
          for (const k of ["status", "priority"] as const) {
            const v = (t as Record<string, unknown>)[k]
            if (typeof v !== "string" || v.length > 32) return bad("INVALID_ARGS", `todo ${k} must be a string of at most 32 characters`)
          }
        }
      } else if (typeof args["name"] !== "string" || !SKILL_NAME_RE.test(args["name"])) {
        return bad("INVALID_ARGS", "skill name must match [A-Za-z0-9][A-Za-z0-9._-]{0,99}")
      }
    }
    if (toolName === "read" || toolName === "edit" || toolName === "grep" || toolName === "write" || toolName === "apply_patch") {
      try {
        const args = (typeof rawArgs === "object" && rawArgs !== null ? rawArgs : {}) as Record<string, unknown>
        if (toolName === "grep") {
          // Phase 2A. Upstream GrepTool (#45185) silently searches the PARENT directory when path is a file or
          // does not exist. hands never inherits that: the search root must be an existing directory inside
          // the workspace (symlinks resolved), otherwise the call fails closed before ripgrep starts.
          if (typeof args["pattern"] !== "string" || args["pattern"].length === 0) throw new HandsError("INVALID_ARGS", "pattern is required")
          const rawPath = args["path"]
          if (rawPath !== undefined && (typeof rawPath !== "string" || rawPath.length === 0)) throw new HandsError("INVALID_ARGS", "path must be a non-empty string")
          const root = realInside(slot.cwd, rawPath ?? ".", { mustExist: true })
          if (!fs.statSync(root).isDirectory()) {
            throw new HandsError("GREP_PATH_NOT_DIRECTORY", `grep path must be a directory inside the workspace (single-file search is not supported): ${root}`)
          }
        } else if (toolName === "write") {
          // Phase 2B. A new file may be created (its parent directory must exist). An existing file may be
          // overwritten only after a read in this workspace, and only if it is unchanged since (same FileTime rule as edit).
          if (typeof args["content"] !== "string") throw new HandsError("INVALID_ARGS", "content must be a string")
          if (Buffer.byteLength(args["content"], "utf8") > WRITE_MAX_BYTES) throw new HandsError("WRITE_TOO_LARGE", `content is over ${WRITE_MAX_BYTES} bytes`)
          const target = realInsideNew(slot.cwd, args["filePath"])
          if (target.exists) {
            if (!fs.statSync(target.real).isFile()) throw new HandsError("WRITE_TARGET_NOT_FILE", `${target.real} is not a regular file`)
            assertFresh(slot.cwd, target.real)
          }
          const stampBefore = target.exists ? stampOfSync(target.real) : undefined
          if (!target.exists) exclNew.add(path.resolve(slot.cwd, args["filePath"] as string))
          editHook = (filepath) => {
            const checked = realInsideNew(slot.cwd, filepath)
            if (checked.real !== target.real) throw new HandsError("OUTSIDE_WORKSPACE", `write target changed during the call: ${checked.real}`)
            if (checked.exists !== target.exists) throw new HandsError("FILE_MODIFIED_EXTERNALLY", `${target.real} appeared or disappeared during the call`)
            if (checked.exists) assertFresh(slot.cwd, target.real)
            editApproved = true
          }
          afterRun = (ok) => {
            const after = stampOfSync(target.real)
            if (ok) {
              if (after) recordStamp(slot.cwd, target.real, after)
              return
            }
            const changed = target.exists ? !!stampBefore && !!after && !sameStamp(stampBefore, after) : !!after
            if (editApproved && changed) {
              return {
                code: "WRITE_APPLIED_UNVERIFIED",
                message: "the file was written to disk but the tool did not finish; read the file to verify before editing again",
              }
            }
          }
        } else if (toolName === "apply_patch") {
          // Phase 2B. Every hunk is validated before the tool runs, and again inside the permission step right before
          // the first write. Delete and move hunks are refused. An add hunk may only create a file that does not exist.
          // An update hunk needs a prior read and an unchanged file. Hunks that do not apply cleanly fail closed in
          // the tool's own verification pass, before any write.
          const text = args["patchText"]
          if (typeof text !== "string" || text.length === 0) throw new HandsError("INVALID_ARGS", "patchText is required")
          if (Buffer.byteLength(text, "utf8") > PATCH_MAX_BYTES) throw new HandsError("PATCH_TOO_LARGE", `patchText is over ${PATCH_MAX_BYTES} bytes`)
          let hunks: Patch.Hunk[]
          try {
            hunks = Patch.parsePatch(text).hunks
          } catch (error) {
            throw new HandsError("PATCH_DOES_NOT_APPLY", `apply_patch verification failed: ${error instanceof Error ? error.message : String(error)}`)
          }
          if (hunks.length === 0) throw new HandsError("PATCH_DOES_NOT_APPLY", "apply_patch verification failed: no hunks found")
          const plan = new Map<string, { type: string; exists: boolean; stamp: Stamp | undefined }>()
          const check = (hunk: Patch.Hunk, phase: "pre" | "hook") => {
            if (hunk.type === "delete") throw new HandsError("PATCH_DELETE_NOT_ALLOWED", `patch tries to delete ${hunk.path}; deleting files is not allowed in hands mode`)
            if (hunk.type === "update" && hunk.move_path) throw new HandsError("PATCH_MOVE_NOT_ALLOWED", `patch tries to move ${hunk.path}; moving files is not allowed in hands mode`)
            const target = realInsideNew(slot.cwd, path.resolve(slot.cwd, hunk.path))
            if (hunk.type === "add") {
              if (target.exists) throw new HandsError("PATCH_ADD_EXISTS", `patch adds ${target.real} but it already exists; use an update hunk after a read`)
            } else {
              if (!target.exists) throw new HandsError("FILE_NOT_FOUND", `patch updates ${target.real} but it does not exist`)
              if (!fs.statSync(target.real).isFile()) throw new HandsError("WRITE_TARGET_NOT_FILE", `${target.real} is not a regular file`)
              assertFresh(slot.cwd, target.real)
            }
            if (phase === "pre") {
              if (plan.has(target.real)) throw new HandsError("PATCH_DUPLICATE_PATH", `patch touches ${target.real} more than once; use one hunk per file`)
              plan.set(target.real, { type: hunk.type, exists: target.exists, stamp: target.exists ? stampOfSync(target.real) : undefined })
              if (hunk.type === "add" && !target.exists) exclNew.add(path.resolve(slot.cwd, hunk.path))
            } else if (!plan.has(target.real)) {
              throw new HandsError("OUTSIDE_WORKSPACE", `patch target changed during the call: ${target.real}`)
            }
          }
          for (const hunk of hunks) check(hunk, "pre")
          patchHook = () => {
            for (const hunk of hunks) check(hunk, "hook")
            editApproved = true
          }
          afterRun = (ok) => {
            if (ok) {
              for (const [real] of plan) {
                const after = stampOfSync(real)
                if (after) recordStamp(slot.cwd, real, after)
              }
              return
            }
            if (!editApproved) return
            const touched = [...plan].filter(([real, v]) => {
              const after = stampOfSync(real)
              return v.exists ? !!v.stamp && !!after && !sameStamp(v.stamp, after) : !!after
            })
            if (touched.length > 0) {
              return {
                code: "PATCH_APPLIED_UNVERIFIED",
                message: `the patch reached the disk for ${touched.length} of ${plan.size} file(s) but the tool did not finish; read each file before editing again: ${touched.map(([real]) => real).join(", ")}`,
              }
            }
          }
        } else if (toolName === "read") {
          const real = realInside(slot.cwd, args["filePath"], { mustExist: false })
          const before = stampOfSync(real)
          afterRun = (ok) => {
            const after = before ? stampOfSync(real) : undefined
            if (ok && before && after && sameStamp(before, after)) recordStamp(slot.cwd, real, after)
          }
        } else {
          if (args["oldString"] === "") throw new HandsError("NEW_FILE_NOT_ALLOWED", "edit with an empty oldString would create a file; not allowed in hands mode")
          const real = realInside(slot.cwd, args["filePath"], { mustExist: true })
          assertFresh(slot.cwd, real)
          const stampBefore = stampOfSync(real)
          editHook = (filepath) => {
            const checked = realInside(slot.cwd, filepath, { mustExist: true })
            if (checked !== real) throw new HandsError("OUTSIDE_WORKSPACE", `edit target changed during the call: ${checked}`)
            assertFresh(slot.cwd, real)
            editApproved = true
          }
          afterRun = (ok) => {
            const after = stampOfSync(real)
            if (ok) {
              if (after) recordStamp(slot.cwd, real, after)
              return
            }
            // The tool failed. If the file changed, the edit reached the disk before the failing step
            // (for example the post-edit LSP wait). Do not refresh the stamp: the caller must read again.
            if (editApproved && stampBefore && after && !sameStamp(stampBefore, after)) {
              return {
                code: "EDIT_APPLIED_UNVERIFIED",
                message: "the edit was written to disk but the tool did not finish; read the file to verify before editing again",
              }
            }
          }
        }
      } catch (error) {
        if (error instanceof HandsError) return { ok: false, error: { code: error.code, message: error.message, retryable: false } }
        throw error
      }
    }
    const abort = new AbortController()
    controllers.add(abort)
    const timer = setTimeout(() => abort.abort(), timeoutMs + 100)
    let wallTimer: ReturnType<typeof setTimeout> | undefined
    try {
      if (isMcp) slot.mcpActive = true
      // ReadTool forks an optional LSP warm-up into the ambient Scope. Effect.scoped closes it with the call, so
      // no fiber outlives the request and refreshLsp always runs after teardown.
      const toolProgram = Effect.scoped(Effect.gen(function* () {
        const info = yield* entry!.info
        const def = yield* Tool.init(info)
        const decoded = yield* Schema.decodeUnknownEffect(def.parameters)(rawArgs).pipe(
          Effect.mapError((error) => new Tool.InvalidArgumentsError({ tool: def.id, detail: String(error) })),
        )
        return yield* def.execute(decoded, makeToolContext(abort.signal, slot.cwd, editHook, patchHook)).pipe(
          Effect.timeoutOrElse({
            duration: Duration.millis(timeoutMs),
            orElse: () => Effect.fail(new Error(`timed out after ${timeoutMs}ms`)),
          }),
        )
      }))
      // 2H: per-call service overrides, provided before the tool is initialised (tools capture their services at init).
      // - skip_lsp: touchFile becomes a no-op for this call only.
      // - new files: writeWithDirs opens with O_CREAT|O_EXCL|O_NOFOLLOW on the canonical path, so a file or symlink
      //   that appears after the pre-checks cannot be written through.
      const withOverrides = (inner: typeof toolProgram) => {
        let eff: Effect.Effect<any, any, any> = inner
        if (exclNew.size > 0) {
          eff = eff.pipe(
            Effect.provideServiceEffect(
              FSUtil.Service,
              Effect.gen(function* () {
                const base = yield* FSUtil.Service
                return {
                  ...base,
                  writeWithDirs: (target: string, content: string | Uint8Array, mode?: number) =>
                    Effect.suspend(() => {
                      const requested = path.resolve(slot.cwd, target)
                      if (!exclNew.has(requested)) return base.writeWithDirs(target, content, mode)
                      // Parent resolved, final component NOT resolved: a symlink at the name is never followed.
                      let parentReal: string
                      try {
                        parentReal = fs.realpathSync(path.dirname(requested))
                      } catch {
                        throw new HandsError("PARENT_NOT_FOUND", `parent directory does not exist (hands does not create directories): ${path.dirname(requested)}`)
                      }
                      const finalPath = path.join(parentReal, path.basename(requested))
                      if (!insideDir(slot.cwd, finalPath)) throw new HandsError("OUTSIDE_WORKSPACE", `file is outside the working directory: ${finalPath}`)
                      return Effect.tryPromise({
                        try: async () => {
                          let handle: fs.promises.FileHandle
                          try {
                            handle = await fs.promises.open(
                              finalPath,
                              fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW,
                              mode ?? 0o666,
                            )
                          } catch (error) {
                            const code = (error as NodeJS.ErrnoException).code
                            if (code === "EEXIST" || code === "ELOOP") {
                              throw new HandsError("FILE_MODIFIED_EXTERNALLY", `${finalPath} appeared during the call; nothing was written`)
                            }
                            throw error
                          }
                          try {
                            await handle.writeFile(content)
                          } finally {
                            await handle.close()
                          }
                        },
                        catch: (error) => (error instanceof Error ? error : new Error(String(error))),
                      })
                    }),
                } as never
              }),
            ),
          )
        }
        if (skipLsp) {
          eff = eff.pipe(
            Effect.provideServiceEffect(
              LSP.Service,
              LSP.Service.use((real) => Effect.succeed({ ...real, touchFile: () => Effect.void } as never)),
            ),
          )
        }
        return eff
      }
      const program = isMcp
        ? mcpCallProgram(toolName, rawArgs, abort.signal, timeoutMs).pipe(
            Effect.timeoutOrElse({
              duration: Duration.millis(timeoutMs),
              orElse: () => Effect.fail(new Error(`timed out after ${timeoutMs}ms`)),
            }),
          )
        : withOverrides(toolProgram)
      // LSP.touchFile and getClients wrap uninterruptible promises, so the Effect timeout alone can
      // wait forever on a hung language server. Hard wall-clock cap on top of it.
      const hardMs = timeoutMs + 1000
      const run = runtime.runPromiseExit(
        program.pipe(Effect.provideService(InstanceRef, slot.ctx)) as never,
        { signal: abort.signal } as never,
      )
      const wall = new Promise<"WALL">((resolve) => {
        wallTimer = setTimeout(() => resolve("WALL"), hardMs)
      })
      const exit = await Promise.race([run, wall])
      if (exit === "WALL") {
        slot.poisoned = true
        void run.catch(() => {})
        abort.abort()
        const unverifiedWall = afterRun?.(false)
        if (unverifiedWall) return { ok: false, error: { ...unverifiedWall, retryable: false } }
        return { ok: false, error: { code: "TIMEOUT", message: `hard wall-clock timeout after ${hardMs}ms`, retryable: true } }
      }
      if (Exit.isSuccess(exit)) {
        afterRun?.(true)
        if (toolName === "grep") {
          return { ok: true, result: capGrepOutput(exit.value) }
        }
        return { ok: true, result: exit.value }
      }
      const unverified = afterRun?.(false)
      if (unverified) return { ok: false, error: { ...unverified, retryable: false } }
      if (shuttingDown) return { ok: false, error: { code: "SHUTTING_DOWN", message: "daemon is shutting down", retryable: true } }
      return { ok: false, error: classify(exit.cause as Cause.Cause<unknown>) }
    } finally {
      clearTimeout(timer)
      if (wallTimer) clearTimeout(wallTimer)
      controllers.delete(abort)
      abort.abort()
    }
  }

  const resolveCwd = async (cwd: unknown): Promise<string> => {
    if (typeof cwd !== "string" || cwd.length === 0) throw new HandsError("BAD_REQUEST", "cwd must be a non-empty string")
    if (!path.isAbsolute(cwd)) throw new HandsError("BAD_REQUEST", "cwd must be an absolute path")
    let real: string
    try {
      real = await fs.promises.realpath(cwd)
    } catch {
      throw new HandsError("BAD_CWD", `cwd does not exist: ${cwd}`)
    }
    const stat = await fs.promises.stat(real)
    if (!stat.isDirectory()) throw new HandsError("BAD_CWD", `cwd is not a directory: ${cwd}`)
    return real
  }

  const health = () => {
    const kids = childPids()
    const now = Date.now()
    return {
      pid: process.pid,
      uptime_s: Math.round((now - startedAt) / 1000),
      daemon_rss_mb: round1(process.memoryUsage().rss / 1048576),
      js_heap_mb: round1(process.memoryUsage().heapUsed / 1048576),
      children_rss_mb: round1(kids.reduce((sum, pid) => sum + rssMb(pid), 0)),
      child_pids: kids,
      max_instances: opts.maxInstances,
      warm_instances: [...slots.values()].map((s) => ({
        cwd: s.cwd,
        idle_s: Math.round((now - s.lastUsed) / 1000),
        in_flight: s.inFlight,
        lsp_servers: s.lspServers,
        mcp_servers: s.mcpServers,
        file_times: fileTimes.get(sessionIdFor(s.cwd))?.size ?? 0,
        todos: todoLists.get(sessionIdFor(s.cwd))?.length ?? 0,
        session_id: sessionIdFor(s.cwd),
      })),
      counters: { ...counters, errors_by_code: Object.fromEntries(errorsByCode) },
      retained_file_times: [...retainedFileTimes.keys()].length,
      cgroup: cgroupMemory(),
      shell: { running: shellRunning, ...shellStats },
      format_stub_calls: { ...formatCalls },
    }
  }

  const handle = async (req: Record<string, unknown>): Promise<Response> => {
    const start = Date.now()
    const id = req["id"] ?? null
    const done = (ok: boolean, result: unknown, error: Response["error"]): Response => {
      if (!ok && error) errorsByCode.set(error.code, (errorsByCode.get(error.code) ?? 0) + 1)
      return {
        id,
        ok,
        result,
        error,
        duration_ms: Date.now() - start,
      }
    }
    const fail = (code: string, message: string, retryable = false) => done(false, null, { code, message, retryable })
    try {
      if (shuttingDown) return fail("SHUTTING_DOWN", "daemon is shutting down", true)
      const op = req["op"]
      if (op === "health") return done(true, health(), null)
      if (op === "list") {
        const tools: unknown[] = []
        const listCwd = req["cwd"] === undefined ? process.cwd() : await resolveCwd(req["cwd"])
        const listCtx = makeInstanceContext(listCwd)
        for (const [name, entry] of Object.entries(SERVE_TOOLS)) {
          const exit = await runtime.runPromiseExit(
            Effect.scoped(
              Effect.gen(function* () {
                const info = yield* entry.info
                return yield* Tool.init(info)
              }),
            ).pipe(Effect.provideService(InstanceRef, listCtx)),
          )
          if (!Exit.isSuccess(exit)) return fail("TOOL_ERROR", `could not load tool ${name}`)
          const def = exit.value as Tool.Def<any, any>
          tools.push({
            name: def.id,
            description: def.description,
            input_schema: SKIP_LSP_TOOLS.has(def.id) ? withSkipLsp(ToolJsonSchema.fromTool(def) as never) : ToolJsonSchema.fromTool(def),
            mutating: entry.mutating ?? false,
            stateful: entry.stateful,
            uses_lsp: entry.usesLsp,
          })
        }
        if (req["cwd"] !== undefined && Object.keys(mcpConfig).length > 0) {
          const slot = await acquire(listCwd)
          try {
            const r = await runSerial(slot, () => mcpRun(slot, mcpCatalogEffect))
            if (!r.ok) return done(false, null, r.error)
            for (const e of (r.value as { entries: McpCatalogEntry[] }).entries) {
              tools.push({
                name: e.name,
                description: e.tool.def.description ?? "",
                input_schema: e.tool.def.inputSchema,
                source: "mcp",
                server: e.server,
                mutating: true,
                stateful: true,
                uses_lsp: false,
              })
            }
          } finally {
            finishSlot(slot)
          }
        }
        return done(true, tools, null)
      }
      if (op === "mcp_status" || op === "mcp_connect" || op === "mcp_disconnect" || op === "mcp_refresh") {
        const server = req["server"]
        if (op !== "mcp_status" && op !== "mcp_refresh" && typeof server !== "string") return fail("BAD_REQUEST", "server must be a string")
        if (op === "mcp_refresh" && server !== undefined && typeof server !== "string") return fail("BAD_REQUEST", "server must be a string")
        const cwd = await resolveCwd(req["cwd"])
        const slot = await acquire(cwd)
        try {
          const r = await runSerial(slot, async () => {
            const effect = Effect.gen(function* () {
              const svc = yield* MCP.Service
              const known = yield* svc.status()
              const summary = (st: Record<string, { status: string }>, entries: McpCatalogEntry[]) =>
                Object.fromEntries(
                  Object.entries(st).map(([name, v]) => [
                    name,
                    { ...v, tools: entries.filter((e) => e.server === name).map((e) => e.name) },
                  ]),
                )
              const names = typeof server === "string" ? [server] : []
              if (op === "mcp_status") {
                const cat = yield* mcpCatalogEffect
                return {
                  servers: summary(cat.status as never, cat.entries),
                  ...(cat.collisions.length > 0 ? { tool_name_collisions: cat.collisions } : {}),
                }
              }
              if (op === "mcp_refresh" && names.length === 0) {
                for (const [name, v] of Object.entries(known)) if (v.status === "connected") names.push(name)
              }
              for (const name of names) {
                if (!(name in known)) return yield* Effect.die(new HandsError("MCP_NOT_FOUND", `no MCP server named ${name} in the config`))
              }
              if (op === "mcp_disconnect") {
                yield* svc.disconnect(names[0] as string).pipe(Effect.orDie)
                const cat = yield* mcpCatalogEffect
                return { servers: summary(cat.status as never, cat.entries) }
              }
              // connect, or refresh (reconnect re-fetches the tool list)
              for (const name of names) yield* svc.connect(name).pipe(Effect.orDie)
              const cat = yield* mcpCatalogEffect
              for (const name of names) {
                const st = cat.status[name]
                if (st?.status !== "connected") return yield* Effect.die(mcpStatusError(name, st as never))
              }
              return {
                servers: summary(cat.status as never, cat.entries),
                ...(cat.collisions.length > 0 ? { tool_name_collisions: cat.collisions } : {}),
              }
            })
            return mcpRun(slot, effect)
          })
          return r.ok ? done(true, r.value, null) : done(false, null, r.error)
        } finally {
          finishSlot(slot)
        }
      }
      if (op === "mcp_reload") {
        if (reloading) return fail("BUSY", "another mcp_reload is running", true)
        reloading = true
        let next: ReturnType<typeof readMcpConfig>
        try {
          next = readMcpConfig()
        } catch (error) {
          reloading = false
          if (error instanceof HandsError) return fail(error.code, error.message)
          throw error
        }
        const oldNames = Object.keys(mcpConfig)
        const newNames = Object.keys(next.config)
        const removed = oldNames.filter((n) => !(n in next.config))
        const added = newNames.filter((n) => !(n in mcpConfig))
        const changed = newNames.filter((n) => n in mcpConfig && JSON.stringify(mcpConfig[n]) !== JSON.stringify(next.config[n]))
        const targets = await withLock(async () => {
          const list = [...slots.values()].filter((sl) => sl.mcpActive && !sl.poisoned)
          for (const sl of list) {
            sl.inFlight++
            sl.lastUsed = Date.now()
          }
          return list
        }).catch((error) => {
          reloading = false
          throw error
        })
        const problems: string[] = []
        try {
          // 1. Disconnect removed servers while the old config still lists them.
          for (const sl of targets) {
            for (const name of removed) {
              const r = await runSerial(sl, () =>
                mcpRun(sl, MCP.Service.use((svc) => svc.disconnect(name).pipe(Effect.orDie)) as never),
              )
              if (!r.ok) problems.push(`${sl.cwd}: disconnect ${name}: ${r.error.message}`)
            }
          }
          // 2. Swap the config the MCP service reads.
          mcpConfig = next.config
          // 3. Add or replace new and changed servers in every workspace that already uses MCP.
          for (const sl of targets) {
            for (const name of [...added, ...changed]) {
              const entry = next.config[name]
              const r = await runSerial(sl, () =>
                mcpRun(
                  sl,
                  MCP.Service.use((svc) =>
                    entry.enabled === false ? svc.disconnect(name).pipe(Effect.orDie) : svc.add(name, entry).pipe(Effect.orDie),
                  ) as never,
                ),
              )
              if (!r.ok) problems.push(`${sl.cwd}: add ${name}: ${r.error.message}`)
            }
          }
        } finally {
          for (const sl of targets) finishSlot(sl)
          reloading = false
        }
        return done(true, { servers: newNames, added, removed, changed, rejected: next.rejected, workspaces_updated: targets.map((t) => t.cwd), problems }, null)
      }
      if (op === "evict") {
        const cwd = await resolveCwd(req["cwd"])
        return await withLock(async () => {
          const slot = slots.get(cwd)
          if (!slot) {
            // An explicit evict also drops fileTimes retained after a reset.
            const id = sessionIdFor(cwd)
            if (retainedFileTimes.has(id)) {
              fileTimes.delete(id)
              retainedFileTimes.delete(id)
              counters.evictions_explicit++
              return done(true, { evicted: false, file_times_cleared: true }, null)
            }
            return done(true, { evicted: false }, null)
          }
          if (slot.inFlight > 0) return fail("BUSY", `${cwd} has requests in flight`, true)
          const info = await disposeSlot(slot)
          return done(true, { evicted: true, ...info }, null)
        })
      }
      if (op === "call") {
        const tool = req["tool"]
        if (typeof tool !== "string") return fail("BAD_REQUEST", "tool must be a string")
        const timeoutRaw = req["timeout_ms"]
        let timeoutMs =
          timeoutRaw === undefined || timeoutRaw === null
            ? opts.defaultTimeoutMs
            : typeof timeoutRaw === "number" && Number.isFinite(timeoutRaw) && timeoutRaw > 0
              ? Math.min(Math.floor(timeoutRaw), 600_000)
              : -1
        if (timeoutMs < 0) return fail("BAD_REQUEST", "timeout_ms must be a positive number")
        // python3 (2G) takes its own timeout argument (up to 60 s): the outer cap must not cut it short. Plain bash keeps
        // the 2E2 contract: the outer cap is timeout_ms (default 30 s).
        if ((timeoutRaw === undefined || timeoutRaw === null) && tool === "bash") {
          const ba = req["args"] !== null && typeof req["args"] === "object" ? (req["args"] as Record<string, unknown>) : undefined
          const cmd = ba?.["command"]
          const bt = ba?.["timeout"]
          if (typeof cmd === "string" && /^\s*python3(\s|$)/.test(cmd) && typeof bt === "number" && Number.isFinite(bt) && bt > 0) {
            timeoutMs = Math.max(timeoutMs, Math.min(Math.floor(bt), 60_000) + 5000)
          }
        }
        const cwd = await resolveCwd(req["cwd"])
        const NOT_SUPPORTED: Record<string, [string, string]> = {
          task: ["TASK_NOT_SUPPORTED", "task spawns sub-agent sessions; hands has no agent layer, so it is not available in hands mode"],
          question: ["QUESTION_NOT_SUPPORTED", "question asks a human; hands mode has no user to ask (the caller talks to the user directly)"],
          plan: ["PLAN_NOT_SUPPORTED", "plan mode is an experimental, flag-gated upstream tool and is not available in hands mode"],
          execute: ["EXECUTE_NOT_SUPPORTED", "execute (code mode) runs arbitrary code and is not available in hands mode"],
        }
        if (Object.hasOwn(NOT_SUPPORTED, tool)) return fail(NOT_SUPPORTED[tool]![0], NOT_SUPPORTED[tool]![1], false)
        if (tool === "websearch") return fail("SEARCH_UNAVAILABLE", "websearch is not available in hands mode: it would send the query to a third-party search service", false)
        if (!SERVE_TOOLS[tool] && !tool.startsWith("mcp__")) return fail("UNKNOWN_TOOL", `unknown tool: ${tool}`)
        const slot = await acquire(cwd)
        try {
          const outcome = await runSerial(slot, async () => {
            if (slot.poisoned) {
              return {
                ok: false as const,
                error: { code: "SLOT_RESET", message: `${cwd} is being reset after a timeout, retry`, retryable: true },
              }
            }
            const result = await execTool(tool, slot, timeoutMs, req["args"] ?? {})
            if (!slot.poisoned) {
              if (tool.startsWith("mcp__")) await refreshMcp(slot).catch(() => {})
              else if (SERVE_TOOLS[tool].usesLsp) await refreshLsp(slot).catch(() => {})
            }
            return result
          })
          return outcome.ok ? done(true, outcome.result, null) : done(false, null, outcome.error)
        } finally {
          finishSlot(slot)
        }
      }
      return fail("BAD_REQUEST", `unknown op: ${String(op)}`)
    } catch (error) {
      if (error instanceof HandsError) return fail(error.code, error.message, error.code === "CAPACITY_EXCEEDED")
      return fail("INTERNAL", error instanceof Error ? error.message : String(error))
    }
  }

  // Socket. 0600 from creation (umask) and enforced again after bind.
  type Conn = { buf: string; dec: StringDecoder; pending: Buffer | null; closed: boolean }
  const MAX_LINE = 4 * 1024 * 1024
  const flush = (socket: { write(data: Buffer): number }, conn: Conn) => {
    if (conn.closed || !conn.pending) return
    try {
      const n = socket.write(conn.pending)
      conn.pending = n < conn.pending.length ? conn.pending.subarray(n) : null
    } catch {
      conn.closed = true
      conn.pending = null
    }
  }
  const send = (socket: { write(data: Buffer): number }, conn: Conn, response: Response) => {
    if (conn.closed) return
    const chunk = Buffer.from(JSON.stringify(response) + "\n", "utf8")
    conn.pending = conn.pending ? Buffer.concat([conn.pending, chunk]) : chunk
    flush(socket, conn)
  }
  const badRequest = (message: string): Response => ({
    id: null,
    ok: false,
    result: null,
    error: { code: "BAD_REQUEST", message, retryable: false },
    duration_ms: 0,
  })

  const oldMask = process.umask(0o177)
  let listener: ReturnType<typeof Bun.listen<Conn>>
  try {
    listener = Bun.listen<Conn>({
      unix: opts.socket,
      socket: {
        open(socket) {
          socket.data = { buf: "", dec: new StringDecoder("utf8"), pending: null, closed: false }
        },
        data(socket, chunk) {
          const conn = socket.data
          if (conn.closed) return
          conn.buf += conn.dec.write(chunk)
          if (conn.buf.length > MAX_LINE) {
            send(socket, conn, badRequest("request line too long"))
            socket.end()
            return
          }
          let index: number
          while ((index = conn.buf.indexOf("\n")) >= 0) {
            const line = conn.buf.slice(0, index)
            conn.buf = conn.buf.slice(index + 1)
            if (!line.trim()) continue
            let parsed: unknown
            try {
              parsed = JSON.parse(line)
            } catch {
              send(socket, conn, badRequest("invalid JSON"))
              continue
            }
            if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
              send(socket, conn, badRequest("request must be a JSON object"))
              continue
            }
            void handle(parsed as Record<string, unknown>)
              .then((response) => send(socket, conn, response))
              .catch((error) => slog(`response failed: ${error instanceof Error ? error.message : String(error)}`))
          }
        },
        drain(socket) {
          flush(socket, socket.data)
        },
        close(socket) {
          if (socket.data) {
            socket.data.closed = true
            socket.data.pending = null
          }
        },
        error(_socket, error) {
          slog(`socket error: ${error.message}`)
        },
      },
    })
  } finally {
    process.umask(oldMask)
  }
  fs.chmodSync(opts.socket, 0o600)
  try {
    // python3 run copies left behind by a daemon that died mid-run. Only copies older than the longest possible run (plus
    // slack) are removed, so a second daemon instance starting while another one is mid-run cannot wipe its live copy.
    const staleBefore = Date.now() - 5 * 60 * 1000
    for (const n of fs.readdirSync(PY_RUN_DIR)) {
      if (!n.startsWith("run-")) continue
      const full = path.join(PY_RUN_DIR, n)
      try {
        if (fs.statSync(full).mtimeMs < staleBefore) fs.rmSync(full, { recursive: true, force: true })
      } catch {}
    }
  } catch {}
  slog(`listening on ${opts.socket} (max-instances ${opts.maxInstances}, idle-ttl-ms ${opts.idleTtlMs}, default-timeout-ms ${opts.defaultTimeoutMs})`)

  const sweep = setInterval(() => {
    void withLock(async () => {
      const now = Date.now()
      for (const slot of [...slots.values()]) {
        if (slot.inFlight === 0 && (slot.poisoned || now - slot.lastUsed > opts.idleTtlMs)) {
          slog(slot.poisoned ? `retrying reset of poisoned slot ${slot.cwd}` : `idle ttl reached for ${slot.cwd}`)
          await disposeSlot(slot, slot.poisoned ? "reset" : "ttl")
        }
      }
      // Retained tables of reset slots expire after the idle TTL if the workspace is not used again.
      for (const [id, at] of [...retainedFileTimes]) {
        if (now - at > opts.idleTtlMs && ![...slots.values()].some((sl) => sessionIdFor(sl.cwd) === id)) {
          fileTimes.delete(id)
          retainedFileTimes.delete(id)
          counters.evictions_ttl++
        }
      }
    }).catch((error) => slog(`sweep failed: ${error instanceof Error ? error.message : String(error)}`))
  }, 60_000)

  const shutdown = async (signal: string) => {
    if (shuttingDown) return
    shuttingDown = true
    slog(`${signal} received, shutting down`)
    clearInterval(sweep)
    listener.stop()
    for (const controller of controllers) controller.abort()
    const deadline = Date.now() + 2000
    while (Date.now() < deadline && [...slots.values()].some((s) => s.inFlight > 0)) await sleep(25)
    // Serialise with any running sweep or evict, then dispose every slot concurrently.
    await withLock(async () => {
      const all = [...slots.values()]
      slots.clear()
      await Promise.allSettled(all.map((slot) => disposeInstance(slot.cwd)))
    }).catch((error) => slog(`dispose failed: ${error instanceof Error ? error.message : String(error)}`))
    Bun.gc(false)
    await runtime.dispose().catch(() => {})
    // One descendant sweep: wait briefly, then SIGTERM, short grace, SIGKILL survivors.
    let left = childPids()
    for (let i = 0; i < 20 && left.length > 0; i++) {
      await sleep(50)
      left = childPids()
    }
    if (left.length > 0) {
      slog(`shutdown: descendants still alive ${left.join(",")}, sending SIGTERM`)
      for (const pid of left) {
        try {
          process.kill(pid, "SIGTERM")
        } catch {
          // already gone
        }
      }
      await sleep(300)
      for (const pid of childPids()) {
        try {
          process.kill(pid, "SIGKILL")
        } catch {
          // already gone
        }
      }
    }
    try {
      fs.unlinkSync(opts.socket)
    } catch {
      // already gone
    }
    slog("shutdown complete")
    process.exit(0)
  }
  process.on("SIGTERM", () => void shutdown("SIGTERM"))
  process.on("SIGINT", () => void shutdown("SIGINT"))
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------
function parseFlags(args: string[]): Record<string, string> {
  const out: Record<string, string> = {}
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (!arg.startsWith("--")) continue
    const key = arg.slice(2)
    const value = args[i + 1]
    if (value === undefined || value.startsWith("--")) {
      out[key] = "true"
    } else {
      out[key] = value
      i++
    }
  }
  return out
}

function usage(): string {
  return [
    "hands — headless sidecar for SST OpenCode (Phase 0 list/call, Phase 1A serve)",
    "",
    "  bun run packages/opencode/src/hands.ts list --cwd /target/dir",
    "  bun run packages/opencode/src/hands.ts call glob --cwd /target/dir --timeout 10000 --args '{\"pattern\":\"**/*.ts\"}'",
    "",
    "  bun run packages/opencode/src/hands.ts serve --socket /run/user/<uid>/opencode-hands.sock [--max-instances 3] [--idle-ttl-ms 1800000] [--default-timeout-ms 30000]",
    "",
    "list/call: stdout carries only JSON, logs are suppressed. serve: NDJSON over a Unix socket, logs go to stderr, nothing on stdout.",
  ].join("\n")
}

async function runList(cwd: string): Promise<void> {
  const program = Effect.gen(function* () {
    const info = yield* GlobTool
    const def = yield* Tool.init(info)
    return [
      {
        name: def.id,
        description: def.description,
        input_schema: ToolJsonSchema.fromTool(def),
        mutating: false,
        stateful: false,
      },
    ]
  })
  const exit = await Effect.runPromiseExit(
    program.pipe(
      Effect.provide(HandsLayer),
      Effect.provideService(InstanceRef, makeInstanceContext(cwd)),
    ),
  )
  if (Exit.isSuccess(exit)) {
    process.stdout.write(JSON.stringify(exit.value) + "\n")
    return
  }
  process.stderr.write(`hands list failed: ${Cause.pretty(exit.cause)}\n`)
  process.exit(1)
}

async function runCall(toolName: string, cwd: string, timeoutMs: number, rawArgs: unknown): Promise<void> {
  const start = Date.now()
  const fail = (message: string) => {
    process.stdout.write(
      JSON.stringify({ ok: false, result: null, error: message, duration_ms: Date.now() - start }) + "\n",
    )
  }
  if (toolName !== "glob") {
    fail(`unknown tool: ${toolName}`)
    return
  }
  const abort = new AbortController()
  const toolCtx = makeToolContext(abort.signal)
  const program = Effect.gen(function* () {
    const info = yield* GlobTool
    const def = yield* Tool.init(info)
    // Decode the raw JSON args against the tool's own parameters schema
    // first (the wrapped execute re-decodes defensively; decoding twice is
    // harmless). A decode failure surfaces as InvalidArgumentsError.
    const decoded = yield* Schema.decodeUnknownEffect(def.parameters)(rawArgs).pipe(
      Effect.mapError(
        (error) => new Tool.InvalidArgumentsError({ tool: def.id, detail: String(error) }),
      ),
    )
    return yield* def.execute(decoded, toolCtx).pipe(
      Effect.timeoutOrElse({
        duration: Duration.millis(timeoutMs),
        orElse: () => Effect.fail(new Error(`timed out after ${timeoutMs}ms`)),
      }),
    )
  })
  const exit = await Effect.runPromiseExit(
    program.pipe(
      Effect.provide(HandsLayer),
      Effect.provideService(InstanceRef, makeInstanceContext(cwd)),
    ),
  )
  const duration_ms = Date.now() - start
  if (Exit.isSuccess(exit)) {
    process.stdout.write(JSON.stringify({ ok: true, result: exit.value, error: null, duration_ms }) + "\n")
    return
  }
  process.stdout.write(
    JSON.stringify({ ok: false, result: null, error: Cause.pretty(exit.cause), duration_ms }) + "\n",
  )
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2)
  const cmd = argv[0]
  if (!cmd || cmd === "--help" || cmd === "-h") {
    process.stdout.write(usage() + "\n")
    return
  }
  if (cmd === "serve") {
    await runServe(parseFlags(argv.slice(1)))
    return
  }
  if (cmd === "list") {
    const flags = parseFlags(argv.slice(1))
    await runList(path.resolve(flags["cwd"] ?? process.cwd()))
    return
  }
  if (cmd === "call") {
    const toolName = argv[1]
    if (!toolName) {
      process.stderr.write("hands call requires a tool name\n" + usage() + "\n")
      process.exit(1)
    }
    const flags = parseFlags(argv.slice(2))
    const cwd = path.resolve(flags["cwd"] ?? process.cwd())
    const timeoutMs = Number(flags["timeout"] ?? 10000)
    let rawArgs: unknown = {}
    try {
      rawArgs = JSON.parse(flags["args"] ?? "{}")
    } catch (error) {
      process.stdout.write(
        JSON.stringify({
          ok: false,
          result: null,
          error: `invalid --args JSON: ${error instanceof Error ? error.message : String(error)}`,
          duration_ms: 0,
        }) + "\n",
      )
      return
    }
    await runCall(toolName, cwd, timeoutMs, rawArgs)
    return
  }
  process.stderr.write(`unknown command: ${cmd}\n` + usage() + "\n")
  process.exit(1)
}

main().catch((error) => {
  process.stderr.write(`hands fatal: ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`)
  process.exit(1)
})
