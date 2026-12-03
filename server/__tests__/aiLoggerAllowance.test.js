jest.mock('../aiMacroService', () => {
  const actual = jest.requireActual('../aiMacroService');
  return { ...actual, estimateMacros: jest.fn() };
});

const request = require('supertest');
const { buildTestApp, createUser, authHeader } = require('./helpers');
const { estimateMacros, AiProviderError } = require('../aiMacroService');
const { getAllowance, reserveEstimate, resetsOn } = require('../aiLoggerAllowance');

const ENV_KEYS = [
  'AI_LOGGER_ALLOWANCE',
  'AI_LOGGER_FREE_PER_MONTH',
  'AI_LOGGER_UNLIMITED_USER_IDS',
  'AI_SERVER_VOICE',
];

const ESTIMATE = {
  mealName: 'Eggs',
  summary: 'Two eggs',
  reply: 'Logged two eggs.',
  confidence: 'high',
  ingredients: [],
  totals: { calories: 140, protein: 12, carbs: 1, fat: 10 },
  assumptions: [],
  warnings: [],
  recipeLog: null,
};

describe('in-app AI logger free allowance', () => {
  let app;
  let db;
  let alice;
  let bob;
  let aliceH;
  let bobH;
  const saved = {};

  beforeEach(() => {
    for (const k of ENV_KEYS) {
      saved[k] = process.env[k];
      delete process.env[k];
    }
    estimateMacros.mockReset();
    estimateMacros.mockResolvedValue(ESTIMATE);
    ({ app, db } = buildTestApp());
    alice = createUser(db, 'alice@allowance.test');
    bob = createUser(db, 'bob@allowance.test');
    aliceH = authHeader(db, alice.id);
    bobH = authHeader(db, bob.id);
  });

  afterEach(() => {
    for (const k of ENV_KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });

  const estimate = (h, body = { description: 'two eggs' }) =>
    request(app).post('/api/ai/macro-estimate').set(h).send(body);

  it('defaults to 25 a month and reports what is left', async () => {
    const res = await request(app).get('/api/me/ai-logger').set(aliceH);
    expect(res.status).toBe(200);
    expect(res.body.allowance).toMatchObject({ limited: true, limit: 25, used: 0, remaining: 25 });
    expect(res.body.allowance.resets_on).toMatch(/^\d{4}-\d{2}-01$/);
    expect(res.body.server_voice).toBe(false);

    const est = await estimate(aliceH);
    expect(est.status).toBe(200);
    expect(est.body.mealName).toBe('Eggs');
    expect(est.body.allowance).toMatchObject({ used: 1, remaining: 24 });
  });

  it('stops at the limit with a 429 the app can recognise, per account', async () => {
    process.env.AI_LOGGER_FREE_PER_MONTH = '2';
    expect((await estimate(aliceH)).status).toBe(200);
    // A fix is a full AI call, so it counts too.
    expect((await estimate(aliceH, { description: 'two eggs', corrections: ['three eggs'] })).status).toBe(200);

    const blocked = await estimate(aliceH);
    expect(blocked.status).toBe(429);
    expect(blocked.body.code).toBe('AI_LOGGER_ALLOWANCE');
    expect(blocked.body.error).toMatch(/Connect your own AI/);
    expect(blocked.body.allowance).toMatchObject({ limit: 2, used: 2, remaining: 0 });
    expect(estimateMacros).toHaveBeenCalledTimes(2);

    // Bob has his own allowance.
    expect((await estimate(bobH)).status).toBe(200);
  });

  it('does not count a call the AI failed or a request that was refused', async () => {
    process.env.AI_LOGGER_FREE_PER_MONTH = '1';
    estimateMacros.mockRejectedValueOnce(new AiProviderError('down'));
    expect((await estimate(aliceH)).status).toBe(502);
    expect((await estimate(aliceH, { description: '' })).status).toBe(400);
    expect(getAllowance(db, alice.id).used).toBe(0);
    expect((await estimate(aliceH)).status).toBe(200);
  });

  it('the overall AI cap still counts allowance estimates', async () => {
    await estimate(aliceH);
    const ym = new Date().toISOString().slice(0, 7);
    expect(db.prepare('SELECT count FROM ai_usage WHERE user_id = ? AND ym = ?').get(alice.id, ym).count).toBe(1);
    // Reading the allowance is not an AI call.
    await request(app).get('/api/me/ai-logger').set(aliceH);
    expect(db.prepare('SELECT count FROM ai_usage WHERE user_id = ? AND ym = ?').get(alice.id, ym).count).toBe(1);
  });

  it('can be switched off, or lifted for named accounts', async () => {
    process.env.AI_LOGGER_FREE_PER_MONTH = '0';
    expect((await estimate(aliceH)).status).toBe(429);

    process.env.AI_LOGGER_UNLIMITED_USER_IDS = ` ${alice.id} , 999`;
    const lifted = await estimate(aliceH);
    expect(lifted.status).toBe(200);
    expect(lifted.body.allowance).toMatchObject({ limited: false, limit: null, remaining: null });
    expect((await estimate(bobH)).status).toBe(429);

    delete process.env.AI_LOGGER_UNLIMITED_USER_IDS;
    process.env.AI_LOGGER_ALLOWANCE = 'off';
    expect((await estimate(bobH)).status).toBe(200);
  });

  it('a bad number falls back to 25', () => {
    process.env.AI_LOGGER_FREE_PER_MONTH = 'lots';
    expect(getAllowance(db, alice.id).limit).toBe(25);
    process.env.AI_LOGGER_FREE_PER_MONTH = '2.5';
    expect(getAllowance(db, alice.id).limit).toBe(25);
  });

  it('starts over each month', () => {
    process.env.AI_LOGGER_FREE_PER_MONTH = '1';
    const nov = new Date('2026-11-30T23:00:00Z');
    const dec = new Date('2026-12-01T00:30:00Z');
    expect(reserveEstimate(db, alice.id, { now: nov }).ok).toBe(true);
    expect(reserveEstimate(db, alice.id, { now: nov }).ok).toBe(false);
    expect(reserveEstimate(db, alice.id, { now: dec }).ok).toBe(true);
    expect(resetsOn(nov)).toBe('2026-12-01');
    expect(resetsOn(new Date('2026-12-15T12:00:00Z'))).toBe('2027-01-01');
  });

  it('is in the export and removed with the account', async () => {
    await estimate(aliceH);
    const exp = await request(app).get('/api/me/export').set(aliceH);
    expect(exp.status).toBe(200);
    expect(exp.body.ai_logger_usage).toEqual([{ month: new Date().toISOString().slice(0, 7), count: 1 }]);

    const reqCode = await request(app).post('/api/me/delete-request').set(aliceH);
    const del = await request(app).delete('/api/me').set(aliceH).send({ code: reqCode.body.dev_code });
    expect(del.status).toBe(200);
    expect(db.prepare('SELECT COUNT(*) AS n FROM ai_logger_usage WHERE user_id = ?').get(alice.id).n).toBe(0);
  });

  it('server voice is off unless AI_SERVER_VOICE=on', async () => {
    const off = await request(app)
      .post('/api/ai/transcribe')
      .set(aliceH)
      .set('Content-Type', 'audio/webm')
      .send(Buffer.from('fake'));
    expect(off.status).toBe(410);
    expect(off.body.code).toBe('SERVER_VOICE_OFF');

    process.env.AI_SERVER_VOICE = 'on';
    expect((await request(app).get('/api/me/ai-logger').set(aliceH)).body.server_voice).toBe(true);
    const empty = await request(app)
      .post('/api/ai/transcribe')
      .set(aliceH)
      .set('Content-Type', 'audio/webm')
      .send(Buffer.alloc(0));
    expect(empty.status).toBe(400);
  });
});
