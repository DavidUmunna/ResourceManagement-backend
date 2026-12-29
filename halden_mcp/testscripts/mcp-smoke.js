import { strict as assert } from "node:assert";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";

const client = new Client({ name: "smoke-test", version: "1.0.0" });
await client.connect(
  new StreamableHTTPClientTransport(new URL("http://localhost:3000/mcp"), {
    requestInit: { headers: { Authorization: `Bearer ${process.env.MCP_TEST_TOKEN}` } },
  })
);

// 1. The tool is registered
const { tools } = await client.listTools();
assert.ok(tools.some(t => t.name === "app_list_orders"), "app_list_orders missing");

// 2. A normal call works and has the right shape
const res = await client.callTool({ name: "app_list_orders", arguments: { limit: 5 } });
assert.ok(!res.isError, `call failed: ${JSON.stringify(res.content)}`);
const out = res.structuredContent ;
assert.ok(Array.isArray(out.orders), "orders should be an array");
assert.equal(typeof out.total, "number");
assert.ok(out.orders.length <= 5, "limit not respected");
for (const o of out.orders) assert.equal(o._id, undefined, "internal _id leaked");

// 3. A filter actually filters
const approved = await client.callTool({ name: "app_list_orders", arguments: { status: "approved" } });
for (const o of (approved.structuredContent ).orders) assert.equal(o.status, "approved");

// 4. Bad input is rejected
const bad = await client.callTool({ name: "app_list_orders", arguments: { limit: 500 } });
assert.equal(bad.isError, true, "limit 500 should be rejected");

await client.close();
console.log("MCP smoke test passed");