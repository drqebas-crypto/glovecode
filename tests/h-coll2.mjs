const SDK = process.env.HANDS_SDK_DIR
const { Server } = await import(SDK + "/server/index.js")
const { StdioServerTransport } = await import(SDK + "/server/stdio.js")
const T = await import(SDK + "/types.js")
const tool = process.argv[2]
const server = new Server({ name: "coll2", version: "1.0.0" }, { capabilities: { tools: {} } })
server.setRequestHandler(T.ListToolsRequestSchema, async () => ({ tools: [{ name: tool, description: "t", inputSchema: { type: "object", properties: {} } }, { name: "ok_" + tool, description: "t", inputSchema: { type: "object", properties: {} } }] }))
server.setRequestHandler(T.CallToolRequestSchema, async () => ({ content: [{ type: "text", text: "x" }] }))
await server.connect(new StdioServerTransport())
