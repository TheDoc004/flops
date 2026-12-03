const express = require('express');
const { uid } = require('../userId');
const { createMcpKey, listMcpKeys, revokeMcpKey, KEY_PREFIX } = require('../mcpKeys');

const MCP_URL = process.env.MCP_PUBLIC_URL || 'https://api.useflops.com/mcp';

/**
 * Connector keys for the signed-in user (mounted at /api/me/mcp-keys).
 *
 * GET    /        — the user's active keys (no secrets)
 * POST   /        — { name } → { key, mcp_url, ...row }; the full key is in this response only
 * DELETE /:id     — revoke one of the user's keys
 */
function createMcpKeysRouter(db) {
  const router = express.Router();

  router.get('/', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json({ mcp_url: MCP_URL, key_prefix: KEY_PREFIX, keys: listMcpKeys(db, uid(req)) });
  });

  router.post('/', (req, res) => {
    const result = createMcpKey(db, uid(req), req.body?.name);
    if (result.error) return res.status(result.status || 400).json({ error: result.error });
    res.setHeader('Cache-Control', 'no-store');
    res.status(201).json({ ...result.row, key: result.key, mcp_url: MCP_URL });
  });

  router.delete('/:id', (req, res) => {
    if (!revokeMcpKey(db, uid(req), req.params.id)) {
      return res.status(404).json({ error: 'Key not found.' });
    }
    res.json({ ok: true });
  });

  return router;
}

module.exports = { createMcpKeysRouter, MCP_URL };
