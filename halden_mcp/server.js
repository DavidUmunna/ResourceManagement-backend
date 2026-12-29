// halden_mcp/server.js
const { McpServer } = require("@modelcontextprotocol/server");
const { registerOrderTools } = require("./tools/order.tools");
// Vendor tools: add a ./tools/vendor.tools.js and register it below when it exists.

// Builds a fresh MCP server with all of Halden's tools. http.js calls this once per request.
function createMcpServer() {
  const server = new McpServer({ name: "halden-resources", version: "1.0.0" });
  registerOrderTools(server);
  return server;
}

module.exports = { createMcpServer };
