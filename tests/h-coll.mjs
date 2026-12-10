const SDK = process.env.HANDS_SDK_DIR
const { Server } = await import(SDK + "/server/index.js")
const { StdioServerTransport } = await import(SDK + "/server/stdio.js")
const T = await import(SDK + "/types.js")
const server = new Server({ name: "coll", version: "1.0.0" }, { capabilities: { tools: {} } })
const sch = { type: "object", properties: {} }
server.setRequestHandler(T.ListToolsRequestSchema, async () => ({ tools: [
  { name: "do.it", description: "one", inputSchema: sch }, { name: "do_it", description: "two", inputSchema: sch }, { name: "fine", description: "ok", inputSchema: sch } ] }))
server.setRequestHandler(T.CallToolRequestSchema, async () => ({ content: [{ type: "text", text: "x" }] }))
await server.connect(new StdioServerTransport())
