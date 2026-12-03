const request = require('supertest');
const { buildTestApp, authHeader, createUser } = require('./helpers');

describe('app error handling', () => {
  let errSpy;
  beforeEach(() => {
    errSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => {
    errSpy.mockRestore();
  });

  it('answers a malformed JSON body with a JSON 400', async () => {
    const { app, db } = buildTestApp();
    const u = createUser(db, 'bad-json@example.com');
    const res = await request(app)
      .post('/api/log/custom')
      .set(authHeader(db, u.id))
      .set('Content-Type', 'application/json')
      .send('{"date": "2026-08-01",');
    expect(res.status).toBe(400);
    expect(res.headers['content-type']).toMatch(/json/);
    expect(typeof res.body.error).toBe('string');
  });

  // Regression: these handlers were `async` and rethrew unexpected errors, so a
  // DB failure became an unhandled promise rejection that crashed the server.
  it('turns an unexpected DB error while saving a custom meal into a JSON 500', async () => {
    const { app, db } = buildTestApp();
    const u = createUser(db, 'db-error@example.com');
    db.exec('DROP TABLE log_entries');
    const res = await request(app)
      .post('/api/log/custom')
      .set(authHeader(db, u.id))
      .send({ date: '2026-08-01', name: 'Toast', servings: 1, calories: 200, protein_g: 6, carbs_g: 30, fat_g: 4 });
    expect(res.status).toBe(500);
    expect(res.body).toEqual({ error: 'Something went wrong.' });
  });

  it('turns an unexpected DB error while logging a recipe into a JSON 500', async () => {
    const { app, db } = buildTestApp();
    const u = createUser(db, 'db-error-2@example.com');
    const recipe = await request(app)
      .post('/api/recipes')
      .set(authHeader(db, u.id))
      .send({ name: 'Oatmeal', serving_size: '1 cup', calories: 150, protein_g: 5, carbs_g: 27, fat_g: 3 });
    expect(recipe.status).toBe(201);
    db.exec('DROP TABLE log_entries');
    const res = await request(app)
      .post('/api/log')
      .set(authHeader(db, u.id))
      .send({ recipe_id: recipe.body.id, date: '2026-08-01', servings: 1 });
    expect(res.status).toBe(500);
    expect(res.body).toEqual({ error: 'Something went wrong.' });
  });
});
