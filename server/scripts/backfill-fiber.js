#!/usr/bin/env node
/**
 * Backfill label_ingredients.fiber_g from micros_json fiber.
 *
 * Fiber lives in two places on an ingredient: the macro column fiber_g and
 * micros_json.micros.fiber_g. Both are per stored serving, so a micros value
 * can be copied across as is. Rows whose macro column is empty but whose
 * micros carry fiber made meals show too little (or zero) fiber in their
 * macros. New writes fill the column already (see ingredientFiber.js); this
 * script does the same for rows written before that.
 *
 * DRY RUN BY DEFAULT: prints every row it would change and writes nothing.
 * Pass --apply to write, inside one transaction. Never runs on boot.
 *
 *   node scripts/backfill-fiber.js <db path>            # list only
 *   node scripts/backfill-fiber.js <db path> --apply    # write
 *   node scripts/backfill-fiber.js <db path> --json     # list as JSON
 *
 * Each line says whether the micros fiber was an AI estimate (the micros
 * gap-fill records estimated keys in filled_keys) or a stored label value.
 */
const { fiberFromMicros } = require('../ingredientFiber');

function parseBlob(micros_json) {
  if (!micros_json) return null;
  try {
    const p = typeof micros_json === 'string' ? JSON.parse(micros_json) : micros_json;
    return p && typeof p === 'object' ? p : null;
  } catch {
    return null;
  }
}

/**
 * Every row with an empty fiber macro and fiber in its micros:
 * [{ id, user_id, name, fiber_g, estimated }] where fiber_g is the value it
 * would write (rounded to 0.01 g, per stored serving).
 */
function findFiberBackfill(db) {
  const rows = db
    .prepare(
      `SELECT id, user_id, name, micros_json
         FROM label_ingredients
        WHERE (fiber_g IS NULL OR fiber_g = '') AND micros_json IS NOT NULL
        ORDER BY id`
    )
    .all();
  const out = [];
  for (const r of rows) {
    const fiber = fiberFromMicros(r.micros_json);
    if (fiber == null) continue;
    const blob = parseBlob(r.micros_json);
    const filled = Array.isArray(blob?.filled_keys) ? blob.filled_keys : [];
    out.push({
      id: r.id,
      user_id: r.user_id,
      name: r.name,
      fiber_g: Math.round(fiber * 100) / 100,
      estimated: filled.includes('fiber_g'),
    });
  }
  return out;
}

/** Write the planned values in one transaction. Returns the number of rows changed. */
function applyFiberBackfill(db, plan) {
  const update = db.prepare(
    `UPDATE label_ingredients SET fiber_g = ?
      WHERE id = ? AND user_id = ? AND (fiber_g IS NULL OR fiber_g = '')`
  );
  return db.transaction(() => {
    let changed = 0;
    for (const p of plan) changed += update.run(p.fiber_g, p.id, p.user_id).changes;
    return changed;
  })();
}

function main(argv) {
  const args = argv.slice(2);
  const apply = args.includes('--apply');
  const asJson = args.includes('--json');
  const dbPath = args.find(a => !a.startsWith('--'));
  if (!dbPath) {
    console.error('usage: node scripts/backfill-fiber.js <db path> [--apply] [--json]');
    return 2;
  }
  const Database = require('better-sqlite3');
  const db = new Database(dbPath, { fileMustExist: true, readonly: !apply });
  try {
    const plan = findFiberBackfill(db);
    if (asJson) {
      console.log(JSON.stringify({ apply, rows: plan }, null, 2));
    } else {
      console.log(`DB: ${dbPath}`);
      console.log(
        `${plan.length} ingredient(s) have no fiber macro but fiber in their micros` +
          (apply ? ' — writing it to fiber_g.' : ' (dry run: nothing written; pass --apply to write).')
      );
      for (const p of plan) {
        console.log(
          `#${p.id} (user ${p.user_id}) ${p.name}: fiber_g NULL -> ${p.fiber_g} g` +
            (p.estimated ? ' [micros value was an AI estimate]' : '')
        );
      }
    }
    if (apply) {
      const changed = applyFiberBackfill(db, plan);
      if (!asJson) console.log(`Updated ${changed} row(s).`);
    }
    return 0;
  } finally {
    db.close();
  }
}

if (require.main === module) {
  process.exitCode = main(process.argv);
}

module.exports = { findFiberBackfill, applyFiberBackfill, main };
