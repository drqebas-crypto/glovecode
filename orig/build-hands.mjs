// Persistent build helper for opencode-hands (lives outside the clone, upstream untouched).
// Usage (from /home/ubuntu/opencode-hands/packages/opencode): bun /home/ubuntu/.local/state/opencode-hands/build-hands.mjs <outfile>
// Bun 1.3.4 mis-bundles `export * from "undici"` in @effect/platform-node (ReferenceError at startup), so that
// module is replaced by a shim. hands never makes an undici HTTP call: remote MCP uses fetch.
const out = process.argv[2]
if (!out || !out.startsWith("/")) {
  console.error("usage: bun build-hands.mjs <absolute-outfile>")
  process.exit(2)
}
const shim = `
const unavailable = (name) => { throw new Error("undici is not bundled in opencode-hands (" + name + ")") }
export const fetch = globalThis.fetch
export const Request = globalThis.Request
export const Response = globalThis.Response
export const Headers = globalThis.Headers
export const FormData = globalThis.FormData
export const WebSocket = globalThis.WebSocket
export const MessageEvent = globalThis.MessageEvent
export const CloseEvent = globalThis.CloseEvent
export const EventSource = globalThis.EventSource
export class Agent { constructor() { unavailable("Agent") } }
export class Dispatcher { constructor() { unavailable("Dispatcher") } }
export class ProxyAgent { constructor() { unavailable("ProxyAgent") } }
export class Pool { constructor() { unavailable("Pool") } }
export class Client { constructor() { unavailable("Client") } }
export const getGlobalDispatcher = () => unavailable("getGlobalDispatcher")
export const setGlobalDispatcher = () => unavailable("setGlobalDispatcher")
export const request = () => unavailable("request")
export const errors = {}
export default { fetch, Request, Response, Headers, FormData, WebSocket, Agent, Dispatcher, ProxyAgent, Pool, Client, getGlobalDispatcher, setGlobalDispatcher, request, errors }
`
const result = await Bun.build({
  entrypoints: ["src/hands.ts"],
  compile: { outfile: out },
  plugins: [
    {
      name: "undici-shim",
      setup(build) {
        // Replace the module itself: Bun treats the bare "undici" specifier as a built-in and skips resolve hooks.
        build.onLoad({ filter: /@effect\/platform-node\/dist\/Undici\.js$/ }, () => ({ contents: shim, loader: "js" }))
      },
    },
  ],
})
const logs = result.logs.map(String).join("\n").slice(0, 1500)
console.log(result.success ? "success" : "FAILED", logs)
if (!result.success) process.exit(1)
