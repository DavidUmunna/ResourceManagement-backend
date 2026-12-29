// halden_mcp/http.js
const express = require("express");
const { createMcpHandler } = require("@modelcontextprotocol/server");
const { toNodeHandler } = require("@modelcontextprotocol/node");
const { createMcpServer } = require("./server");
const auth = require("../middlewares/check-auth"); // the app's existing session auth

// MCP clients (Inspector, Claude) can't hold the browser's login cookie, so they may send the same
// session ID as "Authorization: Bearer <sessionId>". It is turned into the sessionId cookie that
// check-auth already reads, so the session rules (Redis lookup, expiry, req.user) stay the same.
function sessionFromBearer(req, res, next) {
  const match = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization || "");
  if (match) {
    req.cookies = req.cookies || {};
    if (!req.cookies.sessionId) {
      req.cookies.sessionId = match[1];
      const cookie = `sessionId=${encodeURIComponent(match[1])}`;
      req.headers.cookie = req.headers.cookie ? `${req.headers.cookie}; ${cookie}` : cookie;
    }
  }
  next();
}

function mountMcp(app) {
  // Turns your server factory into a request handler.
  // It calls createMcpServer() for each incoming request.
  const handler = createMcpHandler(createMcpServer);

  // Adapts that handler to Node/Express's (req, res) style
  const nodeHandler = toNodeHandler(handler);

  // The one MCP endpoint: every tool call comes through here
  const attachUser = (req, res, next) => {
  req.auth = { token: req.cookies.sessionId, clientId: "halden-session", scopes: [], extra: { user: req.user } };
  next();
  };


  app.all("/mcp", express.json(), sessionFromBearer,auth,attachUser, (req, res) => {
    nodeHandler(req, res, req.body).catch((err) => {
      console.error("MCP handler error:", err);
      if (!res.headersSent) {
        res.status(500).json({ jsonrpc: "2.0", error: { code: -32603, message: "Internal server error" }, id: null });
      } else {
        res.end(); // a streamed (SSE) reply had already started
      }
    });
    });
}

module.exports = { mountMcp };
