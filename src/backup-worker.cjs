// Native integrity_check is synchronous. Run it off the HTTP event loop,
// against a private file so SQLite cannot consume a sibling WAL from storage.
const { parentPort, workerData } = require('node:worker_threads');
const { closeSync, constants, fstatSync, openSync, readSync, writeSync } = require('node:fs');
const Database = require('better-sqlite3');

// Read the file identified by the parent, not a later replacement at the same path.
function copySnapshot({ source, path }) {
  const input = openSync(source.path, constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0));
  try {
    const st = fstatSync(input, { bigint: true });
    if (!st.isFile() || st.nlink !== 1n || st.dev !== source.dev || st.ino !== source.ino || st.size !== source.size) {
      throw new Error('Snapshot changed');
    }
    const output = openSync(path, 'wx', 0o600);
    try {
      const buf = Buffer.allocUnsafe(256 * 1024);
      let remaining = Number(st.size);
      while (remaining > 0) {
        const n = readSync(input, buf, 0, Math.min(remaining, buf.length));
        if (!n || writeSync(output, buf, 0, n) !== n) throw new Error('Snapshot copy interrupted');
        remaining -= n;
      }
    } finally { closeSync(output); }
  } finally { closeSync(input); }
}
if (workerData.source) copySnapshot(workerData);
const db = new Database(workerData.path, { readonly: true, fileMustExist: true });
let tables;
try {
  db.pragma('trusted_schema = OFF');
  const integrity = db.pragma('integrity_check(1)', { simple: true });
  if (integrity !== 'ok') throw new Error('Integrity check failed');
  tables = Object.keys(workerData.schema);
  const columns = db.prepare('SELECT name FROM pragma_table_info(?)');
  const table = db.prepare("SELECT 1 FROM pragma_table_list WHERE schema='main' AND type='table' AND name=?");
  for (const [name, required] of Object.entries(workerData.schema)) {
    if (!table.get(name)) throw new Error('Missing table');
    const actual = new Set(columns.all(name).map(row => row.name));
    if (!required.every(column => actual.has(column))) throw new Error('Missing column');
  }
} finally {
  db.close();
}
parentPort.postMessage({ tables });
