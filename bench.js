'use strict';
// Compares a full table scan against an index lookup on 100k rows.
const { Database } = require('./minisql');

const db = new Database();
db.exec('CREATE TABLE events (id INTEGER PRIMARY KEY, kind TEXT, user_id INTEGER, value REAL)');
const kinds = ['click', 'view', 'buy', 'share'];
const t = db.table('events');
for (let i = 1; i <= 100000; i++) t.insert({ id: i, kind: kinds[i % 4], user_id: i % 5000, value: (i * 7919) % 1000 / 10 });

function time(label, sql, runs = 50) {
  db.query(sql);
  const t0 = process.hrtime.bigint();
  for (let i = 0; i < runs; i++) db.query(sql);
  const ms = Number(process.hrtime.bigint() - t0) / 1e6 / runs;
  console.log(`${label.padEnd(34)} ${ms.toFixed(3).padStart(9)} ms/query`);
  return ms;
}

console.log('100,000 rows\n');
const scan = time('user_id = 42 (full scan)', 'SELECT * FROM events WHERE user_id = 42', 10);
db.exec('CREATE INDEX ev_user ON events (user_id)');
const idx = time('user_id = 42 (index lookup)', 'SELECT * FROM events WHERE user_id = 42');
console.log(`\nIndex speed-up: ${(scan / idx).toFixed(0)}x`);
time('GROUP BY kind with aggregates', 'SELECT kind, COUNT(*), AVG(value) FROM events GROUP BY kind', 5);
