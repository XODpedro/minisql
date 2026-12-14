# minisql

A small **relational database engine** written from scratch in plain JavaScript, with no dependencies. It has its own SQL lexer and parser, a query planner that chooses between full scans and index lookups, hash joins, aggregation, constraints, transactions and persistence.

```
minisql> SELECT u.name, COUNT(*) AS n, SUM(o.total) AS spent
    ...> FROM orders o JOIN users u ON u.id = o.user_id
    ...> WHERE o.status = 'paid'
    ...> GROUP BY u.name HAVING COUNT(*) >= 1
    ...> ORDER BY spent DESC;
┌───────┬───┬───────┐
│ name  │ n │ spent │
├───────┼───┼───────┤
│ Ana   │ 2 │ 120.4 │
│ Carla │ 1 │ 42    │
└───────┴───┴───────┘
(2 rows)
```

## Architecture

```
SQL text ─► Lexer ─► Parser ─────────► AST ─► Planner ─────────► Executor ─► rows
            tokens   recursive descent        index lookup?        joins, filter,
                     + Pratt expressions      hash or loop join?   group, sort, limit
                                                     │
                                         Storage: tables (Map rowid → row)
                                                  + hash indexes (value → Set<rowid>)
```

| Component | Details |
|---|---|
| **Lexer** | Keywords, identifiers (including `"quoted"`), numbers, strings with `''` escapes, `--` comments |
| **Parser** | Recursive descent for statements and a **Pratt parser** for expressions with correct operator precedence (`OR` < `AND` < comparisons < `\|\|` < `+ -` < `* / %`) |
| **Planner** | Finds `col = literal` and `col IN (...)` conjuncts on indexed columns and uses an **index lookup** instead of a full scan. `EXPLAIN` shows the plan. |
| **Joins** | **Hash join** for equi-joins (`ON a.x = b.y`), nested-loop join for any other condition, `INNER` and `LEFT` |
| **Semantics** | SQL **three-valued logic** (`NULL` comparisons are unknown), short-circuit `AND`/`OR`, integer division, `NULL` on division by zero |
| **Constraints** | `PRIMARY KEY`, `UNIQUE`, `NOT NULL`, type checks and coercion (`INTEGER`, `REAL`, `TEXT`, `BOOLEAN`) |
| **Atomicity** | A multi-row `INSERT` either succeeds fully or not at all. A failed `UPDATE` restores the old row and its index entries. `BEGIN`/`COMMIT`/`ROLLBACK` use snapshots. |
| **Persistence** | `db.save(file)` and `Database.load(file)` (JSON, indexes rebuilt on load) |

## Supported SQL

```sql
CREATE TABLE [IF NOT EXISTS] t (id INTEGER PRIMARY KEY, name TEXT NOT NULL, email TEXT UNIQUE, ...);
CREATE [UNIQUE] INDEX name ON t (column);
DROP TABLE [IF EXISTS] t;

INSERT INTO t [(cols)] VALUES (...), (...);
UPDATE t SET a = expr, b = expr [WHERE ...];
DELETE FROM t [WHERE ...];

SELECT [DISTINCT] expr [AS alias], t.*, ...
FROM t [alias]
  [[INNER | LEFT] JOIN u [alias] ON ...]
[WHERE ...] [GROUP BY ...] [HAVING ...]
[ORDER BY expr|alias|ordinal [ASC|DESC], ...] [LIMIT n] [OFFSET m];

EXPLAIN SELECT ...;
BEGIN; ... COMMIT; | ROLLBACK;
```

**Operators:** `+ - * / %`, `||`, `= != <> < <= > >=`, `AND OR NOT`, `IS [NOT] NULL`, `[NOT] IN`, `[NOT] BETWEEN`, `[NOT] LIKE` (`%` and `_`)<br>
**Functions:** `COUNT(*)`, `COUNT(DISTINCT x)`, `SUM`, `AVG`, `MIN`, `MAX`, `UPPER`, `LOWER`, `LENGTH`, `ABS`, `ROUND`, `COALESCE`

## Usage

```bash
node repl.js mydb.json        # interactive shell; saves on exit
npm test                      # 20 tests with node:test
npm run bench                 # scan vs index on 100k rows
```

```js
const { Database } = require('./minisql');
const db = new Database();
db.exec(`CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT);
         INSERT INTO users VALUES (1, 'Ana'), (2, 'Bruno');`);
db.query('SELECT name FROM users WHERE id = 2');   // [{ name: 'Bruno' }]
db.query('EXPLAIN SELECT * FROM users WHERE id = 2');
// [{ step: 'access', detail: 'INDEX LOOKUP users USING users_id_idx (id)' }, { step: 'filter', detail: 'WHERE' }]
```

## Benchmark

`npm run bench` on 100,000 rows (Node 22):

| Query | Time |
|---|---|
| `WHERE user_id = 42`, full scan | ~65 ms |
| `WHERE user_id = 42`, index lookup | ~0.15 ms (**~440× faster**) |

## Possible next steps

- [ ] B+tree indexes for range queries (`<`, `>`, `BETWEEN`)
- [ ] Subqueries and `UNION`
- [ ] Cost-based join ordering
- [ ] Write-ahead log instead of full snapshots

## License

MIT
