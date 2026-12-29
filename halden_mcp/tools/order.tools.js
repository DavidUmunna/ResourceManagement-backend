const z = require("zod/v4");
const orders = require("../../controllers/v2.controllers/mcp.functions");
// Must match STATUS_TO_DB in controllers/v2.controllers/mcp.functions.js
const OrderStatus = z.enum(["pending", "approved", "completed", "rejected", "more information", "awaiting funding"]);

const OrderSummary = z.object({
  orderNumber: z.string().describe("Purchase order number"),
  Title: z.string().describe("Title of the order"),
  status: OrderStatus.describe("Current approval status"),
  staff: z.object({
    name: z.string().describe("Name of the person who raised the order"),}).describe("The person who raised the order"),
  requesterId: z.string().describe("ID of the user who raised the order"),
  department: z.string().describe("Department the order belongs to"),
});
// Full details of one order (app_get_order). Must list every field orderDetails() in
// controllers/v2.controllers/mcp.functions.js returns: clients such as the Inspector reject extra fields.
const OrderDetails = OrderSummary.extend({
  remarks: z.string().describe("The requester's remarks"),
  escalated: z.boolean().describe("True if the order was escalated for slow approval"),
  escalatedAt: z.string().nullable().describe("When it was escalated (ISO 8601), or null"),
  payment: z.object({
    status: z.string().describe("unpaid, pending, paid or failed"),
    reference: z.string(),
    amount: z.number(),
    channel: z.string(),
    paidAt: z.string().nullable().describe("When it was paid (ISO 8601), or null"),
    paidBy: z.string().nullable().describe("ID of the user who recorded the payment, or null"),
  }),
  isMaintenance: z.boolean().describe("True for asset maintenance orders"),
  assetCategory: z.string(),
  assetSubCategory: z.string(),
  maintenanceExpenditureApplied: z.boolean(),
  currency: z.string().describe("Currency code every product price is in: NGN, USD, GBP, EUR or CNY"),
  nairaRate: z.number().nullable().describe("Naira per 1 unit of currency, fixed on the day the order was made (1 for NGN); null if not known yet"),
  products: z.array(z.object({
    name: z.string(),
    quantity: z.number().nullable(),
    price: z.number().nullable().describe("Unit price"),
  })),
  createdAt: z.string().nullable().describe("When the order was raised (ISO 8601)"),
  updatedAt: z.string().nullable().describe("When it last changed (ISO 8601)"),
});
const OrderListOutput = z.object({
  orders: z.array(OrderSummary),
  total: z.number().int().describe("Total matching orders across all pages"),
  has_more: z.boolean().describe("True if more results exist beyond this page"),
  next_offset: z.number().int().optional().describe("Pass this as offset to get the next page"),
});
function registerOrderTools(server) {
    server.registerTool(
  "app_list_orders",
  {
    description: "List purchase orders, filtered by status, department, requester or a search term.",
    inputSchema: z.strictObject({
      search: z.string().max(100).optional()
        .describe("Matches order number, title, department, or the requester's name or department"),
      status: OrderStatus.optional(),
      department: z.string().optional(),
      requesterId: z.string().optional(),
      limit: z.number().int().min(1).max(50).default(20),
      offset: z.number().int().min(0).default(0),
    }),
    outputSchema: OrderListOutput,
    annotations: { readOnlyHint: true },
  },
  async ({ search, status, department, requesterId, limit, offset }, ctx) => {
    // SDK v2: http.js puts the signed-in user in req.auth, which arrives here as ctx.http.authInfo
    const user = ctx?.http?.authInfo?.extra?.user;
    const { items, total } = await orders.listOrders({ search, status, department, requesterId, limit, offset }, user);
    const nextOffset = offset + items.length;

    const result = OrderListOutput.parse({
      orders: items,
      total,
      has_more: nextOffset < total,
      next_offset: nextOffset < total ? nextOffset : undefined,
    });

    const text= result.orders.length === 0 ? "No matching orders found." : JSON.stringify(result, null, 2);

    
    return {
      content: [{ type: "text", text }],
      structuredContent: result,
    };
  }
);
server.registerTool(
  "app_get_order",
  {
    description:
      "Get the full details (products, payment, dates) of every purchase order with this title. " +
      "Titles are not unique, so several orders can come back, newest first (at most 50; total counts all). " +
      "Upper/lower case is ignored. An empty list means no order you can see has that title.",
    inputSchema: z.strictObject({
      Title: z.string().trim().min(1).max(200).describe("The order title, e.g. \"Office supplies\""),
    }),
    outputSchema: z.object({
      orders: z.array(OrderDetails),
      total: z.number().int().describe("How many orders have this title"),
    }),
    annotations: { readOnlyHint: true },
  },
  async ({ Title }, ctx) => {
    const user = ctx?.http?.authInfo?.extra?.user;
    const result = await orders.getOrdersByTitle(Title, user);
    return {
      content: [{ type: "text", text: JSON.stringify(result , null, 2) }],
      structuredContent: result ,
    };
  }
);
}

module.exports = { registerOrderTools };