const fs = require('fs');
const path = require('path');
const request = require('supertest');
const { buildTestApp, listenTestServer, closeTestServer, authHeader, createUser } = require('./helpers');
const writes = require('../mcp/writes');
const logEntries = require('../logEntries');

const DAY = '2026-11-20';
const BATCH_G = 1000;
const USES = 5;

describe('log entry service — the app and Claude charge and refund the same way', () => {
  let db;
  let server;
  let user;
  let h;
  let batchId;
  let prepId;
  let plainRecipeId;

  const api = () => request(server);
  const batch = () =>
    db.prepare('SELECT remaining_weight_g, is_depleted FROM prepped_batches WHERE id = ?').get(batchId);
  const prep = () => db.prepare('SELECT remaining_uses, is_archived FROM recipes WHERE id = ?').get(prepId);
  const chicken = grams => ({ name: 'Chicken', amount: grams, unit: 'g', prepped_batch_id: batchId });

  function expectStart() {
    expect(batch()).toEqual({ remaining_weight_g: BATCH_G, is_depleted: 0 });
    expect(prep()).toEqual({ remaining_uses: USES, is_archived: 0 });
  }

  function expectCharged(servings, gramsPerServing = 100) {
    expect(batch().remaining_weight_g).toBeCloseTo(BATCH_G - gramsPerServing * servings, 2);
    expect(prep().remaining_uses).toBe(USES - logEntries.usesForServings(servings));
  }

  /** Log the limited prep with 100 g of the batch per serving, through the app. */
  async function logPrepWithBatch(servings) {
    const res = await api().post('/api/log').set(h).send({
      recipe_id: prepId, date: DAY, servings, ingredients: [chicken(100)],
    });
    expect(res.status).toBe(201);
    return res.body.id;
  }

  beforeEach(async () => {
    let app;
    ({ app, db } = buildTestApp());
    server = await listenTestServer(app);
    user = createUser(db, 'service@flops.test');
    h = authHeader(db, user.id);

    const b = await api().post('/api/prepped-batches').set(h).send({
      name: 'Sunday chicken', total_weight_g: BATCH_G,
      total_calories: 1650, total_protein_g: 310, total_carbs_g: 0, total_fat_g: 36,
    });
    expect(b.status).toBe(201);
    batchId = b.body.id;

    const r = await api().post('/api/recipes').set(h).send({
      name: 'Chicken Prep', serving_size: '1 container',
      calories: 165, protein_g: 31, carbs_g: 0, fat_g: 3.6,
      recipe_kind: 'limited', remaining_uses: USES, max_uses: USES,
    });
    expect(r.status).toBe(201);
    prepId = r.body.id;

    const plain = await api().post('/api/recipes').set(h).send({
      name: 'Toast', serving_size: '1 slice', calories: 80, protein_g: 3, carbs_g: 15, fat_g: 1,
    });
    plainRecipeId = plain.body.id;
    expectStart();
  });

  afterEach(() => closeTestServer(server));

  describe.each([0.5, 1, 2])('at %p servings', servings => {
    it('app: log → delete → restore → delete returns uses and batch grams to the start', async () => {
      const id = await logPrepWithBatch(servings);
      expectCharged(servings);

      expect((await api().delete(`/api/log/${id}`).set(h)).status).toBe(204);
      expectStart();

      expect(logEntries.undeleteEntry(db, user.id, id)).toBe(true);
      expectCharged(servings);

      expect((await api().delete(`/api/log/${id}`).set(h)).status).toBe(204);
      expectStart();
    });

    it('Claude: delete_meal_entry refunds batch grams; revert re-charges; delete again ends at the start', async () => {
      const id = await logPrepWithBatch(servings);
      expectCharged(servings);

      const del = writes.deleteMealEntry(db, user.id, { log_entry_id: id });
      expect(del.error).toBeUndefined();
      expectStart();

      const rev = writes.revertMcpWrite(db, user.id, { audit_id: del.audit_id });
      expect(rev.ok).toBe(true);
      expectCharged(servings);

      expect(writes.deleteMealEntry(db, user.id, { log_entry_id: id }).error).toBeUndefined();
      expectStart();
    });

    it('Claude: a container logged through log_meal counts down and comes back', () => {
      const logged = writes.logMeal(db, user.id, {
        date: DAY, weight_basis: 'cooked',
        items: [{ recipe_id: prepId, servings, nutrition_source: 'database' }],
      });
      expect(logged.error).toBeUndefined();
      expect(prep().remaining_uses).toBe(USES - logEntries.usesForServings(servings));

      const del = writes.deleteMealEntry(db, user.id, { log_entry_id: logged.entry.id });
      expect(prep()).toEqual({ remaining_uses: USES, is_archived: 0 });
      writes.revertMcpWrite(db, user.id, { audit_id: del.audit_id });
      expect(prep().remaining_uses).toBe(USES - logEntries.usesForServings(servings));
      writes.revertMcpWrite(db, user.id, { audit_id: logged.audit_id });
      expectStart();
    });

    it('app: a custom meal charges batch grams × servings and delete refunds the same', async () => {
      const res = await api().post('/api/log/custom').set(h).send({
        date: DAY, name: 'Chicken plate', servings,
        calories: 165, protein_g: 31, carbs_g: 0, fat_g: 3.6,
        ingredients: [{ ...chicken(100), calories: 165, protein_g: 31, carbs_g: 0, fat_g: 3.6, source: 'library' }],
      });
      expect(res.status).toBe(201);
      expect(batch().remaining_weight_g).toBeCloseTo(BATCH_G - 100 * servings, 2);
      expect((await api().delete(`/api/log/${res.body.id}`).set(h)).status).toBe(204);
      expectStart();
    });
  });

  it('fractional servings charge a fraction of the grams (no whole-serving floor)', async () => {
    await logPrepWithBatch(0.25);
    expect(batch().remaining_weight_g).toBeCloseTo(975, 2);
  });

  it('editing servings moves batch grams and uses by the difference', async () => {
    const id = await logPrepWithBatch(1);
    expectCharged(1);

    expect((await api().put(`/api/log/${id}`).set(h).send({ servings: 0.5 })).status).toBe(200);
    expect(batch().remaining_weight_g).toBeCloseTo(950, 2);
    expect(prep().remaining_uses).toBe(USES - 1);

    expect((await api().put(`/api/log/${id}`).set(h).send({ servings: 2 })).status).toBe(200);
    expectCharged(2);

    expect((await api().delete(`/api/log/${id}`).set(h)).status).toBe(204);
    expectStart();
  });

  it('Claude: replacing an app meal\'s items refunds its batch grams; revert puts them back', async () => {
    const id = await logPrepWithBatch(2);
    expectCharged(2);

    const upd = writes.updateMealEntry(db, user.id, {
      log_entry_id: id,
      items: [{ recipe_id: plainRecipeId, servings: 1, nutrition_source: 'database' }],
    });
    expect(upd.error).toBeUndefined();
    expectStart();

    expect(writes.revertMcpWrite(db, user.id, { audit_id: upd.audit_id }).ok).toBe(true);
    expectCharged(2);
  });

  it('Claude: reverting a metadata edit of a meal deleted since re-charges it', async () => {
    const id = await logPrepWithBatch(1);
    const upd = writes.updateMealEntry(db, user.id, { log_entry_id: id, name: 'Renamed' });
    expect(upd.error).toBeUndefined();
    expectCharged(1);

    expect((await api().delete(`/api/log/${id}`).set(h)).status).toBe(204);
    expectStart();

    expect(writes.revertMcpWrite(db, user.id, { audit_id: upd.audit_id }).ok).toBe(true);
    expectCharged(1);
  });

  it('bulk undo of Claude meals refunds uses and batch grams', async () => {
    const id = logEntries.insertEntry(db, user.id, {
      recipe_id: prepId, date: DAY, servings: 2, source: 'mcp',
      recipe_name: 'Chicken Prep', serving_size: '1 container',
      recipe_calories: 165, recipe_protein_g: 31, recipe_carbs_g: 0, recipe_fat_g: 3.6,
      ingredients_json: JSON.stringify([chicken(100)]),
    });
    expectCharged(2);

    const res = await api().post('/api/mcp-writes/bulk-delete').set(h).send({ log_entry_ids: [id] });
    expect(res.status).toBe(200);
    expect(res.body.meals).toEqual({ deleted: 1, ids: [id], soft_deleted: true });
    expectStart();
  });

  it('restoring a meal whose batch ran out is refused and changes nothing', async () => {
    const id = await logPrepWithBatch(2);
    expect((await api().delete(`/api/log/${id}`).set(h)).status).toBe(204);
    await api().post(`/api/prepped-batches/${batchId}/deplete`).set(h).send({});
    let err = null;
    try {
      logEntries.undeleteEntry(db, user.id, id);
    } catch (e) {
      err = e;
    }
    expect(err?.code).toBe('PREPPED_BATCH_NOT_FOUND');
    expect(db.prepare('SELECT is_deleted FROM log_entries WHERE id = ?').get(id).is_deleted).toBe(1);
    expect(prep()).toEqual({ remaining_uses: USES, is_archived: 0 });
  });

  it('another user cannot delete or restore these entries', async () => {
    const id = await logPrepWithBatch(1);
    const bob = createUser(db, 'bob@flops.test');
    expect(logEntries.softDeleteEntry(db, bob.id, id)).toBe(false);
    expect((await api().delete(`/api/log/${id}`).set(authHeader(db, bob.id))).status).toBe(404);
    expectCharged(1);
  });

  describe('input validation', () => {
    it.each([
      [{ servings: 0 }],
      [{ servings: -1 }],
      [{ servings: 'abc' }],
      [{ servings: true }],
      [{ servings: '' }],
      [{ date: '2026/11/20' }],
      [{ date: '2026-02-30' }],
      [{ date: 'yesterday' }],
    ])('POST /api/log refuses %j with a JSON 400', async bad => {
      const res = await api().post('/api/log').set(h).send({
        recipe_id: plainRecipeId, date: DAY, servings: 1, ...bad,
      });
      expect(res.status).toBe(400);
      expect(typeof res.body.error).toBe('string');
    });

    it.each([
      [{ servings: 0 }],
      [{ servings: -2 }],
      [{ servings: 'x' }],
      [{ servings: false }],
      [{ date: '2026-13-01' }],
      [{ date: '11/20/2026' }],
    ])('POST /api/log/custom refuses %j with a JSON 400', async bad => {
      const res = await api().post('/api/log/custom').set(h).send({
        date: DAY, name: 'Plate', calories: 100, protein_g: 1, carbs_g: 1, fat_g: 1, ...bad,
      });
      expect(res.status).toBe(400);
      expect(typeof res.body.error).toBe('string');
    });

    it('accepts a numeric string for servings', async () => {
      const res = await api().post('/api/log').set(h).send({ recipe_id: plainRecipeId, date: DAY, servings: '1.5' });
      expect(res.status).toBe(201);
      expect(res.body.servings).toBe(1.5);
    });
  });
});

describe('one write path', () => {
  it('production code has exactly one INSERT INTO log_entries, in logEntries.js', () => {
    const root = path.join(__dirname, '..');
    const hits = [];
    const walk = dir => {
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        if (ent.name === 'node_modules' || ent.name === '__tests__' || ent.name.startsWith('.')) continue;
        const full = path.join(dir, ent.name);
        if (ent.isDirectory()) walk(full);
        else if (ent.name.endsWith('.js')) {
          const n = (fs.readFileSync(full, 'utf8').match(/INSERT\s+INTO\s+log_entries\b/gi) || []).length;
          if (n) hits.push([path.relative(root, full), n]);
        }
      }
    };
    walk(root);
    expect(hits).toEqual([['logEntries.js', 1]]);
  });
});
