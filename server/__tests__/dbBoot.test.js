const fs = require('fs');
const os = require('os');
const path = require('path');
const Database = require('better-sqlite3');
const { createDb, SCHEMA_VERSION, ONE_OFF_REPAIR_NAMES } = require('../db');
const { checkForeignKeys, formatReport } = require('../scripts/check-foreign-keys');

let dir;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flops-dbboot-'));
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

const dbFile = () => path.join(dir, 'nutrition.db');

function schemaOf(db) {
  return db
    .prepare(`SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name`)
    .all();
}

function repairRows(db) {
  return db.prepare('SELECT name, ran_at, result_json FROM one_off_repairs ORDER BY name').all();
}

/** A row repairHybridIngredientTracking would flip from weight to unit. */
function insertHybrid(db) {
  return Number(
    db
      .prepare(
        `INSERT INTO label_ingredients
           (user_id, name, serving_size_text, grams_per_serving, calories, protein_g, carbs_g, fat_g,
            tracking_type, unit_name, serving_quantity)
         VALUES (1, 'Yogurt', '1 serving', NULL, 100, 5, 10, 3, 'weight', 'serving', 1)`
      )
      .run().lastInsertRowid
  );
}

describe('schema version', () => {
  it('a fresh file database is stamped with the current schema version', () => {
    const db = createDb(dbFile());
    expect(SCHEMA_VERSION).toBeGreaterThanOrEqual(1);
    expect(db.pragma('user_version', { simple: true })).toBe(SCHEMA_VERSION);
    db.close();
  });

  it('an in-memory database is stamped too', () => {
    const db = createDb(':memory:');
    expect(db.pragma('user_version', { simple: true })).toBe(SCHEMA_VERSION);
  });

  it('an existing never-versioned database is stamped without changing its schema or data', () => {
    const first = createDb(dbFile());
    const id = Number(
      first
        .prepare(
          `INSERT INTO label_ingredients
             (user_id, name, serving_size_text, grams_per_serving, calories, protein_g, carbs_g, fat_g)
           VALUES (1, 'Oats', '40 g', 40, 150, 5, 27, 3)`
        )
        .run().lastInsertRowid
    );
    // Make it look like the live database before this change: no version, no repair record.
    first.pragma('user_version = 0');
    first.exec('DROP TABLE one_off_repairs');
    const schemaBefore = schemaOf(first);
    const rowBefore = first.prepare('SELECT * FROM label_ingredients WHERE id = ?').get(id);
    first.close();

    const db = createDb(dbFile());
    expect(db.pragma('user_version', { simple: true })).toBe(SCHEMA_VERSION);
    expect(schemaOf(db).filter(r => r.name !== 'one_off_repairs')).toEqual(schemaBefore);
    expect(db.prepare('SELECT * FROM label_ingredients WHERE id = ?').get(id)).toEqual(rowBefore);
    db.close();
  });

  it('a never-versioned database missing a column still gets it on first boot', () => {
    const first = createDb(dbFile());
    first.pragma('user_version = 0');
    first.exec('ALTER TABLE label_ingredients DROP COLUMN grams_per_ml');
    first.close();

    const db = createDb(dbFile());
    const cols = db.prepare('PRAGMA table_info(label_ingredients)').all().map(c => c.name);
    expect(cols).toContain('grams_per_ml');
    db.close();
  });

  it('a versioned database skips the column checks', () => {
    const first = createDb(dbFile());
    first.exec('ALTER TABLE label_ingredients DROP COLUMN grams_per_ml');
    first.close();

    // user_version is current, so nothing re-adds the column: proof the checks did not rerun.
    const db = createDb(dbFile());
    const cols = db.prepare('PRAGMA table_info(label_ingredients)').all().map(c => c.name);
    expect(cols).not.toContain('grams_per_ml');
    db.close();
  });
});

describe('one-off repairs', () => {
  it('records each repair once on a fresh database', () => {
    const db = createDb(dbFile());
    expect(repairRows(db).map(r => r.name).sort()).toEqual([...ONE_OFF_REPAIR_NAMES].sort());
    db.close();
  });

  it('a second boot on the same file does not run them again', () => {
    const first = createDb(dbFile());
    const recorded = repairRows(first);
    const id = insertHybrid(first);
    first.close();

    const db = createDb(dbFile());
    // Still one row per repair, with the original timestamps.
    expect(repairRows(db)).toEqual(recorded);
    // And the hybrid row was not touched, which the repair would have done.
    expect(db.prepare('SELECT tracking_type FROM label_ingredients WHERE id = ?').get(id).tracking_type).toBe('weight');
    db.close();
  });

  it('a database that has never recorded them runs each once, then records it', () => {
    const first = createDb(dbFile());
    const id = insertHybrid(first);
    first.exec('DELETE FROM one_off_repairs');
    first.close();

    const db = createDb(dbFile());
    expect(db.prepare('SELECT tracking_type FROM label_ingredients WHERE id = ?').get(id).tracking_type).toBe('unit');
    const hybrid = db.prepare(`SELECT result_json FROM one_off_repairs WHERE name = 'hybrid_ingredient_tracking'`).get();
    expect(JSON.parse(hybrid.result_json)).toBe(1);
    expect(repairRows(db)).toHaveLength(ONE_OFF_REPAIR_NAMES.length);
    db.close();
  });
});

describe('placeholder grams-per-serving repair on someone else\'s database', () => {
  it('leaves a real serving weight at one of the hardcoded ids alone', () => {
    const first = createDb(dbFile());
    const ins = first.prepare(
      `INSERT INTO label_ingredients
         (id, user_id, name, serving_size_text, grams_per_serving, calories, protein_g, carbs_g, fat_g,
          tracking_type, unit_name, serving_quantity)
       VALUES (?, 1, ?, ?, ?, 100, 1, 1, 1, ?, ?, ?)`
    );
    ins.run(11, 'Chicken breast', '100 g', 100, 'weight', null, null);
    ins.run(13, 'Granola', '45 g', 45, 'weight', null, null);
    first.exec(`DELETE FROM one_off_repairs WHERE name = 'placeholder_grams_per_serving'`);
    first.close();

    const db = createDb(dbFile());
    const rows = db.prepare('SELECT id, tracking_type, grams_per_serving FROM label_ingredients ORDER BY id').all();
    expect(rows).toEqual([
      { id: 11, tracking_type: 'weight', grams_per_serving: 100 },
      { id: 13, tracking_type: 'weight', grams_per_serving: 45 },
    ]);
    db.close();
  });
});

describe('connection settings', () => {
  it('file databases use WAL and a busy timeout', () => {
    const db = createDb(dbFile());
    expect(db.pragma('journal_mode', { simple: true })).toBe('wal');
    expect(db.pragma('busy_timeout', { simple: true })).toBe(5000);
    db.close();
  });

  it('in-memory databases keep the memory journal', () => {
    const db = createDb(':memory:');
    expect(db.pragma('journal_mode', { simple: true })).toBe('memory');
  });

  it('leaves foreign key enforcement at the driver default', () => {
    const db = createDb(':memory:');
    const plain = new Database(':memory:');
    // better-sqlite3 builds SQLite with SQLITE_DEFAULT_FOREIGN_KEYS=1, so this is ON already.
    expect(plain.pragma('foreign_keys', { simple: true })).toBe(1);
    expect(db.pragma('foreign_keys', { simple: true })).toBe(plain.pragma('foreign_keys', { simple: true }));
    plain.close();
  });
});

describe('scripts/check-foreign-keys', () => {
  it('reports no violations on a clean database', () => {
    createDb(dbFile()).close();
    const report = checkForeignKeys(dbFile());
    expect(report.total).toBe(0);
    expect(formatReport(dbFile(), report)).toMatch(/No foreign key violations/);
  });

  it('lists rows that point at a missing parent, without changing the file', () => {
    const db = createDb(dbFile());
    db.pragma('foreign_keys = OFF');
    db.prepare(`INSERT INTO log_entries (recipe_id, date, servings, user_id) VALUES (9999, '2026-12-01', 1, 1)`).run();
    db.close();
    const before = fs.readFileSync(dbFile());

    const report = checkForeignKeys(dbFile());
    expect(report.total).toBe(1);
    expect(report.groups).toEqual([
      expect.objectContaining({ table: 'log_entries', parent: 'recipes', count: 1 }),
    ]);
    expect(formatReport(dbFile(), report)).toMatch(/log_entries -> recipes: 1 row/);
    expect(fs.readFileSync(dbFile()).equals(before)).toBe(true);
  });
});
