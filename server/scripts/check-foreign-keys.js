#!/usr/bin/env node
/**
 * Read-only report: which rows break the FOREIGN KEY constraints the schema
 * declares. Run it before deciding whether to turn on `PRAGMA foreign_keys = ON`
 * in createDb: with enforcement on, a write that touches a violating row (or a
 * delete of a parent row that still has children) starts failing.
 *
 *   node scripts/check-foreign-keys.js <path-to-db>
 *
 * Safest on a copy (e.g. a gunzipped nightly backup) rather than the live file.
 * Opens the database read-only and changes nothing. Exit code: 0 = no
 * violations, 1 = violations found, 2 = usage / open error.
 */
const Database = require('better-sqlite3');

const SAMPLE_ROWIDS = 10;

function checkForeignKeys(dbPath) {
  const db = new Database(dbPath, { readonly: true, fileMustExist: true });
  try {
    const enforced = db.pragma('foreign_keys', { simple: true }) === 1;
    const rows = db.pragma('foreign_key_check');
    const groups = new Map();
    for (const r of rows) {
      const key = `${r.table} -> ${r.parent}`;
      if (!groups.has(key)) groups.set(key, { table: r.table, parent: r.parent, count: 0, rowids: [] });
      const g = groups.get(key);
      g.count += 1;
      if (g.rowids.length < SAMPLE_ROWIDS) g.rowids.push(r.rowid);
    }
    return { enforced, total: rows.length, groups: [...groups.values()] };
  } finally {
    db.close();
  }
}

function formatReport(dbPath, report) {
  const lines = [
    `Database: ${dbPath}`,
    `Foreign key enforcement on a new connection (driver default): ${report.enforced ? 'ON' : 'OFF'}`,
  ];
  if (report.total === 0) {
    lines.push('No foreign key violations.');
  } else {
    lines.push(`${report.total} foreign key violation(s):`);
    for (const g of report.groups) {
      const more = g.count > g.rowids.length ? ', ...' : '';
      lines.push(`  ${g.table} -> ${g.parent}: ${g.count} row(s) (rowid ${g.rowids.join(', ')}${more})`);
    }
  }
  return lines.join('\n');
}

if (require.main === module) {
  const dbPath = process.argv[2];
  if (!dbPath || dbPath === '-h' || dbPath === '--help') {
    console.error('usage: node scripts/check-foreign-keys.js <path-to-db>');
    process.exit(2);
  }
  let report;
  try {
    report = checkForeignKeys(dbPath);
  } catch (err) {
    console.error(`Could not open ${dbPath}: ${err.message}`);
    process.exit(2);
  }
  console.log(formatReport(dbPath, report));
  process.exit(report.total === 0 ? 0 : 1);
}

module.exports = { checkForeignKeys, formatReport };
