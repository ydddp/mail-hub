// Native integrity_check is synchronous. Run it off the HTTP event loop,
// against a private file so SQLite cannot consume a sibling WAL from storage.
const { parentPort, workerData } = require('node:worker_threads');
const { copyFileSync, constants } = require('node:fs');
const Database = require('better-sqlite3');

if (workerData.source) copyFileSync(workerData.source, workerData.path, constants.COPYFILE_EXCL);
const db = new Database(workerData.path, { readonly: true, fileMustExist: true });
let integrity;
let tables;
try {
  db.pragma('trusted_schema = OFF');
  integrity = db.pragma('integrity_check(1)', { simple: true });
  if (integrity !== 'ok') throw new Error('Integrity check failed');
  tables = db.prepare("SELECT name FROM pragma_table_list WHERE schema='main' AND type='table' ORDER BY name").all().map(row => row.name);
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
parentPort.postMessage({ integrity, tables });
