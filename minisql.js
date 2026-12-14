'use strict';
/**
 * minisql — a small relational database engine in plain JavaScript.
 *
 *   SQL text ──► Lexer ──► Parser (recursive descent + Pratt expressions) ──► AST
 *   AST ──► Planner (picks index lookups vs full scans) ──► Executor ──► rows
 *
 * Supported:
 *   CREATE TABLE (INTEGER | REAL | TEXT | BOOLEAN, PRIMARY KEY, NOT NULL, UNIQUE)
 *   CREATE INDEX, DROP TABLE
 *   INSERT (multi-row), UPDATE, DELETE with WHERE
 *   SELECT: expressions, aliases, *, DISTINCT, WHERE, [INNER|LEFT] JOIN ... ON,
 *           GROUP BY, HAVING, aggregates (COUNT, SUM, AVG, MIN, MAX),
 *           ORDER BY (multi-key, ASC/DESC), LIMIT / OFFSET
 *   Operators: + - * / %, = != <> < <= > >=, AND OR NOT, IS [NOT] NULL,
 *              [NOT] IN (...), [NOT] BETWEEN, [NOT] LIKE, string concat ||
 *   Functions: UPPER, LOWER, LENGTH, ABS, ROUND, COALESCE
 *   Transactions: BEGIN / COMMIT / ROLLBACK (snapshot based)
 *   EXPLAIN SELECT ... shows the chosen access path
 *   Persistence: db.save(file) / Database.load(file)
 */

const fs = require('fs');

class SqlError extends Error {}

// ─────────────────────────────────────────────────────────────────────────────
// Lexer
// ─────────────────────────────────────────────────────────────────────────────
const KEYWORDS = new Set(`SELECT FROM WHERE INSERT INTO VALUES CREATE TABLE INDEX ON DROP UPDATE SET DELETE
  AND OR NOT NULL IS IN BETWEEN LIKE AS DISTINCT ORDER BY ASC DESC LIMIT OFFSET GROUP HAVING JOIN INNER LEFT
  OUTER PRIMARY KEY UNIQUE INTEGER REAL TEXT BOOLEAN TRUE FALSE BEGIN COMMIT ROLLBACK EXPLAIN IF EXISTS`
  .split(/\s+/));

function tokenize(sql) {
  const tokens = [];
  let i = 0;
  while (i < sql.length) {
    const c = sql[i];
    if (/\s/.test(c)) { i++; continue; }
    if (c === '-' && sql[i + 1] === '-') { while (i < sql.length && sql[i] !== '\n') i++; continue; }
    if (/[0-9]/.test(c) || (c === '.' && /[0-9]/.test(sql[i + 1]))) {
      let j = i;
      while (j < sql.length && /[0-9.]/.test(sql[j])) j++;
      tokens.push({ type: 'number', value: Number(sql.slice(i, j)) });
      i = j; continue;
    }
    if (c === "'") {
      let j = i + 1, s = '';
      for (;;) {
        if (j >= sql.length) throw new SqlError('Unterminated string literal');
        if (sql[j] === "'" && sql[j + 1] === "'") { s += "'"; j += 2; continue; }
        if (sql[j] === "'") break;
        s += sql[j++];
      }
      tokens.push({ type: 'string', value: s });
      i = j + 1; continue;
    }
    if (/[A-Za-z_]/.test(c) || c === '"') {
      let word;
      if (c === '"') { const j = sql.indexOf('"', i + 1); word = sql.slice(i + 1, j); i = j + 1; tokens.push({ type: 'ident', value: word }); continue; }
      let j = i;
      while (j < sql.length && /[A-Za-z0-9_]/.test(sql[j])) j++;
      word = sql.slice(i, j);
      const up = word.toUpperCase();
      tokens.push(KEYWORDS.has(up) ? { type: 'kw', value: up } : { type: 'ident', value: word });
      i = j; continue;
    }
    const two = sql.slice(i, i + 2);
    if (['<=', '>=', '!=', '<>', '||'].includes(two)) { tokens.push({ type: 'op', value: two }); i += 2; continue; }
    if ('=<>+-*/%(),.;'.includes(c)) { tokens.push({ type: 'op', value: c }); i++; continue; }
    throw new SqlError(`Unexpected character '${c}' at position ${i}`);
  }
  tokens.push({ type: 'eof' });
  return tokens;
}

// ─────────────────────────────────────────────────────────────────────────────
// Parser
// ─────────────────────────────────────────────────────────────────────────────
// Binding powers for the Pratt expression parser (higher binds tighter)
const BINARY = {
  OR: 1, AND: 2,
  '=': 4, '!=': 4, '<>': 4, '<': 4, '<=': 4, '>': 4, '>=': 4, LIKE: 4, IN: 4, BETWEEN: 4, IS: 4,
  '||': 5, '+': 6, '-': 6, '*': 7, '/': 7, '%': 7,
};

class Parser {
  constructor(sql) { this.t = tokenize(sql); this.i = 0; }
  peek(o = 0) { return this.t[this.i + o]; }
  next() { return this.t[this.i++]; }
  is(type, value) { const k = this.peek(); return k.type === type && (value === undefined || k.value === value); }
  isKw(v) { return this.is('kw', v); }
  isOp(v) { return this.is('op', v); }
  accept(type, value) { if (this.is(type, value)) return this.next(); return null; }
  expect(type, value) {
    const k = this.next();
    if (k.type !== type || (value !== undefined && k.value !== value)) {
      throw new SqlError(`Expected ${value || type} but found ${k.value ?? k.type}`);
    }
    return k;
  }
  ident() {
    const k = this.next();
    if (k.type === 'ident' || (k.type === 'kw' && !['FROM', 'WHERE', 'ON'].includes(k.value))) return k.value;
    throw new SqlError(`Expected identifier but found ${k.value ?? k.type}`);
  }

  parseScript() {
    const stmts = [];
    while (!this.is('eof')) {
      if (this.accept('op', ';')) continue;
      stmts.push(this.statement());
      if (!this.is('eof')) this.expect('op', ';');
    }
    return stmts;
  }

  statement() {
    if (this.accept('kw', 'EXPLAIN')) return { type: 'explain', stmt: this.select() };
    if (this.isKw('SELECT')) return this.select();
    if (this.accept('kw', 'INSERT')) return this.insert();
    if (this.accept('kw', 'UPDATE')) return this.update();
    if (this.accept('kw', 'DELETE')) return this.delete();
    if (this.accept('kw', 'CREATE')) return this.create();
    if (this.accept('kw', 'DROP')) {
      this.expect('kw', 'TABLE');
      const ifExists = !!(this.accept('kw', 'IF') && this.expect('kw', 'EXISTS'));
      return { type: 'drop', table: this.ident(), ifExists };
    }
    for (const k of ['BEGIN', 'COMMIT', 'ROLLBACK']) if (this.accept('kw', k)) return { type: k.toLowerCase() };
    throw new SqlError(`Unknown statement starting with '${this.peek().value}'`);
  }

  create() {
    if (this.accept('kw', 'UNIQUE')) { this.expect('kw', 'INDEX'); return this.createIndex(true); }
    if (this.accept('kw', 'INDEX')) return this.createIndex(false);
    this.expect('kw', 'TABLE');
    const ifNotExists = !!(this.accept('kw', 'IF') && this.expect('kw', 'NOT') && this.expect('kw', 'EXISTS'));
    const name = this.ident();
    this.expect('op', '(');
    const columns = [];
    do {
      const col = { name: this.ident(), type: this.expect('kw').value, primaryKey: false, notNull: false, unique: false };
      if (!['INTEGER', 'REAL', 'TEXT', 'BOOLEAN'].includes(col.type)) throw new SqlError(`Unknown type ${col.type}`);
      for (;;) {
        if (this.accept('kw', 'PRIMARY')) { this.expect('kw', 'KEY'); col.primaryKey = col.notNull = col.unique = true; }
        else if (this.accept('kw', 'NOT')) { this.expect('kw', 'NULL'); col.notNull = true; }
        else if (this.accept('kw', 'UNIQUE')) col.unique = true;
        else break;
      }
      columns.push(col);
    } while (this.accept('op', ','));
    this.expect('op', ')');
    return { type: 'create', name, columns, ifNotExists };
  }

  createIndex(unique) {
    const name = this.ident();
    this.expect('kw', 'ON');
    const table = this.ident();
    this.expect('op', '(');
    const column = this.ident();
    this.expect('op', ')');
    return { type: 'createIndex', name, table, column, unique };
  }

  insert() {
    this.expect('kw', 'INTO');
    const table = this.ident();
    let columns = null;
    if (this.accept('op', '(')) {
      columns = [];
      do columns.push(this.ident()); while (this.accept('op', ','));
      this.expect('op', ')');
    }
    this.expect('kw', 'VALUES');
    const rows = [];
    do {
      this.expect('op', '(');
      const vals = [];
      do vals.push(this.expr()); while (this.accept('op', ','));
      this.expect('op', ')');
      rows.push(vals);
    } while (this.accept('op', ','));
    return { type: 'insert', table, columns, rows };
  }

  update() {
    const table = this.ident();
    this.expect('kw', 'SET');
    const sets = [];
    do {
      const column = this.ident();
      this.expect('op', '=');
      sets.push({ column, value: this.expr() });
    } while (this.accept('op', ','));
    const where = this.accept('kw', 'WHERE') ? this.expr() : null;
    return { type: 'update', table, sets, where };
  }

  delete() {
    this.expect('kw', 'FROM');
    const table = this.ident();
    const where = this.accept('kw', 'WHERE') ? this.expr() : null;
    return { type: 'delete', table, where };
  }

  select() {
    this.expect('kw', 'SELECT');
    const distinct = !!this.accept('kw', 'DISTINCT');
    const columns = [];
    do {
      if (this.accept('op', '*')) { columns.push({ star: true }); continue; }
      if (this.is('ident') && this.peek(1).value === '.' && this.peek(2).value === '*') {
        const table = this.ident(); this.next(); this.next();
        columns.push({ star: true, table }); continue;
      }
      const expr = this.expr();
      let alias = null;
      if (this.accept('kw', 'AS')) alias = this.ident();
      else if (this.is('ident')) alias = this.ident();
      columns.push({ expr, alias });
    } while (this.accept('op', ','));

    let from = null;
    const joins = [];
    if (this.accept('kw', 'FROM')) {
      from = this.tableRef();
      for (;;) {
        let kind = null;
        if (this.accept('kw', 'LEFT')) { this.accept('kw', 'OUTER'); kind = 'left'; }
        else if (this.accept('kw', 'INNER')) kind = 'inner';
        if (kind || this.isKw('JOIN')) {
          this.expect('kw', 'JOIN');
          const ref = this.tableRef();
          this.expect('kw', 'ON');
          joins.push({ kind: kind || 'inner', ...ref, on: this.expr() });
        } else break;
      }
    }
    const where = this.accept('kw', 'WHERE') ? this.expr() : null;
    let groupBy = [];
    if (this.accept('kw', 'GROUP')) { this.expect('kw', 'BY'); do groupBy.push(this.expr()); while (this.accept('op', ',')); }
    const having = this.accept('kw', 'HAVING') ? this.expr() : null;
    const orderBy = [];
    if (this.accept('kw', 'ORDER')) {
      this.expect('kw', 'BY');
      do {
        const expr = this.expr();
        const desc = !!this.accept('kw', 'DESC');
        if (!desc) this.accept('kw', 'ASC');
        orderBy.push({ expr, desc });
      } while (this.accept('op', ','));
    }
    let limit = null, offset = 0;
    if (this.accept('kw', 'LIMIT')) limit = this.expect('number').value;
    if (this.accept('kw', 'OFFSET')) offset = this.expect('number').value;
    return { type: 'select', distinct, columns, from, joins, where, groupBy, having, orderBy, limit, offset };
  }

  tableRef() {
    const table = this.ident();
    let alias = table;
    if (this.accept('kw', 'AS')) alias = this.ident();
    else if (this.is('ident')) alias = this.ident();
    return { table, alias };
  }

  // Pratt parser
  expr(minBp = 0) {
    let left = this.prefix();
    for (;;) {
      const k = this.peek();
      let op = k.type === 'op' || k.type === 'kw' ? k.value : null;
      let negate = false;
      if (op === 'NOT' && ['IN', 'BETWEEN', 'LIKE'].includes(this.peek(1).value)) { negate = true; op = this.peek(1).value; }
      const bp = BINARY[op];
      if (bp === undefined || bp <= minBp) break;
      this.next();
      if (negate) this.next();
      if (op === 'IS') {
        const not = !!this.accept('kw', 'NOT');
        this.expect('kw', 'NULL');
        left = { type: 'isNull', expr: left, not };
      } else if (op === 'IN') {
        this.expect('op', '(');
        const list = [];
        do list.push(this.expr()); while (this.accept('op', ','));
        this.expect('op', ')');
        left = { type: 'in', expr: left, list, not: negate };
      } else if (op === 'BETWEEN') {
        const lo = this.expr(BINARY.AND), hi = (this.expect('kw', 'AND'), this.expr(BINARY.AND));
        left = { type: 'between', expr: left, lo, hi, not: negate };
      } else {
        left = { type: 'binary', op: op === '<>' ? '!=' : op, left, right: this.expr(bp), not: negate };
      }
    }
    return left;
  }

  prefix() {
    const k = this.next();
    if (k.type === 'number' || k.type === 'string') return { type: 'literal', value: k.value };
    if (k.type === 'kw' && k.value === 'NULL') return { type: 'literal', value: null };
    if (k.type === 'kw' && (k.value === 'TRUE' || k.value === 'FALSE')) return { type: 'literal', value: k.value === 'TRUE' };
    if (k.type === 'kw' && k.value === 'NOT') return { type: 'not', expr: this.expr(3) };
    if (k.type === 'op' && k.value === '-') return { type: 'neg', expr: this.expr(8) };
    if (k.type === 'op' && k.value === '(') { const e = this.expr(); this.expect('op', ')'); return e; }
    if (k.type === 'ident') {
      if (this.accept('op', '(')) {
        const name = k.value.toUpperCase();
        const args = [];
        let distinct = false, star = false;
        if (this.accept('op', '*')) star = true;
        else if (!this.isOp(')')) {
          distinct = !!this.accept('kw', 'DISTINCT');
          do args.push(this.expr()); while (this.accept('op', ','));
        }
        this.expect('op', ')');
        return { type: 'call', name, args, distinct, star };
      }
      if (this.accept('op', '.')) return { type: 'column', table: k.value, name: this.ident() };
      return { type: 'column', table: null, name: k.value };
    }
    throw new SqlError(`Unexpected token '${k.value ?? k.type}' in expression`);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Storage
// ─────────────────────────────────────────────────────────────────────────────
class Table {
  constructor(name, columns) {
    this.name = name;
    this.columns = columns;
    this.rows = new Map(); // rowid -> row object
    this.nextId = 1;
    this.indexes = new Map(); // column -> { name, unique, map: Map(value -> Set(rowid)) }
    for (const c of columns) if (c.unique) this.addIndex(`${name}_${c.name}_idx`, c.name, true);
  }

  column(name) {
    const c = this.columns.find(col => col.name.toLowerCase() === name.toLowerCase());
    if (!c) throw new SqlError(`No column '${name}' in table '${this.name}'`);
    return c;
  }

  addIndex(name, column, unique) {
    const col = this.column(column).name;
    const idx = { name, unique, map: new Map() };
    for (const [id, row] of this.rows) this.indexPut(idx, col, row[col], id);
    this.indexes.set(col, idx);
  }

  indexPut(idx, col, value, id) {
    if (value === null) return;
    let set = idx.map.get(value);
    if (!set) idx.map.set(value, (set = new Set()));
    if (idx.unique && set.size) throw new SqlError(`UNIQUE constraint failed: ${this.name}.${col}`);
    set.add(id);
  }

  coerce(col, v) {
    if (v === null || v === undefined) {
      if (col.notNull) throw new SqlError(`NOT NULL constraint failed: ${this.name}.${col.name}`);
      return null;
    }
    switch (col.type) {
      case 'INTEGER': if (typeof v === 'boolean') return +v; if (!Number.isFinite(+v)) throw new SqlError(`Type mismatch: ${col.name} expects INTEGER`); return Math.trunc(+v);
      case 'REAL': if (!Number.isFinite(+v)) throw new SqlError(`Type mismatch: ${col.name} expects REAL`); return +v;
      case 'BOOLEAN': return !!v;
      default: return String(v);
    }
  }

  insert(values) {
    const row = {};
    for (const c of this.columns) row[c.name] = this.coerce(c, values[c.name]);
    for (const [col, idx] of this.indexes) {
      if (idx.unique && row[col] !== null && idx.map.get(row[col])?.size) throw new SqlError(`UNIQUE constraint failed: ${this.name}.${col}`);
    }
    const id = this.nextId++;
    this.rows.set(id, row);
    for (const [col, idx] of this.indexes) this.indexPut(idx, col, row[col], id);
    return id;
  }

  remove(id) {
    const row = this.rows.get(id);
    for (const [col, idx] of this.indexes) {
      const set = idx.map.get(row[col]);
      if (set) { set.delete(id); if (!set.size) idx.map.delete(row[col]); }
    }
    this.rows.delete(id);
  }

  update(id, changes) {
    const old = this.rows.get(id);
    const next = { ...old };
    for (const [k, v] of Object.entries(changes)) next[k] = this.coerce(this.column(k), v);
    this.remove(id);
    try {
      this.rows.set(id, next);
      for (const [col, idx] of this.indexes) this.indexPut(idx, col, next[col], id);
    } catch (e) { // restore the old row so a failed UPDATE leaves no trace
      this.remove(id);
      this.rows.set(id, old);
      for (const [col, idx] of this.indexes) this.indexPut(idx, col, old[col], id);
      throw e;
    }
  }

  toJSON() {
    return {
      name: this.name, columns: this.columns, nextId: this.nextId,
      rows: [...this.rows], indexes: [...this.indexes].map(([col, i]) => ({ col, name: i.name, unique: i.unique })),
    };
  }

  static fromJSON(j) {
    const t = new Table(j.name, j.columns);
    t.indexes.clear();
    t.rows = new Map(j.rows);
    t.nextId = j.nextId;
    for (const i of j.indexes) t.addIndex(i.name, i.col, i.unique);
    return t;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Expression evaluation
// ─────────────────────────────────────────────────────────────────────────────
const AGGREGATES = new Set(['COUNT', 'SUM', 'AVG', 'MIN', 'MAX']);

function likeToRegex(pattern) {
  const esc = pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/%/g, '.*').replace(/_/g, '.');
  return new RegExp(`^${esc}$`, 'is');
}

function compare(a, b) {
  if (a === b) return 0;
  if (a === null) return -1;
  if (b === null) return 1;
  return a < b ? -1 : 1;
}

/** Context: { scopes: Map(alias -> row|null), group?: rows[] } */
function evaluate(e, ctx) {
  switch (e.type) {
    case 'literal': return e.value;
    case 'column': return resolveColumn(e, ctx);
    case 'neg': { const v = evaluate(e.expr, ctx); return v === null ? null : -v; }
    case 'not': { const v = evaluate(e.expr, ctx); return v === null ? null : !v; }
    case 'isNull': { const isNull = evaluate(e.expr, ctx) === null; return e.not ? !isNull : isNull; }
    case 'in': {
      const v = evaluate(e.expr, ctx);
      if (v === null) return null;
      const found = e.list.some(x => evaluate(x, ctx) === v);
      return e.not ? !found : found;
    }
    case 'between': {
      const v = evaluate(e.expr, ctx), lo = evaluate(e.lo, ctx), hi = evaluate(e.hi, ctx);
      if (v === null || lo === null || hi === null) return null;
      const r = v >= lo && v <= hi;
      return e.not ? !r : r;
    }
    case 'binary': return evalBinary(e, ctx);
    case 'call': return evalCall(e, ctx);
  }
  throw new SqlError(`Cannot evaluate ${e.type}`);
}

function resolveColumn(e, ctx) {
  if (e.table) {
    if (!ctx.scopes.has(e.table)) throw new SqlError(`Unknown table or alias '${e.table}'`);
    const row = ctx.scopes.get(e.table);
    if (row === null) return null; // unmatched side of a LEFT JOIN
    const key = Object.keys(row).find(k => k.toLowerCase() === e.name.toLowerCase());
    if (key === undefined) throw new SqlError(`No column '${e.name}' in '${e.table}'`);
    return row[key];
  }
  let found, hits = 0;
  for (const [alias, row] of ctx.scopes) {
    const cols = ctx.columnsOf.get(alias);
    const key = cols.find(k => k.toLowerCase() === e.name.toLowerCase());
    if (key !== undefined) { hits++; found = row === null ? null : row[key]; }
  }
  if (hits === 0) {
    if (ctx.aliases && ctx.aliases.has(e.name)) return ctx.aliases.get(e.name);
    throw new SqlError(`Unknown column '${e.name}'`);
  }
  if (hits > 1) throw new SqlError(`Ambiguous column '${e.name}'`);
  return found;
}

function evalBinary(e, ctx) {
  if (e.op === 'AND') {
    const l = evaluate(e.left, ctx);
    if (l === false) return false;
    const r = evaluate(e.right, ctx);
    if (r === false) return false;
    return l === null || r === null ? null : true;
  }
  if (e.op === 'OR') {
    const l = evaluate(e.left, ctx);
    if (l === true) return true;
    const r = evaluate(e.right, ctx);
    if (r === true) return true;
    return l === null || r === null ? null : false;
  }
  const l = evaluate(e.left, ctx), r = evaluate(e.right, ctx);
  if (l === null || r === null) return null; // three-valued logic
  switch (e.op) {
    case '+': return l + r;
    case '-': return l - r;
    case '*': return l * r;
    case '/': if (r === 0) return null; return Number.isInteger(l) && Number.isInteger(r) ? Math.trunc(l / r) : l / r;
    case '%': return r === 0 ? null : l % r;
    case '||': return String(l) + String(r);
    case '=': return l === r;
    case '!=': return l !== r;
    case '<': return l < r;
    case '<=': return l <= r;
    case '>': return l > r;
    case '>=': return l >= r;
    case 'LIKE': { const m = likeToRegex(String(r)).test(String(l)); return e.not ? !m : m; }
  }
  throw new SqlError(`Unknown operator ${e.op}`);
}

function evalCall(e, ctx) {
  if (AGGREGATES.has(e.name)) {
    if (!ctx.group) throw new SqlError(`Aggregate ${e.name}() used outside of an aggregate query`);
    if (e.star) return ctx.group.length;
    let vals = ctx.group.map(g => evaluate(e.args[0], g)).filter(v => v !== null);
    if (e.distinct) vals = [...new Set(vals)];
    switch (e.name) {
      case 'COUNT': return vals.length;
      case 'SUM': return vals.length ? vals.reduce((a, b) => a + b, 0) : null;
      case 'AVG': return vals.length ? vals.reduce((a, b) => a + b, 0) / vals.length : null;
      case 'MIN': return vals.length ? vals.reduce((a, b) => (compare(a, b) <= 0 ? a : b)) : null;
      case 'MAX': return vals.length ? vals.reduce((a, b) => (compare(a, b) >= 0 ? a : b)) : null;
    }
  }
  const args = e.args.map(a => evaluate(a, ctx));
  switch (e.name) {
    case 'UPPER': return args[0] === null ? null : String(args[0]).toUpperCase();
    case 'LOWER': return args[0] === null ? null : String(args[0]).toLowerCase();
    case 'LENGTH': return args[0] === null ? null : String(args[0]).length;
    case 'ABS': return args[0] === null ? null : Math.abs(args[0]);
    case 'ROUND': { if (args[0] === null) return null; const p = 10 ** (args[1] ?? 0); return Math.round(args[0] * p) / p; }
    case 'COALESCE': return args.find(a => a !== null) ?? null;
  }
  throw new SqlError(`Unknown function ${e.name}()`);
}

function hasAggregate(e) {
  if (!e || typeof e !== 'object') return false;
  if (e.type === 'call' && AGGREGATES.has(e.name)) return true;
  return Object.values(e).some(v => (Array.isArray(v) ? v.some(hasAggregate) : hasAggregate(v)));
}

function exprName(e) {
  switch (e.type) {
    case 'column': return e.name;
    case 'literal': return String(e.value);
    case 'call': return `${e.name}(${e.star ? '*' : e.args.map(exprName).join(', ')})`;
    case 'binary': return `${exprName(e.left)} ${e.op} ${exprName(e.right)}`;
    default: return e.type;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Planner: find "col = constant" conjuncts that can use an index
// ─────────────────────────────────────────────────────────────────────────────
function conjuncts(e) {
  if (!e) return [];
  if (e.type === 'binary' && e.op === 'AND') return [...conjuncts(e.left), ...conjuncts(e.right)];
  return [e];
}

function planAccess(table, alias, where) {
  for (const c of conjuncts(where)) {
    let col, lit;
    if (c.type === 'binary' && c.op === '=') {
      if (c.left.type === 'column' && c.right.type === 'literal') [col, lit] = [c.left, c.right];
      else if (c.right.type === 'column' && c.left.type === 'literal') [col, lit] = [c.right, c.left];
    }
    if (col && (!col.table || col.table === alias)) {
      const name = table.columns.find(x => x.name.toLowerCase() === col.name.toLowerCase())?.name;
      if (name && table.indexes.has(name)) return { kind: 'index', column: name, value: lit.value, index: table.indexes.get(name).name };
    }
    if (c.type === 'in' && !c.not && c.expr.type === 'column' && c.list.every(x => x.type === 'literal')) {
      const name = table.columns.find(x => x.name.toLowerCase() === c.expr.name.toLowerCase())?.name;
      if (name && table.indexes.has(name)) return { kind: 'indexIn', column: name, values: c.list.map(x => x.value), index: table.indexes.get(name).name };
    }
  }
  return { kind: 'scan' };
}

function* accessRows(table, plan) {
  if (plan.kind === 'scan') { yield* table.rows.entries(); return; }
  const idx = table.indexes.get(plan.column);
  const values = plan.kind === 'index' ? [plan.value] : plan.values;
  for (const v of values) for (const id of idx.map.get(v) || []) yield [id, table.rows.get(id)];
}

// ─────────────────────────────────────────────────────────────────────────────
// Database
// ─────────────────────────────────────────────────────────────────────────────
class Database {
  constructor() { this.tables = new Map(); this.snapshot = null; }

  table(name) {
    const t = this.tables.get(name.toLowerCase());
    if (!t) throw new SqlError(`No such table '${name}'`);
    return t;
  }

  /** Run one or more statements; returns the result of the last one. */
  exec(sql) {
    const stmts = new Parser(sql).parseScript();
    let result = null;
    for (const s of stmts) result = this.run(s);
    return result;
  }

  /** Convenience: run a SELECT and return just the rows. */
  query(sql) { return this.exec(sql).rows; }

  run(s) {
    switch (s.type) {
      case 'create': {
        if (this.tables.has(s.name.toLowerCase())) {
          if (s.ifNotExists) return { changes: 0 };
          throw new SqlError(`Table '${s.name}' already exists`);
        }
        if (s.columns.filter(c => c.primaryKey).length > 1) throw new SqlError('Only one PRIMARY KEY column is supported');
        this.tables.set(s.name.toLowerCase(), new Table(s.name, s.columns));
        return { changes: 0 };
      }
      case 'createIndex': this.table(s.table).addIndex(s.name, s.column, s.unique); return { changes: 0 };
      case 'drop':
        if (!this.tables.delete(s.table.toLowerCase()) && !s.ifExists) throw new SqlError(`No such table '${s.table}'`);
        return { changes: 0 };
      case 'insert': return this.insert(s);
      case 'update': return this.mutate(s, (t, id, ctx) => {
        const changes = {};
        for (const set of s.sets) changes[t.column(set.column).name] = evaluate(set.value, ctx);
        t.update(id, changes);
      });
      case 'delete': return this.mutate(s, (t, id) => t.remove(id));
      case 'select': return this.select(s);
      case 'explain': return { rows: this.explain(s.stmt), columns: ['step', 'detail'] };
      case 'begin':
        if (this.snapshot) throw new SqlError('Transaction already in progress');
        this.snapshot = JSON.stringify(this.serialize());
        return { changes: 0 };
      case 'commit':
        if (!this.snapshot) throw new SqlError('No transaction in progress');
        this.snapshot = null;
        return { changes: 0 };
      case 'rollback':
        if (!this.snapshot) throw new SqlError('No transaction in progress');
        this.restore(JSON.parse(this.snapshot));
        this.snapshot = null;
        return { changes: 0 };
    }
    throw new SqlError(`Unsupported statement ${s.type}`);
  }

  insert(s) {
    const t = this.table(s.table);
    const cols = s.columns ? s.columns.map(c => t.column(c).name) : t.columns.map(c => c.name);
    const empty = { scopes: new Map(), columnsOf: new Map() };
    // Validate every row first so a multi-row INSERT is atomic
    const prepared = s.rows.map(vals => {
      if (vals.length !== cols.length) throw new SqlError(`Expected ${cols.length} values but got ${vals.length}`);
      const obj = {};
      cols.forEach((c, i) => { obj[c] = evaluate(vals[i], empty); });
      return obj;
    });
    const inserted = [];
    try {
      for (const obj of prepared) inserted.push(t.insert(obj));
    } catch (e) {
      for (const id of inserted) t.remove(id);
      throw e;
    }
    return { changes: inserted.length };
  }

  mutate(s, fn) {
    const t = this.table(s.table);
    const plan = planAccess(t, t.name, s.where);
    const targets = [];
    for (const [id, row] of accessRows(t, plan)) {
      const ctx = { scopes: new Map([[t.name, row]]), columnsOf: new Map([[t.name, Object.keys(row)]]) };
      if (!s.where || evaluate(s.where, ctx) === true) targets.push([id, ctx]);
    }
    for (const [id, ctx] of targets) fn(t, id, ctx);
    return { changes: targets.length };
  }

  /** Builds the joined row contexts (FROM + JOINs + WHERE). */
  sourceRows(s) {
    if (!s.from) return [{ scopes: new Map(), columnsOf: new Map() }];
    const base = this.table(s.from.table);
    const columnsOf = new Map([[s.from.alias, base.columns.map(c => c.name)]]);
    for (const j of s.joins) columnsOf.set(j.alias, this.table(j.table).columns.map(c => c.name));

    const plan = s.joins.length ? planAccess(base, s.from.alias, null) : planAccess(base, s.from.alias, s.where);
    let rows = [];
    for (const [, row] of accessRows(base, plan)) rows.push(new Map([[s.from.alias, row]]));

    for (const j of s.joins) {
      const right = this.table(j.table);
      const out = [];
      // Hash join when the ON clause is a simple equality between both sides
      const eq = j.on.type === 'binary' && j.on.op === '=' && j.on.left.type === 'column' && j.on.right.type === 'column';
      let rightCol, leftExpr;
      if (eq) {
        if (j.on.right.table === j.alias) [rightCol, leftExpr] = [j.on.right, j.on.left];
        else if (j.on.left.table === j.alias) [rightCol, leftExpr] = [j.on.left, j.on.right];
      }
      if (rightCol) {
        const colName = right.column(rightCol.name).name;
        const hash = new Map();
        for (const r of right.rows.values()) {
          const k = r[colName];
          if (k === null) continue;
          if (!hash.has(k)) hash.set(k, []);
          hash.get(k).push(r);
        }
        for (const scopes of rows) {
          const key = evaluate(leftExpr, { scopes, columnsOf });
          const matches = hash.get(key) || [];
          for (const r of matches) out.push(new Map([...scopes, [j.alias, r]]));
          if (!matches.length && j.kind === 'left') out.push(new Map([...scopes, [j.alias, null]]));
        }
      } else { // nested loop for arbitrary ON conditions
        for (const scopes of rows) {
          let matched = false;
          for (const r of right.rows.values()) {
            const cand = new Map([...scopes, [j.alias, r]]);
            if (evaluate(j.on, { scopes: cand, columnsOf }) === true) { out.push(cand); matched = true; }
          }
          if (!matched && j.kind === 'left') out.push(new Map([...scopes, [j.alias, null]]));
        }
      }
      rows = out;
    }

    const ctxs = rows.map(scopes => ({ scopes, columnsOf }));
    return s.where ? ctxs.filter(c => evaluate(s.where, c) === true) : ctxs;
  }

  select(s) {
    let ctxs = this.sourceRows(s);

    // Expand projection (handle * and t.*)
    const proj = [];
    for (const c of s.columns) {
      if (c.star) {
        const aliases = c.table ? [c.table] : [...(ctxs[0]?.columnsOf.keys() || this.aliasesOf(s))];
        for (const a of aliases) {
          const cols = ctxs[0]?.columnsOf.get(a) || this.table(s.from.alias === a ? s.from.table : s.joins.find(j => j.alias === a).table).columns.map(x => x.name);
          for (const col of cols) proj.push({ expr: { type: 'column', table: a, name: col }, name: col });
        }
      } else proj.push({ expr: c.expr, name: c.alias || exprName(c.expr) });
    }

    const aggregate = s.groupBy.length > 0 || proj.some(p => hasAggregate(p.expr)) || hasAggregate(s.having);
    let out; // [{ values, sortCtx }]

    if (aggregate) {
      const groups = new Map();
      for (const c of ctxs) {
        const key = JSON.stringify(s.groupBy.map(g => evaluate(g, c)));
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(c);
      }
      if (!groups.size && !s.groupBy.length) groups.set('[]', []); // SELECT COUNT(*) FROM empty
      out = [];
      for (const members of groups.values()) {
        const first = members[0] || { scopes: new Map(), columnsOf: ctxs[0]?.columnsOf || new Map() };
        const gctx = { ...first, group: members };
        const values = proj.map(p => evaluate(p.expr, gctx));
        gctx.aliases = new Map(proj.map((p, i) => [p.name, values[i]]));
        if (s.having && evaluate(s.having, gctx) !== true) continue;
        out.push({ values, sortCtx: gctx });
      }
    } else {
      out = ctxs.map(c => {
        const values = proj.map(p => evaluate(p.expr, c));
        return { values, sortCtx: { ...c, aliases: new Map(proj.map((p, i) => [p.name, values[i]])) } };
      });
    }

    if (s.distinct) {
      const seen = new Set();
      out = out.filter(r => { const k = JSON.stringify(r.values); if (seen.has(k)) return false; seen.add(k); return true; });
    }

    if (s.orderBy.length) {
      const keyed = out.map(r => ({ r, keys: s.orderBy.map(o => this.orderKey(o.expr, r, proj)) }));
      keyed.sort((a, b) => {
        for (let i = 0; i < s.orderBy.length; i++) {
          const c = compare(a.keys[i], b.keys[i]);
          if (c) return s.orderBy[i].desc ? -c : c;
        }
        return 0;
      });
      out = keyed.map(k => k.r);
    }

    const end = s.limit === null ? undefined : s.offset + s.limit;
    out = out.slice(s.offset, end);
    const columns = proj.map(p => p.name);
    return { columns, rows: out.map(r => Object.fromEntries(columns.map((c, i) => [c, r.values[i]]))) };
  }

  orderKey(expr, r, proj) {
    // ORDER BY 2 -> second output column; ORDER BY alias -> that output column
    if (expr.type === 'literal' && Number.isInteger(expr.value)) return r.values[expr.value - 1];
    if (expr.type === 'column' && !expr.table) {
      const i = proj.findIndex(p => p.name === expr.name);
      if (i >= 0) return r.values[i];
    }
    return evaluate(expr, r.sortCtx);
  }

  aliasesOf(s) { return s.from ? [s.from.alias, ...s.joins.map(j => j.alias)] : []; }

  explain(s) {
    const steps = [];
    if (s.from) {
      const t = this.table(s.from.table);
      const plan = s.joins.length ? { kind: 'scan' } : planAccess(t, s.from.alias, s.where);
      steps.push({ step: 'access', detail: plan.kind === 'scan' ? `FULL SCAN ${t.name} (${t.rows.size} rows)` : `INDEX LOOKUP ${t.name} USING ${plan.index} (${plan.column})` });
      for (const j of s.joins) {
        const hash = j.on.type === 'binary' && j.on.op === '=' && j.on.left.type === 'column' && j.on.right.type === 'column';
        steps.push({ step: 'join', detail: `${j.kind.toUpperCase()} ${hash ? 'HASH' : 'NESTED LOOP'} JOIN ${j.table} AS ${j.alias}` });
      }
    }
    if (s.where) steps.push({ step: 'filter', detail: 'WHERE' });
    if (s.groupBy.length || s.columns.some(c => c.expr && hasAggregate(c.expr))) steps.push({ step: 'aggregate', detail: s.groupBy.length ? `GROUP BY ${s.groupBy.map(exprName).join(', ')}` : 'single group' });
    if (s.having) steps.push({ step: 'filter', detail: 'HAVING' });
    if (s.distinct) steps.push({ step: 'distinct', detail: 'hash dedupe' });
    if (s.orderBy.length) steps.push({ step: 'sort', detail: s.orderBy.map(o => exprName(o.expr) + (o.desc ? ' DESC' : '')).join(', ') });
    if (s.limit !== null || s.offset) steps.push({ step: 'limit', detail: `LIMIT ${s.limit ?? '∞'} OFFSET ${s.offset}` });
    return steps;
  }

  serialize() { return { tables: [...this.tables.values()].map(t => t.toJSON()) }; }
  restore(data) {
    this.tables = new Map(data.tables.map(j => [j.name.toLowerCase(), Table.fromJSON(j)]));
  }
  save(file) { fs.writeFileSync(file, JSON.stringify(this.serialize())); }
  static load(file) { const db = new Database(); db.restore(JSON.parse(fs.readFileSync(file, 'utf8'))); return db; }
}

module.exports = { Database, SqlError, tokenize, Parser };
