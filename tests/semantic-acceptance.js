'use strict';

const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const test = require('node:test');
const vm = require('node:vm');
const { mergeFile, rowDiff } = require('../src/studio/core/studio-merge');

function inDatabase(image, operation) {
  const db = new DatabaseSync(':memory:');
  try {
    if (image) db.deserialize(image);
    db.exec('PRAGMA foreign_keys = ON');
    return operation(db);
  } finally {
    db.close();
  }
}

function fixture(sql, base) {
  return inDatabase(base, db => {
    db.exec(sql);
    const image = Buffer.from(db.serialize());
    assert.equal(image.subarray(0, 16).toString('ascii'), 'SQLite format 3\0');
    return image;
  });
}

function readRows(image, sql) {
  return inDatabase(image, db => {
    const query = db.prepare(sql);
    query.setReadBigInts(true);
    query.setReturnArrays(true);
    return query.all();
  });
}

function checkDatabase(image) {
  assert.deepEqual(readRows(image, 'PRAGMA integrity_check'), [['ok']]);
  assert.deepEqual(readRows(image, 'PRAGMA foreign_key_check'), []);
}

function merge(path, base, main, task) {
  const inputs = [base, main, task];
  const originals = inputs.map(buffer => Buffer.from(buffer));
  try {
    return mergeFile(path, base, main, task);
  } finally {
    inputs.forEach((buffer, i) => assert.deepEqual(buffer, originals[i], 'merge changed an input image'));
  }
}

function success(result) {
  assert.equal(result.ok, true, result.reason);
  assert.ok(Buffer.isBuffer(result.data), 'successful merges return a Buffer');
  return result.data;
}

function conflict(result) {
  assert.equal(result.ok, false);
  assert.equal(typeof result.reason, 'string');
  assert.ok(result.reason.trim().length);
  assert.equal(result.data, undefined, 'a conflicting merge returned a replacement image');
}

function twoFunctions(left, right) {
  return Buffer.from('function left() { return ' + left + '; } function right() { return ' + right + '; }\n');
}

test('JavaScript edits to separate functions on the same line both survive', () => {
  const data = success(merge('helpers.js', twoFunctions(1, 2), twoFunctions(10, 2), twoFunctions(1, 20)));
  const values = vm.runInNewContext(data.toString('utf8') + '\nJSON.stringify([left(), right()])');
  assert.deepEqual(JSON.parse(values), [10, 20]);
});

test('different changes to the same JavaScript symbol conflict', () => {
  conflict(merge('helpers.js', twoFunctions(1, 2), twoFunctions(10, 2), twoFunctions(11, 2)));
});

test('JavaScript fast paths preserve the chosen bytes for unchanged or identical branches', () => {
  const original = twoFunctions(1, 2);
  const revised = Buffer.concat([Buffer.from('// an annotation\r\n'), twoFunctions(10, 2)]);
  for (const [main, task] of [[original, revised], [revised, original], [revised, revised]]) {
    assert.deepEqual(success(merge('helpers.js', original, main, task)), revised);
  }
});

const base = fixture(`
  CREATE TABLE items (id INTEGER PRIMARY KEY, label TEXT NOT NULL);
  INSERT INTO items VALUES (1, 'one'), (2, 'two'), (3, 'three');
`);
const queryItems = 'SELECT id, label FROM items ORDER BY id';

test('row diff reports the table, primary key, direction and prior/new data', () => {
  const after = fixture(`
    UPDATE items SET label = 'one-amended' WHERE id = 1;
    DELETE FROM items WHERE id = 2;
    INSERT INTO items VALUES (4, 'four-added');
  `, base);
  const diff = rowDiff(base, after);
  assert.equal(diff.total, 3);
  assert.equal(diff.rows.length, 3);
  assert.deepEqual(diff.rows.map(row => row.kind).sort(), ['delete', 'insert', 'update']);
  const rows = Object.fromEntries(diff.rows.map(row => [row.kind, row]));
  for (const [kind, id] of [['update', 1], ['delete', 2], ['insert', 4]]) {
    const row = rows[kind];
    assert.equal(row.table, 'items');
    assert.ok(JSON.stringify(row.key).includes(String(id)), 'missing primary key for ' + kind);
  }
  assert.ok(JSON.stringify(rows.update.before).includes('"one"'));
  assert.ok(JSON.stringify(rows.update.after).includes('one-amended'));
  assert.ok(JSON.stringify(rows.delete.before).includes('"two"'));
  assert.equal(rows.delete.after, null);
  assert.equal(rows.insert.before, null);
  assert.ok(JSON.stringify(rows.insert.after).includes('four-added'));
  assert.equal(rowDiff(base, base).total, 0);
});

test('row diff counts all changes while respecting default and explicit preview limits', () => {
  const empty = fixture('CREATE TABLE items (id INTEGER PRIMARY KEY)');
  const filled = fixture(`
    WITH RECURSIVE count(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM count WHERE n < 205)
    INSERT INTO items(id) SELECT n FROM count;
  `, empty);
  for (const [options, expectedLength] of [[undefined, 200], [{ limit: 2 }, 2]]) {
    const diff = rowDiff(empty, filled, options);
    assert.equal(diff.total, 205);
    assert.equal(diff.rows.length, expectedLength);
    assert.equal(new Set(diff.rows.map(row => JSON.stringify(row.key))).size, expectedLength);
    assert.ok(diff.rows.every(row => row.kind === 'insert' && row.table === 'items'));
  }
});

test('SQLite merges independent row updates, deletes and inserts in both branch orders', () => {
  const left = fixture("UPDATE items SET label='left' WHERE id=1; DELETE FROM items WHERE id=2", base);
  const right = fixture("UPDATE items SET label='right' WHERE id=3; INSERT INTO items VALUES(4,'new')", base);
  for (const [main, task] of [[left, right], [right, left]]) {
    const data = success(merge('items.sqlite', base, main, task));
    checkDatabase(data);
    assert.deepEqual(readRows(data, queryItems), [[1n, 'left'], [3n, 'right'], [4n, 'new']]);
  }
});

test('SQLite unchanged and identical branches preserve their logical contents', () => {
  const revised = fixture("UPDATE items SET label='revised' WHERE id=2", base);
  for (const [main, task] of [[base, revised], [revised, base], [revised, revised]]) {
    const data = success(merge('items.sqlite', base, main, task));
    checkDatabase(data);
    assert.deepEqual(readRows(data, queryItems), [[1n, 'one'], [2n, 'revised'], [3n, 'three']]);
  }
});

test('SQLite conflicting updates, delete versus update, and colliding inserts fail without mutating any source', () => {
  const collisions = [
    ["UPDATE items SET label='left' WHERE id=1", "UPDATE items SET label='right' WHERE id=1"],
    ["DELETE FROM items WHERE id=1", "UPDATE items SET label='surviving' WHERE id=1"],
    ["INSERT INTO items VALUES(4,'left')", "INSERT INTO items VALUES(4,'right')"],
  ];
  for (const [first, second] of collisions) {
    const left = fixture(first, base);
    const right = fixture(second, base);
    for (const [main, task] of [[left, right], [right, left]]) {
      conflict(merge('items.sqlite', base, main, task));
      for (const image of [base, main, task]) checkDatabase(image);
    }
  }
});

test('a combined foreign-key violation conflicts even though each input is valid', () => {
  const original = fixture(`
    CREATE TABLE parent (id INTEGER PRIMARY KEY);
    CREATE TABLE child (id INTEGER PRIMARY KEY, parent_id INTEGER REFERENCES parent(id));
    INSERT INTO parent VALUES (1), (2);
  `);
  const deleteParent = fixture('DELETE FROM parent WHERE id=1', original);
  const addChild = fixture('INSERT INTO child VALUES(11,1)', original);
  for (const [main, task] of [[deleteParent, addChild], [addChild, deleteParent]]) {
    conflict(merge('family.sqlite', original, main, task));
    for (const image of [original, main, task]) checkDatabase(image);
    assert.deepEqual(readRows(deleteParent, 'SELECT id FROM parent'), [[2n]]);
    assert.deepEqual(readRows(addChild, 'SELECT id, parent_id FROM child'), [[11n, 1n]]);
  }
});

test('changes that introduce a parent and its dependent child can merge together', () => {
  const original = fixture(`
    CREATE TABLE z_parent (id INTEGER PRIMARY KEY, label TEXT);
    CREATE TABLE a_child (id INTEGER PRIMARY KEY, parent_id INTEGER NOT NULL REFERENCES z_parent(id));
    INSERT INTO z_parent VALUES (1,'original');
  `);
  const update = fixture("UPDATE z_parent SET label='amended' WHERE id=1", original);
  const family = fixture("INSERT INTO z_parent VALUES(2,'new'); INSERT INTO a_child VALUES(20,2)", original);
  for (const [main, task] of [[update, family], [family, update]]) {
    const data = success(merge('family.sqlite', original, main, task));
    checkDatabase(data);
    assert.deepEqual(readRows(data, 'SELECT * FROM z_parent ORDER BY id'), [[1n, 'amended'], [2n, 'new']]);
    assert.deepEqual(readRows(data, 'SELECT * FROM a_child'), [[20n, 2n]]);
  }
});

test('64-bit keys and integer data remain exact in row previews and SQLite output', () => {
  const original = fixture(`
    CREATE TABLE counters (id INTEGER PRIMARY KEY, n INTEGER NOT NULL);
    INSERT INTO counters VALUES(9007199254740992,0),(9007199254740993,1);
  `);
  const left = fixture('UPDATE counters SET n=9223372036854775807 WHERE id=9007199254740992', original);
  const right = fixture('UPDATE counters SET n=-9223372036854775808 WHERE id=9007199254740993', original);
  const data = success(merge('counters.sqlite', original, left, right));
  checkDatabase(data);
  assert.deepEqual(readRows(data, 'SELECT id,n FROM counters ORDER BY id'), [
    [9007199254740992n, 9223372036854775807n],
    [9007199254740993n, -9223372036854775808n],
  ]);
  const diff = rowDiff(original, data);
  assert.equal(diff.total, 2);
  for (const [id, value] of [['9007199254740992', '9223372036854775807'], ['9007199254740993', '-9223372036854775808']]) {
    const row = diff.rows.find(change => JSON.stringify(change.key).includes(id));
    assert.ok(row, 'missing exact key ' + id);
    assert.equal(row.kind, 'update');
    assert.ok(JSON.stringify(row.after).includes(value), 'missing exact value ' + value);
  }
});

test('concurrent schema and row edits fail closed in either branch order', () => {
  const schema = fixture("ALTER TABLE items ADD COLUMN color TEXT DEFAULT 'blue'", base);
  const changed = fixture("UPDATE items SET label='different' WHERE id=3", base);
  for (const [main, task] of [[schema, changed], [changed, schema]]) {
    conflict(merge('items.sqlite', base, main, task));
    for (const image of [base, main, task]) checkDatabase(image);
    assert.deepEqual(readRows(schema, 'SELECT DISTINCT color FROM items'), [['blue']]);
    assert.deepEqual(readRows(changed, 'SELECT label FROM items WHERE id=3'), [['different']]);
  }
});

test('deleting a parent cannot implicitly erase or rewrite a child introduced on the other branch', () => {
  for (const action of ['CASCADE', 'SET NULL']) {
    const original = fixture(`
      CREATE TABLE p (id INTEGER PRIMARY KEY);
      CREATE TABLE c (id INTEGER PRIMARY KEY, parent_id INTEGER REFERENCES p(id) ON DELETE ${action});
      INSERT INTO p VALUES (1);
    `);
    const addChild = fixture('INSERT INTO c VALUES(8,1)', original);
    const deleteParent = fixture('DELETE FROM p WHERE id=1', original);
    for (const [main, task] of [[addChild, deleteParent], [deleteParent, addChild]]) {
      conflict(merge('family.sqlite', original, main, task));
    }
    assert.deepEqual(readRows(addChild, 'SELECT * FROM c'), [[8n, 1n]]);
  }
});

test('SQLite conflict policies cannot discard an independent insert during merge', () => {
  for (const policy of ['REPLACE', 'IGNORE']) {
    const original = fixture(`CREATE TABLE names (id INTEGER PRIMARY KEY, label TEXT UNIQUE ON CONFLICT ${policy})`);
    const left = fixture("INSERT INTO names VALUES(2,'same')", original);
    const right = fixture("INSERT INTO names VALUES(3,'same')", original);
    for (const [main, task] of [[left, right], [right, left]]) {
      conflict(merge('names.sqlite', original, main, task));
    }
  }
});

test('SQLite positive and negative infinities remain distinct from each other and from NULL', () => {
  const original = fixture(`
    CREATE TABLE samples (id INTEGER PRIMARY KEY, reading REAL);
    INSERT INTO samples VALUES(1,NULL),(2,1e999),(3,4);
  `);
  const extremes = fixture('UPDATE samples SET reading=1e999 WHERE id=1; UPDATE samples SET reading=-1e999 WHERE id=2', original);
  const ordinary = fixture('UPDATE samples SET reading=5 WHERE id=3', original);
  const diff = rowDiff(original, extremes);
  assert.equal(diff.total, 2);
  for (const change of diff.rows) {
    assert.equal(change.kind, 'update');
    assert.notEqual(JSON.stringify(change.before), JSON.stringify(change.after));
  }
  for (const [main, task] of [[extremes, ordinary], [ordinary, extremes]]) {
    const data = success(merge('readings.sqlite', original, main, task));
    assert.deepEqual(readRows(data, 'SELECT id, reading FROM samples ORDER BY id'), [
      [1n, Infinity], [2n, -Infinity], [3n, 5],
    ]);
  }
});

test('AUTOINCREMENT preserves the largest previously allocated ID even after that row was deleted', () => {
  const original = fixture(`
    CREATE TABLE messages (id INTEGER PRIMARY KEY AUTOINCREMENT, body TEXT);
    INSERT INTO messages(body) VALUES('one'),('two');
  `);
  const left = fixture("UPDATE messages SET body='left' WHERE id=1", original);
  const right = fixture(`
    UPDATE messages SET body='right' WHERE id=2;
    INSERT INTO messages VALUES(500,'later deleted');
    DELETE FROM messages WHERE id=500;
  `, original);
  for (const [main, task] of [[left, right], [right, left]]) {
    const data = success(merge('messages.sqlite', original, main, task));
    const withNext = fixture("INSERT INTO messages(body) VALUES('next')", data);
    assert.deepEqual(readRows(withNext, 'SELECT * FROM messages ORDER BY id'), [
      [1n, 'left'], [2n, 'right'], [501n, 'next'],
    ]);
  }
});
