const request = require('supertest');
const { buildTestApp, createUser, authHeader, createDb } = require('./helpers');
const { createApp } = require('../createApp');
const { hashKey, touchMcpKey, MAX_ACTIVE_KEYS } = require('../mcpKeys');

const ACCEPT = 'application/json, text/event-stream';

function seedFood(db, userId, name) {
  return Number(
    db
      .prepare(
        `INSERT INTO label_ingredients (user_id, name, serving_size_text, grams_per_serving, calories, protein_g, carbs_g, fat_g)
         VALUES (?, ?, '100 g', 100, 100, 10, 10, 2)`
      )
      .run(userId, name).lastInsertRowid
  );
}

function mcp(app, credential, method, params = {}, header = 'x-api-key') {
  const req = request(app).post('/mcp').set('Accept', ACCEPT);
  if (credential) {
    req.set(header, header === 'Authorization' ? `Bearer ${credential}` : credential);
  }
  return req.send({ jsonrpc: '2.0', id: 1, method, params });
}

function initialize(app, credential, header) {
  return mcp(app, credential, 'initialize', {
    protocolVersion: '2024-11-05',
    capabilities: {},
    clientInfo: { name: 'jest', version: '1.0.0' },
  }, header);
}

async function callTool(app, credential, name, args) {
  const res = await mcp(app, credential, 'tools/call', { name, arguments: args });
  expect(res.status).toBe(200);
  return res.body.result;
}

function toolJson(result) {
  return JSON.parse(result.content[0].text);
}

/** Runs fn with the Jest owner fallback off, so session checks are real. */
async function withoutJestFallback(fn) {
  const prev = process.env.JEST_WORKER_ID;
  delete process.env.JEST_WORKER_ID;
  try {
    return await fn();
  } finally {
    process.env.JEST_WORKER_ID = prev;
  }
}

describe('per-user MCP connector keys', () => {
  let app;
  let db;
  let alice;
  let bob;
  let aliceH;
  let bobH;
  const prevToken = process.env.MCP_API_TOKEN;
  const prevUser = process.env.MCP_USER_ID;

  beforeEach(() => {
    delete process.env.MCP_API_TOKEN;
    delete process.env.MCP_USER_ID;
    ({ app, db } = buildTestApp());
    alice = createUser(db, 'alice@keys.test');
    bob = createUser(db, 'bob@keys.test');
    aliceH = authHeader(db, alice.id);
    bobH = authHeader(db, bob.id);
  });

  afterEach(() => {
    if (prevToken === undefined) delete process.env.MCP_API_TOKEN;
    else process.env.MCP_API_TOKEN = prevToken;
    if (prevUser === undefined) delete process.env.MCP_USER_ID;
    else process.env.MCP_USER_ID = prevUser;
  });

  async function createKey(h, name = 'Claude') {
    const res = await request(app).post('/api/me/mcp-keys').set(h).send({ name });
    expect(res.status).toBe(201);
    return res.body;
  }

  it('creates a key shown once, stored only as a hash, listed without the secret', async () => {
    const created = await createKey(aliceH, '  My   Claude  ');
    expect(created.key).toMatch(/^flops_mcp_[0-9a-f]{64}$/);
    expect(created.name).toBe('My Claude');
    expect(created.mcp_url).toMatch(/\/mcp$/);
    expect(created.key.startsWith(created.key_prefix)).toBe(true);
    expect(created.key_prefix.length).toBeLessThan(created.key.length);

    const row = db.prepare('SELECT * FROM mcp_keys WHERE id = ?').get(created.id);
    expect(row.user_id).toBe(alice.id);
    expect(row.key_hash).toBe(hashKey(created.key));
    expect(JSON.stringify(row)).not.toContain(created.key);

    const list = await request(app).get('/api/me/mcp-keys').set(aliceH);
    expect(list.status).toBe(200);
    expect(list.body.keys).toHaveLength(1);
    expect(JSON.stringify(list.body)).not.toContain(created.key);
    expect(JSON.stringify(list.body)).not.toContain(row.key_hash);
  });

  it('works with no MCP_API_TOKEN set, through either header', async () => {
    const { key } = await createKey(aliceH);
    expect((await initialize(app, key)).status).toBe(200);
    const res = await initialize(app, key, 'Authorization');
    expect(res.status).toBe(200);
    expect(res.body.result?.serverInfo?.name).toBe('flops');
  });

  it('each key sees only its own account', async () => {
    seedFood(db, alice.id, 'Alice oats');
    const bobFood = seedFood(db, bob.id, 'Bob oats');
    const aliceKey = (await createKey(aliceH)).key;
    const bobKey = (await createKey(bobH)).key;

    const aliceSearch = toolJson(await callTool(app, aliceKey, 'search_ingredients', { query: 'oats' }));
    expect(aliceSearch.ingredients.map(i => i.name)).toEqual(['Alice oats']);
    const bobSearch = toolJson(await callTool(app, bobKey, 'search_ingredients', { query: 'oats' }));
    expect(bobSearch.ingredients.map(i => i.name)).toEqual(['Bob oats']);

    // Alice's key can't edit Bob's food.
    const attempt = await callTool(app, aliceKey, 'update_food_item', {
      label_ingredient_id: bobFood,
      name: 'Alice was here',
    });
    expect(attempt.isError).toBe(true);
    expect(db.prepare('SELECT name FROM label_ingredients WHERE id = ?').get(bobFood).name).toBe('Bob oats');
  });

  it('a revoked key gets 401; revoking is per owner', async () => {
    const created = await createKey(aliceH);
    expect((await initialize(app, created.key)).status).toBe(200);

    // Bob can't revoke Alice's key.
    expect((await request(app).delete(`/api/me/mcp-keys/${created.id}`).set(bobH)).status).toBe(404);
    expect((await initialize(app, created.key)).status).toBe(200);

    expect((await request(app).delete(`/api/me/mcp-keys/${created.id}`).set(aliceH)).status).toBe(200);
    expect((await initialize(app, created.key)).status).toBe(401);
    expect((await request(app).delete(`/api/me/mcp-keys/${created.id}`).set(aliceH)).status).toBe(404);
    const list = await request(app).get('/api/me/mcp-keys').set(aliceH);
    expect(list.body.keys).toEqual([]);
  });

  it('a key-shaped credential that matches nothing gets 401', async () => {
    const res = await initialize(app, `flops_mcp_${'0'.repeat(64)}`);
    expect(res.status).toBe(401);
  });

  it('an app session token is refused on /mcp', async () => {
    const sessionToken = aliceH.Authorization.replace(/^Bearer /, '');
    process.env.MCP_API_TOKEN = 'owner-legacy-token';
    expect((await initialize(app, sessionToken, 'Authorization')).status).toBe(401);
    expect((await initialize(app, sessionToken)).status).toBe(401);
  });

  it('a deleted account\'s key stops working and is revoked', async () => {
    const { key } = await createKey(aliceH);
    expect((await initialize(app, key)).status).toBe(200);

    const reqCode = await request(app).post('/api/me/delete-request').set(aliceH);
    expect(reqCode.status).toBe(200);
    const del = await request(app).delete('/api/me').set(aliceH).send({ code: reqCode.body.dev_code });
    expect(del.status).toBe(200);

    await withoutJestFallback(async () => {
      expect((await initialize(app, key)).status).toBe(401);
    });
    const row = db.prepare('SELECT revoked_at FROM mcp_keys WHERE user_id = ?').get(alice.id);
    expect(row.revoked_at).toBeTruthy();
    const audit = JSON.parse(
      db.prepare('SELECT flagged_json FROM account_deletions WHERE user_id = ?').get(alice.id).flagged_json
    );
    expect(audit.mcp_keys).toHaveLength(1);
  });

  it('the legacy env token still maps to the owner alongside keys', async () => {
    process.env.MCP_API_TOKEN = 'owner-legacy-token';
    process.env.MCP_USER_ID = String(alice.id);
    seedFood(db, alice.id, 'Owner rice');
    seedFood(db, bob.id, 'Bob rice');
    await createKey(bobH);
    const res = toolJson(await callTool(app, 'owner-legacy-token', 'search_ingredients', { query: 'rice' }));
    expect(res.ingredients.map(i => i.name)).toEqual(['Owner rice']);
    expect((await initialize(app, 'not-the-token')).status).toBe(401);
  });

  it('records last use at most once a minute', async () => {
    const created = await createKey(aliceH);
    expect(db.prepare('SELECT last_used_at FROM mcp_keys WHERE id = ?').get(created.id).last_used_at).toBeNull();
    await initialize(app, created.key);
    const first = db.prepare('SELECT last_used_at FROM mcp_keys WHERE id = ?').get(created.id).last_used_at;
    expect(first).toBeTruthy();

    touchMcpKey(db, created.id, new Date(Date.parse(first) + 30_000));
    expect(db.prepare('SELECT last_used_at FROM mcp_keys WHERE id = ?').get(created.id).last_used_at).toBe(first);
    const later = new Date(Date.parse(first) + 90_000);
    touchMcpKey(db, created.id, later);
    expect(db.prepare('SELECT last_used_at FROM mcp_keys WHERE id = ?').get(created.id).last_used_at)
      .toBe(later.toISOString());
  });

  it('caps active keys per account', async () => {
    const now = new Date().toISOString();
    const insert = db.prepare(
      `INSERT INTO mcp_keys (user_id, name, key_prefix, key_hash, created_at) VALUES (?, 'k', 'flops_mcp_x', ?, ?)`
    );
    for (let i = 0; i < MAX_ACTIVE_KEYS; i++) insert.run(alice.id, `hash-${i}`, now);
    const res = await request(app).post('/api/me/mcp-keys').set(aliceH).send({ name: 'one more' });
    expect(res.status).toBe(409);
    // Bob is unaffected.
    expect((await request(app).post('/api/me/mcp-keys').set(bobH).send({})).status).toBe(201);
  });

  it('the export lists keys without secrets', async () => {
    const created = await createKey(aliceH);
    const res = await request(app).get('/api/me/export').set(aliceH);
    expect(res.status).toBe(200);
    expect(res.body.mcp_keys.map(k => k.id)).toEqual([created.id]);
    const text = JSON.stringify(res.body);
    expect(text).not.toContain(created.key);
    expect(text).not.toContain(hashKey(created.key));
  });

  it('key routes need a session', async () => {
    await withoutJestFallback(async () => {
      expect((await request(app).get('/api/me/mcp-keys')).status).toBe(401);
      expect((await request(app).post('/api/me/mcp-keys').send({ name: 'x' })).status).toBe(401);
    });
  });
});

describe('/mcp per-user rate limit', () => {
  const prevLimit = process.env.MCP_RATE_LIMIT_PER_MIN;
  const prevToken = process.env.MCP_API_TOKEN;

  afterEach(() => {
    if (prevLimit === undefined) delete process.env.MCP_RATE_LIMIT_PER_MIN;
    else process.env.MCP_RATE_LIMIT_PER_MIN = prevLimit;
    if (prevToken === undefined) delete process.env.MCP_API_TOKEN;
    else process.env.MCP_API_TOKEN = prevToken;
  });

  it('answers 429 past the limit, per user', async () => {
    delete process.env.MCP_API_TOKEN;
    process.env.MCP_RATE_LIMIT_PER_MIN = '3';
    const db = createDb(':memory:');
    const app = createApp(db, { cors: false });
    const alice = createUser(db, 'alice@limit.test');
    const bob = createUser(db, 'bob@limit.test');
    const keyFor = async user =>
      (await request(app).post('/api/me/mcp-keys').set(authHeader(db, user.id)).send({ name: 'k' })).body.key;
    const aliceKey = await keyFor(alice);
    const bobKey = await keyFor(bob);

    for (let i = 0; i < 3; i++) expect((await initialize(app, aliceKey)).status).toBe(200);
    const limited = await initialize(app, aliceKey);
    expect(limited.status).toBe(429);
    expect(limited.headers['retry-after']).toBeTruthy();
    // Bob has his own budget.
    expect((await initialize(app, bobKey)).status).toBe(200);
  });
});
