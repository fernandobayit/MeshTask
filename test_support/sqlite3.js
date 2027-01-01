// Optional local test adapter only. Run with NODE_PATH="$PWD/test_support"
// when the MeshCentral sqlite3 driver is unavailable. Never load in the server.
// Executes db2's SQL on Node's built-in SQLite, with callbacks on microtasks.
// This does not simulate the native driver's worker threads or locking.
'use strict';
const { DatabaseSync } = require('node:sqlite');

class Database {
    constructor(file, flags, callback) {
        this.db = new DatabaseSync(file);
        queueMicrotask(() => (callback || flags)(null));
    }

    serialize(fn) { fn(); }

    close(callback) {
        this.db.close();
        queueMicrotask(callback);
    }

    query(method, sql, values, callback) {
        if (typeof values === 'function') {
            callback = values;
            values = [];
        }
        let result;
        try {
            const statement = this.db.prepare(sql);
            // db2 mixes 1-based numeric indexes and named $N bindings.
            const params = Array.isArray(values) ? values : [Object.fromEntries(
                Object.entries(values || {}).map(([k, v]) => [/^\d+$/.test(k) ? '$' + k : k, v])
            )];
            result = statement[method](...params);
        } catch (err) {
            if (!callback) throw err;
            return queueMicrotask(() => callback(err));
        }
        if (callback) queueMicrotask(() => callback.call(result, null, result));
    }

    run(...args) { this.query('run', ...args); }
    get(...args) { this.query('get', ...args); }
    all(...args) { this.query('all', ...args); }
}

module.exports = { Database, OPEN_READWRITE: 2, OPEN_CREATE: 4 };
