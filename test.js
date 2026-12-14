'use strict';
// Run with: node --test   (Node 18+, no dependencies)
const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('os');
const path = require('path');
const { Database, SqlError } = require('./minisql');

function seed() {
  const db = new Database();
  db.exec(`
    CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT NOT NULL, email TEXT UNIQUE, age INTEGER, active BOOLEAN);
    CREATE TABLE orders (id INTEGER PRIMARY KEY, user_id INTEGER, total REAL, status TEXT);
    INSERT INTO users VALUES
      (1, 'Ana', 'ana@mail.com', 31, TRUE),
      (2, 'Bruno', 'bruno@mail.com', 24, TRUE),
      (3, 'Carla', NULL, 45, FALSE),
      (4, 'Diogo', 'diogo@mail.com', NULL, TRUE);
    INSERT INTO orders VALUES
      (10, 1, 20.5, 'paid'), (11, 1, 99.9, 'paid'), (12, 2, 5, 'refunded'),
      (13, 3, 42, 'paid'), (14, 99, 1, 'paid');
  `);
  return db;
}

test('lexer + parser handle comments, quotes and escapes', () => {
  const db = new Database();
  db.exec(`CREATE TABLE t (s TEXT); -- a comment
           INSERT INTO t VALUES ('it''s fine');`);
  assert.deepEqual(db.query('SELECT s FROM t'), [{ s: "it's fine" }]);
});

test('projection, aliases and arithmetic precedence', () => {
  const db = seed();
  const rows = db.query(`SELECT name AS who, age + 1 * 2 AS a2, UPPER(name) || '!' shout FROM users WHERE id = 1`);
  assert.deepEqual(rows, [{ who: 'Ana', a2: 33, shout: 'ANA!' }]);
});

test('WHERE with three-valued logic (NULL never matches comparisons)', () => {
  const db = seed();
  assert.equal(db.query('SELECT * FROM users WHERE age > 20').length, 3);
  assert.equal(db.query('SELECT * FROM users WHERE age IS NULL').length, 1);
  assert.equal(db.query('SELECT * FROM users WHERE NOT (age > 30)').length, 1); // Diogo (NULL) excluded
});

test('IN, BETWEEN, LIKE and their negations', () => {
  const db = seed();
  const names = sql => db.query(sql).map(r => r.name);
  assert.deepEqual(names('SELECT name FROM users WHERE id IN (2, 3) ORDER BY id'), ['Bruno', 'Carla']);
  assert.deepEqual(names('SELECT name FROM users WHERE id NOT IN (2, 3) ORDER BY id'), ['Ana', 'Diogo']);
  assert.deepEqual(names('SELECT name FROM users WHERE age BETWEEN 25 AND 45 ORDER BY name'), ['Ana', 'Carla']);
  assert.deepEqual(names("SELECT name FROM users WHERE email LIKE '%@mail.com' AND name NOT LIKE 'B%' ORDER BY id"), ['Ana', 'Diogo']);
});

test('ORDER BY multiple keys, DESC, ordinal and LIMIT/OFFSET', () => {
  const db = seed();
  const rows = db.query('SELECT name, active FROM users ORDER BY active DESC, 1 ASC LIMIT 2 OFFSET 1');
  assert.deepEqual(rows.map(r => r.name), ['Bruno', 'Diogo']);
});

test('INNER and LEFT hash joins', () => {
  const db = seed();
  const inner = db.query('SELECT u.name, o.total FROM users u JOIN orders o ON o.user_id = u.id ORDER BY o.id');
  assert.equal(inner.length, 4);
  const left = db.query('SELECT u.name, o.id FROM users u LEFT JOIN orders o ON o.user_id = u.id WHERE o.id IS NULL');
  assert.deepEqual(left, [{ name: 'Diogo', id: null }]);
});

test('nested-loop join for non-equality ON conditions', () => {
  const db = seed();
  const rows = db.query('SELECT u.name FROM users u JOIN orders o ON o.total > u.age AND o.user_id = u.id');
  assert.deepEqual(rows.map(r => r.name), ['Ana']);
});

test('GROUP BY, aggregates and HAVING', () => {
  const db = seed();
  const rows = db.query(`
    SELECT u.name, COUNT(*) AS n, SUM(o.total) AS spent, ROUND(AVG(o.total), 2) AS avg
    FROM orders o JOIN users u ON u.id = o.user_id
    WHERE o.status = 'paid'
    GROUP BY u.name
    HAVING COUNT(*) >= 1
    ORDER BY spent DESC`);
  assert.deepEqual(rows, [
    { name: 'Ana', n: 2, spent: 120.4, avg: 60.2 },
    { name: 'Carla', n: 1, spent: 42, avg: 42 },
  ]);
});

test('aggregates over an empty set return one row', () => {
  const db = seed();
  assert.deepEqual(db.query("SELECT COUNT(*) AS c, MAX(age) AS m FROM users WHERE name = 'nobody'"), [{ c: 0, m: null }]);
});

test('COUNT(DISTINCT) and SELECT DISTINCT', () => {
  const db = seed();
  assert.deepEqual(db.query('SELECT COUNT(DISTINCT status) AS s FROM orders'), [{ s: 2 }]);
  assert.equal(db.query('SELECT DISTINCT status FROM orders').length, 2);
});

test('UPDATE and DELETE report affected rows', () => {
  const db = seed();
  assert.equal(db.exec("UPDATE orders SET status = 'shipped', total = total * 2 WHERE status = 'paid'").changes, 4);
  assert.deepEqual(db.query('SELECT total FROM orders WHERE id = 10'), [{ total: 41 }]);
  assert.equal(db.exec('DELETE FROM orders WHERE total < 10').changes, 2); // 5 (refunded) and 2
  assert.equal(db.query('SELECT * FROM orders').length, 3);
});

test('constraints: PRIMARY KEY, UNIQUE, NOT NULL, types', () => {
  const db = seed();
  assert.throws(() => db.exec("INSERT INTO users VALUES (1, 'X', NULL, 1, TRUE)"), /UNIQUE/);
  assert.throws(() => db.exec("INSERT INTO users VALUES (9, 'X', 'ana@mail.com', 1, TRUE)"), /UNIQUE/);
  assert.throws(() => db.exec("INSERT INTO users (id) VALUES (9)"), /NOT NULL/);
  assert.throws(() => db.exec("INSERT INTO users VALUES (9, 'X', NULL, 'old', TRUE)"), /Type mismatch/);
});

test('multi-row INSERT is atomic', () => {
  const db = seed();
  assert.throws(() => db.exec("INSERT INTO users (id, name) VALUES (7, 'A'), (1, 'dup')"), SqlError);
  assert.equal(db.query('SELECT * FROM users WHERE id = 7').length, 0);
});

test('failed UPDATE on a unique column leaves the row untouched', () => {
  const db = seed();
  assert.throws(() => db.exec("UPDATE users SET email = 'ana@mail.com' WHERE id = 2"), /UNIQUE/);
  assert.deepEqual(db.query('SELECT email FROM users WHERE id = 2'), [{ email: 'bruno@mail.com' }]);
});

test('planner uses indexes for equality and IN lookups', () => {
  const db = seed();
  const plan = db.query('EXPLAIN SELECT * FROM users WHERE id = 3');
  assert.match(plan[0].detail, /INDEX LOOKUP users USING users_id_idx/);
  assert.match(db.query('EXPLAIN SELECT * FROM orders WHERE status = 1')[0].detail, /FULL SCAN/);
  db.exec('CREATE INDEX orders_status ON orders (status)');
  assert.match(db.query("EXPLAIN SELECT * FROM orders WHERE status IN ('paid')")[0].detail, /USING orders_status/);
  assert.equal(db.query("SELECT * FROM orders WHERE status = 'paid'").length, 4);
});

test('index stays consistent after UPDATE and DELETE', () => {
  const db = seed();
  db.exec('CREATE INDEX o_user ON orders (user_id)');
  db.exec('UPDATE orders SET user_id = 2 WHERE id = 10');
  db.exec('DELETE FROM orders WHERE id = 11');
  assert.deepEqual(db.query('SELECT id FROM orders WHERE user_id = 1'), []);
  assert.deepEqual(db.query('SELECT id FROM orders WHERE user_id = 2 ORDER BY id').map(r => r.id), [10, 12]);
});

test('transactions: ROLLBACK restores state, COMMIT keeps it', () => {
  const db = seed();
  db.exec('BEGIN; DELETE FROM users; ROLLBACK;');
  assert.equal(db.query('SELECT * FROM users').length, 4);
  db.exec("BEGIN; UPDATE users SET name = 'Ana Maria' WHERE id = 1; COMMIT;");
  assert.deepEqual(db.query('SELECT name FROM users WHERE id = 1'), [{ name: 'Ana Maria' }]);
  assert.throws(() => db.exec('COMMIT'), /No transaction/);
});

test('save and load round-trip keeps rows and indexes', () => {
  const db = seed();
  db.exec('CREATE INDEX o_status ON orders (status)');
  const file = path.join(os.tmpdir(), `minisql-${process.pid}.json`);
  db.save(file);
  const back = Database.load(file);
  assert.deepEqual(back.query('SELECT * FROM users ORDER BY id'), db.query('SELECT * FROM users ORDER BY id'));
  assert.match(back.query("EXPLAIN SELECT * FROM orders WHERE status = 'paid'")[0].detail, /o_status/);
});

test('helpful errors', () => {
  const db = seed();
  assert.throws(() => db.exec('SELECT nope FROM users'), /Unknown column 'nope'/);
  assert.throws(() => db.exec('SELECT id FROM users u JOIN orders o ON o.user_id = u.id'), /Ambiguous column 'id'/);
  assert.throws(() => db.exec('SELEC 1'), /Unknown statement/);
  assert.throws(() => db.exec("SELECT 'oops FROM users"), /Unterminated/);
});

test('SELECT without FROM evaluates expressions', () => {
  const db = new Database();
  assert.deepEqual(db.query("SELECT 1 + 2 * 3 AS x, COALESCE(NULL, 'y') AS y, 7 / 2 AS d, -ABS(-4) AS n"),
    [{ x: 7, y: 'y', d: 3, n: -4 }]);
});
