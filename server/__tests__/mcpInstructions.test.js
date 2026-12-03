const request = require('supertest');
const { buildTestApp, createUser } = require('./helpers');

const ACCEPT = 'application/json, text/event-stream';

describe('MCP server instructions and compact write history', () => {
  let app;
  let db;
  const prevToken = process.env.MCP_API_TOKEN;
  const prevUser = process.env.MCP_USER_ID;

  beforeEach(() => {
    ({ app, db } = buildTestApp());
    const user = createUser(db, 'owner@instructions.test');
    process.env.MCP_API_TOKEN = 'test-mcp-secret-token';
    process.env.MCP_USER_ID = String(user.id);
  });

  afterEach(() => {
    if (prevToken === undefined) delete process.env.MCP_API_TOKEN;
    else process.env.MCP_API_TOKEN = prevToken;
    if (prevUser === undefined) delete process.env.MCP_USER_ID;
    else process.env.MCP_USER_ID = prevUser;
  });

  const rpc = (method, params) =>
    request(app)
      .post('/mcp')
      .set('x-api-key', 'test-mcp-secret-token')
      .set('Accept', ACCEPT)
      .send({ jsonrpc: '2.0', id: 1, method, params });

  const tool = async (name, args) => {
    const res = await rpc('tools/call', { name, arguments: args });
    expect(res.status).toBe(200);
    return JSON.parse(res.body.result.content[0].text);
  };

  it('sends logging instructions at initialize', async () => {
    const res = await rpc('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'jest', version: '1.0.0' },
    });
    expect(res.status).toBe(200);
    const text = res.body.result.instructions;
    expect(typeof text).toBe('string');
    expect(text).toMatch(/search_ingredients/);
    expect(text).toMatch(/weight_basis/);
    expect(text).toMatch(/revert_mcp_write/);
    expect(text.length).toBeLessThan(2500);
  });

  it('list_recent_mcp_writes leaves out audit snapshots unless asked', async () => {
    const w = await tool('log_body_weight', { weight: 80, unit: 'kg', date: '2026-12-01' });
    expect(w.audit_id).toBeTruthy();

    const compact = await tool('list_recent_mcp_writes', { days: 7 });
    const row = compact.audits.find(a => a.audit_id === w.audit_id);
    expect(row).toBeTruthy();
    expect(row).not.toHaveProperty('before');
    expect(row).not.toHaveProperty('after');
    expect(row.op).toBe('log_body_weight');

    const full = await tool('list_recent_mcp_writes', { days: 7, include_details: true });
    const fullRow = full.audits.find(a => a.audit_id === w.audit_id);
    expect(fullRow).toHaveProperty('after');
  });
});
