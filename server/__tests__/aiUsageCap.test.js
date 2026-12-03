const request = require('supertest');
const express = require('express');
const { buildTestApp, createDb } = require('./helpers');
const { createAuthMiddleware } = require('../middleware/auth');
const { AI_MONTHLY_CAP } = require('../authService');
const { completeIngredientMicros } = require('../ingredientMicros');

const OLD_ENV = { ...process.env };

function usage(db, userId = 1) {
  const ym = new Date().toISOString().slice(0, 7);
  return db.prepare('SELECT count FROM ai_usage WHERE user_id = ? AND ym = ?').get(userId, ym)?.count || 0;
}

function setUsage(db, count, userId = 1) {
  const ym = new Date().toISOString().slice(0, 7);
  db.prepare(
    `INSERT INTO ai_usage (user_id, ym, count) VALUES (?, ?, ?)
     ON CONFLICT(user_id, ym) DO UPDATE SET count = excluded.count`
  ).run(userId, ym, count);
}

/** Every AI call goes out over fetch; answer with `content` and count calls. */
function mockProvider(content) {
  process.env.AI_PROVIDER = 'openai';
  process.env.OPENAI_API_KEY = 'test';
  global.fetch = jest.fn(async () => ({
    ok: true,
    json: async () => ({ choices: [{ message: { content: JSON.stringify(content) } }] }),
  }));
}

afterEach(() => {
  process.env = { ...OLD_ENV };
  delete global.fetch;
});

describe('AI cap on the supplement AI routes', () => {
  it('counts a label scan against the monthly cap', async () => {
    mockProvider({ name: 'Daily Multi', dose_text: '1 tablet', micros: { vitamin_d_mcg: 25 }, confidence: 'high' });
    const { app, db } = buildTestApp();
    const res = await request(app).post('/api/supplements/scan-label').set('Content-Type', 'image/jpeg').send(Buffer.from([1, 2, 3]));
    expect(res.status).toBe(200);
    expect(usage(db)).toBe(1);
  });

  it('counts a name estimate against the monthly cap', async () => {
    mockProvider({ recognized: true, name: 'Obscure D3', dose_text: '1 softgel', micros: { vitamin_d_mcg: 50 }, confidence: 'medium' });
    const { app, db } = buildTestApp();
    const res = await request(app).post('/api/supplements/estimate').send({ name: 'Obscure D3' });
    expect(res.status).toBe(200);
    expect(usage(db)).toBe(1);
  });

  it('refuses both before calling the AI once the cap is reached', async () => {
    mockProvider({ micros: { vitamin_d_mcg: 25 } });
    const { app, db } = buildTestApp();
    setUsage(db, AI_MONTHLY_CAP);
    const scan = await request(app).post('/api/supplements/scan-label').set('Content-Type', 'image/jpeg').send(Buffer.from([1, 2, 3]));
    const est = await request(app).post('/api/supplements/estimate').send({ name: 'Obscure D3' });
    expect(scan.status).toBe(429);
    expect(est.status).toBe(429);
    expect(global.fetch).not.toHaveBeenCalled();
    expect(usage(db)).toBe(AI_MONTHLY_CAP);
  });

  it('does not count a request that fails before the AI is called', async () => {
    mockProvider({ micros: {} });
    const { app, db } = buildTestApp();
    const res = await request(app).post('/api/supplements/estimate').send({ name: ' ' });
    expect(res.status).toBe(400);
    expect(usage(db)).toBe(0);
  });
});

describe('background micros completion and the AI cap', () => {
  function seed(db, id) {
    db.prepare(
      `INSERT INTO label_ingredients (id, user_id, name, serving_size_text, calories, protein_g, carbs_g, fat_g,
         tracking_type, grams_per_serving)
       VALUES (?, 1, 'Oats', '40 g', 150, 5, 27, 3, 'weight', 40)`
    ).run(id);
  }
  const estimate = () => jest.fn(async () => ({ micros: { iron_mg: 2 }, confidence: 'medium', notes: 'est' }));

  it('counts a completion against the user who saved the ingredient', async () => {
    const db = createDb(':memory:');
    seed(db, 501);
    const est = estimate();
    expect(await completeIngredientMicros(db, 1, 501, { estimate: est, metered: true })).toBe('completed');
    expect(est).toHaveBeenCalledTimes(1);
    expect(usage(db)).toBe(1);
  });

  it('skips the completion quietly when the user is over the cap', async () => {
    const db = createDb(':memory:');
    seed(db, 502);
    setUsage(db, AI_MONTHLY_CAP);
    const est = estimate();
    expect(await completeIngredientMicros(db, 1, 502, { estimate: est, metered: true })).toBe('skipped');
    expect(est).not.toHaveBeenCalled();
    expect(usage(db)).toBe(AI_MONTHLY_CAP);
    expect(db.prepare('SELECT micros_json FROM label_ingredients WHERE id = 502').get().micros_json).toBeNull();
  });

  it('counts nothing when the ingredient needs no completion', async () => {
    const db = createDb(':memory:');
    const est = estimate();
    expect(await completeIngredientMicros(db, 1, 999, { estimate: est, metered: true })).toBe('skipped');
    expect(usage(db)).toBe(0);
  });
});

describe('recipe nutrition estimate and the AI cap', () => {
  function addRecipe(db) {
    db.prepare(
      `INSERT INTO label_ingredients (id, user_id, name, serving_size_text, calories, protein_g, carbs_g, fat_g,
         tracking_type, grams_per_serving)
       VALUES (601, 1, 'Rice', '100 g', 130, 3, 28, 0, 'weight', 100)`
    ).run();
    return db.prepare(
      `INSERT INTO recipes (user_id, name, serving_size, calories, protein_g, carbs_g, fat_g, ingredients)
       VALUES (1, 'Rice bowl', '1 bowl', 0, 0, 0, 0, ?)`
    ).run(JSON.stringify([{ kind: 'slot', slot_id: 's1', label: 'Rice', amount: '100', unit: 'g', option_label_ingredient_ids: [601] }])).lastInsertRowid;
  }

  it('counts the estimate when it runs', async () => {
    mockProvider({ micros: { iron_mg: 1 }, confidence: 'low' });
    const { app, db } = buildTestApp();
    const id = addRecipe(db);
    const res = await request(app).get(`/api/recipes/${id}/nutrition`);
    expect(res.status).toBe(200);
    expect(global.fetch).toHaveBeenCalledTimes(1);
    expect(usage(db)).toBe(1);
  });

  it('still returns macros over the cap, without an AI call or a cached result', async () => {
    mockProvider({ micros: { iron_mg: 1 }, confidence: 'low' });
    const { app, db } = buildTestApp();
    const id = addRecipe(db);
    setUsage(db, AI_MONTHLY_CAP);
    const res = await request(app).get(`/api/recipes/${id}/nutrition`);
    expect(res.status).toBe(200);
    expect(res.body.macros.calories).toBeCloseTo(130);
    expect(global.fetch).not.toHaveBeenCalled();
    expect(db.prepare('SELECT micros_fingerprint FROM recipes WHERE id = ?').get(id).micros_fingerprint).toBeNull();
  });
});

describe('rateLimit', () => {
  function limitedApp(db, opts) {
    const { rateLimit } = createAuthMiddleware(db);
    const limiter = rateLimit(opts);
    const app = express();
    app.use('/a', limiter, (_req, res) => res.json({ ok: true }));
    return { app, limiter, rateLimit };
  }

  it('shares one budget across different paths under one limiter', async () => {
    const db = createDb(':memory:');
    const { app } = limitedApp(db, { windowMs: 60_000, max: 2 });
    expect((await request(app).get('/a/1')).status).toBe(200);
    expect((await request(app).get('/a/2')).status).toBe(200);
    expect((await request(app).get('/a/3')).status).toBe(429);
  });

  it('keeps separate limiters separate', async () => {
    const db = createDb(':memory:');
    const { rateLimit } = createAuthMiddleware(db);
    const app = express();
    app.use('/x', rateLimit({ max: 1 }), (_req, res) => res.json({ ok: true }));
    app.use('/y', rateLimit({ max: 1 }), (_req, res) => res.json({ ok: true }));
    expect((await request(app).get('/x')).status).toBe(200);
    expect((await request(app).get('/y')).status).toBe(200);
    expect((await request(app).get('/x')).status).toBe(429);
  });

  it('drops expired windows instead of growing forever', () => {
    const db = createDb(':memory:');
    const { limiter } = limitedApp(db, { windowMs: 1000, max: 5 });
    let t = Date.now();
    const now = jest.spyOn(Date, 'now');
    try {
      now.mockImplementation(() => t);
      const res = { status: () => res, json: () => res };
      for (let i = 0; i < 50; i += 1) limiter({ ip: `10.0.0.${i}` }, res, () => {});
      expect(limiter.bucketCount()).toBe(50);
      t += 5000;
      limiter({ ip: '10.0.1.1' }, res, () => {});
      expect(limiter.bucketCount()).toBe(1);
    } finally {
      now.mockRestore();
    }
  });
});
