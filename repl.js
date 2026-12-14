#!/usr/bin/env node
'use strict';
// Interactive shell:  node repl.js [database.json]
const readline = require('readline');
const fs = require('fs');
const { Database, SqlError } = require('./minisql');

const file = process.argv[2];
const db = file && fs.existsSync(file) ? Database.load(file) : new Database();

function printTable(columns, rows) {
  if (!rows.length) { console.log('(0 rows)'); return; }
  const fmt = v => (v === null ? 'NULL' : String(v));
  const widths = columns.map(c => Math.max(c.length, ...rows.map(r => fmt(r[c]).length)));
  const line = (cells) => '│ ' + cells.map((c, i) => c.padEnd(widths[i])).join(' │ ') + ' │';
  const sep = (l, m, r) => l + widths.map(w => '─'.repeat(w + 2)).join(m) + r;
  console.log(sep('┌', '┬', '┐'));
  console.log(line(columns));
  console.log(sep('├', '┼', '┤'));
  for (const r of rows) console.log(line(columns.map(c => fmt(r[c]))));
  console.log(sep('└', '┴', '┘'));
  console.log(`(${rows.length} row${rows.length === 1 ? '' : 's'})`);
}

const rl = readline.createInterface({ input: process.stdin, output: process.stdout, prompt: 'minisql> ' });
console.log('minisql — type SQL ending with ";", or .tables, .schema <table>, .save [file], .exit');
let buffer = '';
rl.prompt();

rl.on('line', line => {
  const trimmed = line.trim();
  if (!buffer && trimmed.startsWith('.')) {
    const [cmd, arg] = trimmed.split(/\s+/);
    if (cmd === '.exit') return rl.close();
    if (cmd === '.tables') console.log([...db.tables.values()].map(t => `${t.name} (${t.rows.size} rows)`).join('\n') || '(no tables)');
    else if (cmd === '.schema') {
      try {
        const t = db.table(arg || '');
        console.log(`CREATE TABLE ${t.name} (\n` + t.columns.map(c => `  ${c.name} ${c.type}${c.primaryKey ? ' PRIMARY KEY' : ''}${c.notNull && !c.primaryKey ? ' NOT NULL' : ''}${c.unique && !c.primaryKey ? ' UNIQUE' : ''}`).join(',\n') + '\n);');
        for (const [col, idx] of t.indexes) console.log(`-- index ${idx.name} on ${col}${idx.unique ? ' (unique)' : ''}`);
      } catch (e) { console.log(`Error: ${e.message}`); }
    } else if (cmd === '.save') {
      const target = arg || file;
      if (!target) console.log('Usage: .save <file>');
      else { db.save(target); console.log(`Saved to ${target}`); }
    } else console.log(`Unknown command ${cmd}`);
    return rl.prompt();
  }
  buffer += line + '\n';
  if (!trimmed.endsWith(';')) { rl.setPrompt('    ...> '); return rl.prompt(); }
  const t0 = process.hrtime.bigint();
  try {
    const res = db.exec(buffer);
    const ms = Number(process.hrtime.bigint() - t0) / 1e6;
    if (res && res.rows) printTable(res.columns, res.rows);
    else if (res) console.log(`OK, ${res.changes} row(s) affected`);
    console.log(`\x1b[2m${ms.toFixed(2)} ms\x1b[0m`);
  } catch (e) {
    console.log(`\x1b[31mError:\x1b[0m ${e instanceof SqlError ? e.message : e.stack}`);
  }
  buffer = '';
  rl.setPrompt('minisql> ');
  rl.prompt();
});

rl.on('close', () => { if (file) db.save(file); process.exit(0); });
