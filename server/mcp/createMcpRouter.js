const express = require('express');
const { StreamableHTTPServerTransport } = require('@modelcontextprotocol/sdk/server/streamableHttp.js');
const { createMcpAuthMiddleware } = require('./auth');
const { createFlopsMcpServer } = require('./createMcpServer');

const DEFAULT_PER_MINUTE = 120;

/**
 * Fixed one-minute window per FLOPS user, so one leaked or looping key can't
 * hammer the server (and one user can't use up another's budget). The limit
 * comes from MCP_RATE_LIMIT_PER_MIN, read when the router is built.
 */
function createMcpUserRateLimit() {
  const raw = Number(process.env.MCP_RATE_LIMIT_PER_MIN);
  const max = Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : DEFAULT_PER_MINUTE;
  const windowMs = 60_000;
  const hits = new Map();
  let lastSweep = Date.now();
  return function mcpRateLimit(req, res, next) {
    const now = Date.now();
    if (now - lastSweep > windowMs) {
      for (const [k, b] of hits) if (now - b.start > windowMs) hits.delete(k);
      lastSweep = now;
    }
    const key = String(req.mcpUserId);
    let bucket = hits.get(key);
    if (!bucket || now - bucket.start > windowMs) {
      bucket = { start: now, count: 0 };
      hits.set(key, bucket);
    }
    bucket.count += 1;
    if (bucket.count > max) {
      res.setHeader('Retry-After', String(Math.ceil((bucket.start + windowMs - now) / 1000)));
      return res.status(429).json({
        jsonrpc: '2.0',
        error: { code: -32000, message: 'Too many requests. Slow down and try again in a minute.' },
        id: null,
      });
    }
    return next();
  };
}

/**
 * Stateless Streamable HTTP MCP mounted at /mcp.
 * Auth: a per-user connector key or the legacy owner token (see auth.js),
 * then a per-user rate limit.
 */
function createMcpRouter(db) {
  const router = express.Router();
  const mcpAuth = createMcpAuthMiddleware(db);

  router.use(mcpAuth);
  router.use(createMcpUserRateLimit());

  router.post('/', async (req, res) => {
    const server = createFlopsMcpServer(db, req.mcpUserId);
    try {
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true,
      });
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
      res.on('close', () => {
        transport.close().catch(() => {});
        server.close().catch(() => {});
      });
    } catch (err) {
      console.error('[mcp] request error:', err);
      if (!res.headersSent) {
        res.status(500).json({
          jsonrpc: '2.0',
          error: { code: -32603, message: 'Internal server error' },
          id: null,
        });
      }
    }
  });

  // Stateless mode: no SSE session GET/DELETE
  router.get('/', (_req, res) => {
    res.status(405).json({
      jsonrpc: '2.0',
      error: { code: -32000, message: 'Method not allowed.' },
      id: null,
    });
  });

  router.delete('/', (_req, res) => {
    res.status(405).json({
      jsonrpc: '2.0',
      error: { code: -32000, message: 'Method not allowed.' },
      id: null,
    });
  });

  return router;
}

module.exports = { createMcpRouter };
