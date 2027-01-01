/**
* @description MeshCentral-ScriptTask database module (SQLite)
* @author Fernando Lima (based on Ryan Blenis' NeDB/Mongo db.js)
* @license Apache-2.0
*
* SQLite persistence for the ScriptTask plugin. Independent file
* (<datapath>/plugin-scripttask.sqlite), same table-style API as the old
* NeDB/Mongo module so scripttask.js keeps a uniform call surface.
*
* On first run, if the legacy NeDB file (plugin-scripttask.db) exists and
* the SQLite db is empty, all documents are migrated automatically
* (scripts, folders, jobs, schedules, variables) and the NeDB file is
* renamed to plugin-scripttask.db.migrated-<ts> as backup.
*
* Uses the same sqlite3 driver MeshCentral core ships (require('sqlite3')),
* resolved from MeshCentral's node_modules.
*/

"use strict";
var fs = null;
var path = null;

function log(msg) { console.log('PLUGIN: ScriptTask DB: ' + msg); }

module.exports.CreateDB = function (meshserver) {
    var obj = {};
    obj.parent = meshserver;
    obj.dbVersion = 2; // schema version of this module
    obj.migrated = false;

    // Resolve sqlite3 from MeshCentral's own node_modules (same driver as core)
    function requireSqlite3() {
        try { return require('sqlite3'); } catch (e) { }
        var candidates = [];
        // D6: o node_modules do PRÓPRIO plugin é o 1º fallback (antes pegava
        // dirname(__dirname) e pulava ele)
        try { candidates.push(require('path').join(__dirname, 'node_modules', 'sqlite3')); } catch (e) { }
        if (meshserver && meshserver.parentpath) candidates.push(require('path').join(meshserver.parentpath, 'node_modules', 'sqlite3'));
        try {
            // walk up from this file: plugins/scripttask -> plugins -> <datapath> -> parent install dir
            var p = __dirname;
            for (var i = 0; i < 6; i++) {
                p = require('path').dirname(p);
                candidates.push(require('path').join(p, 'node_modules', 'sqlite3'));
            }
        } catch (e) { }
        for (var c in candidates) {
            try { return require(candidates[c]); } catch (e) { }
        }
        throw new Error('sqlite3 driver not found (MeshCentral node_modules)');
    }

    fs = fs || require('fs');
    path = path || require('path');

    var sqlite3 = requireSqlite3();
    var datapath = (meshserver && (meshserver.datapath || (meshserver.parent && meshserver.parent.datapath))) || '.';
    var sqliteFile = path.join(datapath, 'plugin-scripttask.sqlite');
    var nedbFile = path.join(datapath, 'plugin-scripttask.db');

    obj.sqliteFile = sqliteFile;

    // ---------- schema ----------
    var SCHEMA =
        'CREATE TABLE IF NOT EXISTS docs (' +
        '  id TEXT PRIMARY KEY,' +            // _id (random like NeDB for compat)
        '  type TEXT NOT NULL,' +             // script | folder | job | jobSchedule | variable | meta
        '  name TEXT,' +                      // name for scripts/folders/variables
        '  path TEXT,' +                      // script/folder path
        '  scriptId TEXT,' +                  // jobs/schedules
        '  node TEXT,' +                      // jobs/schedules
        '  completeTime INTEGER,' +           // jobs
        '  dispatchTime INTEGER,' +           // jobs
        '  queueTime INTEGER,' +              // jobs
        '  nextRun INTEGER,' +                // schedules
        '  filter TEXT,' +                    // schedules targeting a device filter (0.1.0)
        '  doc TEXT NOT NULL' +               // full JSON document (source of truth)
        ');' +
        'CREATE INDEX IF NOT EXISTS idx_docs_type ON docs(type);' +
        'CREATE INDEX IF NOT EXISTS idx_docs_scriptid ON docs(scriptId);' +
        'CREATE INDEX IF NOT EXISTS idx_docs_node ON docs(node);' +
        'CREATE INDEX IF NOT EXISTS idx_docs_path ON docs(path);' +
        'CREATE INDEX IF NOT EXISTS idx_docs_complete ON docs(completeTime);' +
        'CREATE INDEX IF NOT EXISTS idx_docs_name ON docs(name);';

    var db = null;
    var serialQueue = [];   // serialize all writes: sqlite3 is async-callback and we need determinism
    var draining = false;

    function enqueue(fn) { serialQueue.push(fn); drain(); }
    function drain() {
        if (draining) return;
        draining = true;
        var step = function () {
            var fn = serialQueue.shift();
            if (fn == null) { draining = false; return; }
            try { fn(step); } catch (e) { log('write error: ' + e); step(); }
        };
        step();
    }

    function randId() {
        // 16-char id compatible with existing NeDB ids
        var chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789';
        var s = '';
        for (var i = 0; i < 16; i++) s += chars[Math.floor(Math.random() * chars.length)];
        return s;
    }

    // ---------- init ----------
    obj.initFunctions = function () {
        obj.updateDBVersion = function (new_version) {
            return new Promise(function (res, rej) {
                enqueue(function (next) {
                    db.run("INSERT INTO docs (id, type, doc) VALUES ($1, 'meta', $2) ON CONFLICT(id) DO UPDATE SET doc = excluded.doc",
                        {'$1': 'db_version', '$2':JSON.stringify({ type: 'db_version', version: new_version }) },
                        function (e) { next(); (e ? rej(e) : res()); });
                });
            });
        };

        obj.getDBVersion = function () {
            return new Promise(function (res) {
                db.get("SELECT doc FROM docs WHERE id = 'db_version'", [], function (e, row) {
                    if (e) { log('getDBVersion error: ' + e); return res(1); }
                    var v = 1;
                    if (row && row.doc) { try { v = (JSON.parse(row.doc).version || 1); } catch (ex) { log('corrupt db_version doc: ' + ex); } }
                    res(v);
                });
            });
        };

        // ---------- scripts / folders ----------
        // 0.1.9: generic insert (for ephemeral scripts)
        obj.insert = function (doc) {
            if (!doc._id) doc._id = randId();
            if (!doc.type) doc.type = 'script';
            return insertDoc(doc).then(function () { return doc; });
        };

        obj.addScript = function (name, content, path_, filetype) {
            if (path_ == null) path_ = 'Shared';
            if (filetype == 'bash') content = content.split('\r\n').join('\n').split('\r').join('\n');
            var id = randId();
            var sObj = {
                type: 'script', _id: id, path: path_, name: name, content: content,
                contentHash: require('crypto').createHash('sha384').update(content).digest('hex'),
                filetype: filetype
            };
            return insertDoc(sObj).then(function () { return sObj; });
        };

        obj.addFolder = function (name, path_) {
            var id = randId();
            var sObj = { type: 'folder', _id: id, path: path_, name: name };
            return insertDoc(sObj).then(function () { return sObj; });
        };

        obj.getScriptTree = function () {
            return new Promise(function (res, rej) {
                db.all("SELECT doc FROM docs WHERE type IN ('script','folder') ORDER BY LOWER(path), type, LOWER(name)", [], function (e, rows) {
                    if (e) return rej(e);
                    res(rows.map(function (r) { return JSON.parse(r.doc); }).filter(function (d) { return d.ephemeral !== true; })
                        .map(function (d) { return { name: d.name, path: d.path, type: d.type, filetype: d.filetype, _id: d._id }; }));
                });
            });
        };

        obj.update = function (id, args) {
            return new Promise(function (res, rej) {
                enqueue(function (next) {
                    // D3: SELECT dentro da fila serial — read-modify-write atômico;
                    // antes, dois update() intercalados liam o mesmo doc e um
                    // sobrescrevia os campos do outro (lost update).
                    db.get('SELECT doc FROM docs WHERE id = $1', {'$1': id }, function (e, row) {
                        if (e) { next(); return rej(e); }
                        if (!row) { next(); return res({ updated: 0 }); }
                        var d;
                        try { d = JSON.parse(row.doc); } catch (pe) { next(); log('corrupt doc on update ' + id + ': ' + pe); return rej(pe); }
                        for (var k in args) { if (args[k] !== undefined) d[k] = args[k]; }
                        if (d.type == 'script' && d.content != null) {
                            if (d.filetype == 'bash') d.content = d.content.split('\r\n').join('\n').split('\r').join('\n');
                            d.contentHash = require('crypto').createHash('sha384').update(d.content).digest('hex');
                        }
                        db.run('UPDATE docs SET doc = $1, name = $2, path = $3, completeTime = $4, dispatchTime = $5, queueTime = $6, nextRun = $7 WHERE id = $8',
                            {'$1': JSON.stringify(d), '$2':d.name || null, '$3':d.path || null,
                              4: (d.completeTime != null ? d.completeTime : null),
                              5: (d.dispatchTime != null ? d.dispatchTime : null),
                              6: (d.queueTime != null ? d.queueTime : null),
                              7: (d.nextRun != null ? d.nextRun : null), 8: id },
                            function (e2) { next(); (e2 ? rej(e2) : res({ updated: 1 })); });
                    });
                });
            });
        };

        obj.delete = function (id) {
            return new Promise(function (res, rej) {
                enqueue(function (next) {
                    db.run('DELETE FROM docs WHERE id = $1', {'$1': id }, function (e) { next(); (e ? rej(e) : res({ deleted: this.changes })); });
                });
            });
        };

        obj.deleteByPath = function (path_) {
            return new Promise(function (res, rej) {
                enqueue(function (next) {
                    db.run("DELETE FROM docs WHERE path = $1 AND type IN ('script','folder')", {'$1': path_ }, function (e) { next(); (e ? rej(e) : res()); });
                });
            });
        };

        // S11: GC — scripts efêmeros (ad-hoc) sem NENHUM job referenciando
        // (clearAll/deleção de schedule nunca passam pelo jobComplete). Só
        // remove efêmeros criados há mais de graceSec (janela do dispatch).
        obj.deleteOrphanEphemeralScripts = function (graceSec) {
            if (graceSec == null) graceSec = 3600;
            return new Promise(function (res, rej) {
                enqueue(function (next) {
                    db.run("DELETE FROM docs WHERE type='script' AND json_extract(doc, '$.ephemeral') = 1 AND (json_extract(doc, '$.created') IS NULL OR json_extract(doc, '$.created') < $1) AND NOT EXISTS (SELECT 1 FROM docs j WHERE j.type = 'job' AND j.scriptId = docs.id)", {'$1': Math.floor(new Date() / 1000) - graceSec }, function (e) { next(); (e ? rej(e) : res(this.changes)); });
                });
            });
        };

        obj.deleteJobSchedulesForScript = function (id) {
            return new Promise(function (res, rej) {
                enqueue(function (next) {
                    db.run("DELETE FROM docs WHERE scriptId = $1 AND type = 'jobSchedule'", {'$1': id }, function (e) { next(); (e ? rej(e) : res()); });
                });
            });
        };

        obj.getByPath = function (path_) {
            return new Promise(function (res, rej) {
                db.all("SELECT doc FROM docs WHERE type IN ('script','folder') AND path = $1", {'$1': path_ }, function (e, rows) {
                    if (e) return rej(e); res(rows.map(rowDoc).filter(Boolean));
                });
            });
        };

        obj.get = function (id) {
            if (id == null || id == 'null') return Promise.resolve([]);
            return new Promise(function (res, rej) {
                db.all('SELECT doc FROM docs WHERE id = $1', {'$1': id }, function (e, rows) {
                    if (e) return rej(e); res(rows.map(rowDoc).filter(Boolean));
                });
            });
        };

        // ---------- jobs ----------
        obj.addJob = function (passedObj) {
            var nowTime = Math.floor(new Date() / 1000);
            var defaultObj = {
                type: 'job', queueTime: nowTime, dontQueueUntil: nowTime, dispatchTime: null,
                completeTime: null, node: null, scriptId: null, scriptName: null,
                replaceVars: null, returnVal: null, errorVal: null, returnAct: null,
                runBy: null, jobSchedule: null
            };
            var jObj = Object.assign({}, defaultObj, passedObj);
            if (jObj.node == null || jObj.scriptId == null) { log('Could not add job (node/scriptId null)'); return Promise.resolve(false); }
            jObj._id = randId();
            return insertDoc(jObj).then(function () { return jObj; });
        };

        obj.addJobSchedule = function (schedObj) {
            schedObj.type = 'jobSchedule';
            if (schedObj.node == null && schedObj.filter == null) { log('Could not add job schedule (no node/filter)'); return Promise.resolve(false); }
            schedObj._id = randId();
            return insertDoc(schedObj).then(function () { return schedObj; });
        };

        obj.removeJobSchedule = function (id) { return obj.delete(id); };

        obj.getSchedulesDueForJob = function (scheduleId) {
            var nowTime = Math.floor(new Date() / 1000);
            // D14: 'lim' morto (concatenação SQL pré-parametrizada) removido;
            // o SQL real usa $3.
            var sql = "SELECT doc FROM docs WHERE type = 'jobSchedule'" + (scheduleId ? ' AND id = $3' : '');
            var params = scheduleId ? { '$3': scheduleId } : {};
            return new Promise(function (res, rej) {
                db.all(sql, params, function (e, rows) {
                    if (e) return rej(e);
                    res(rows.map(rowDoc).filter(function (s) {
                        if (!s || s.startAt == null || !(s.startAt <= nowTime)) return false;
                        if (s.endAt != null && s.endAt <= nowTime) return false;
                        // nextRun é a última ocorrência consumida. O agendador
                        // confere o intervalo/dia antes de consultar a frota.
                        return s.nextRun == null || (s.recur !== 'once' && s.nextRun < nowTime);
                    }));
                });
            });
        };

        obj.deletePendingJobsForNode = function (node) {
            return new Promise(function (res, rej) {
                enqueue(function (next) {
                    db.run("DELETE FROM docs WHERE type = 'job' AND node = $1 AND completeTime IS NULL", {'$1': node }, function (e) { next(); (e ? rej(e) : res()); });
                });
            });
        };

        // 0.1.8: jobs dispatched > timeoutSec ago with no completion (stale)
    // 1.0.1: never-dispatched jobs expire only after queueExpirySec (7 days) of
    //        eligibility (past dontQueueUntil) — they wait for their agent to
    //        reconnect; future-dated jobs (dontQueueUntil > now) are NEVER stale.
    obj.getStaleJobs = function (now, timeoutSec, queueExpirySec) {
        if (queueExpirySec == null) queueExpirySec = timeoutSec;
        return new Promise(function (resolve, reject) {
            // Never-dispatched jobs expire 7 days after they become ELIGIBLE
            // (baseline = max(queueTime, dontQueueUntil)) — a job queued months
            // ahead of its slot waits for the slot, then 7 days for its agent.
            db.all("SELECT id, doc, completeTime, dispatchTime FROM docs WHERE type = 'job' AND completeTime IS NULL AND (json_extract(doc, '$.dontQueueUntil') IS NULL OR json_extract(doc, '$.dontQueueUntil') <= $2) AND ((dispatchTime IS NOT NULL AND dispatchTime < $1) OR (dispatchTime IS NULL AND queueTime < $3 AND (json_extract(doc, '$.dontQueueUntil') IS NULL OR json_extract(doc, '$.dontQueueUntil') < $3)))", { $1: now - timeoutSec, $2: now, $3: now - queueExpirySec }, function (err, rows) {
                if (err) return reject(err);
                resolve(rows.map(function (r) { return rowDoc(r); }));
            });
        });
    };

    obj.getPendingJobs = function (nodeScope) {
            if (nodeScope == null || !Array.isArray(nodeScope)) return Promise.resolve(false);
            var nowTime = Math.floor(new Date() / 1000);
            // D8: IN() com 1 parâmetro por nó estoura SQLITE_MAX_VARIABLE_NUMBER
            // em frotas grandes — fatiar em chunks de ~900 e unir resultados.
            if (nodeScope.length == 0) return Promise.resolve([]);
            var CHUNK = 900;
            var chunks = [];
            for (var ci = 0; ci < nodeScope.length; ci += CHUNK) chunks.push(nodeScope.slice(ci, ci + CHUNK));
            return Promise.all(chunks.map(function (chunk) {
                var inClause = chunk.map(function (n, i) { return '$' + (i + 2); }).join(',');
                var params = { '$1': nowTime };
                chunk.forEach(function (n, i) { params['$' + (i + 2)] = n; });
                return new Promise(function (res, rej) {
                    // S2: dispatchTime IS NULL — apenas jobs virgens entram no dispatch
                    // normal; job despachado aguardando conclusão NUNCA é reenviado pelo
                    // tick (evita reexecutar script não-idempotente após restart do agente).
                    db.all("SELECT doc FROM docs WHERE type = 'job' AND node IN (" + inClause + ") AND completeTime IS NULL AND dispatchTime IS NULL AND (json_extract(doc, '$.dontQueueUntil') IS NULL OR json_extract(doc, '$.dontQueueUntil') <= $1)", params, function (e, rows) {
                        if (e) return rej(e); res(rows.map(rowDoc).filter(Boolean));
                    });
                });
            })).then(function (all) {
                return all.reduce(function (a, b) { return a.concat(b); }, []);
            });
        };

        // S1: quantos jobs do mesmo script continuam pendentes (para o cleanup
        // de scripts efêmeros só apagar quando o ÚLTIMO job concluir).
        obj.countPendingJobsForScript = function (scriptId, excludeJobId) {
            return new Promise(function (res, rej) {
                db.get("SELECT COUNT(*) AS n FROM docs WHERE type = 'job' AND scriptId = $1 AND completeTime IS NULL AND id != $2", {'$1': scriptId, '$2': excludeJobId || '' }, function (e, row) {
                    if (e) return rej(e); res(row ? row.n : 0);
                });
            });
        };

        obj.getJobNodeHistory = function (nodeId) {
            return new Promise(function (res, rej) {
                db.all("SELECT doc FROM docs WHERE type = 'job' AND node = $1 ORDER BY queueTime DESC LIMIT 200", {'$1': nodeId }, function (e, rows) {
                    if (e) return rej(e); res(rows.map(rowDoc).filter(Boolean));
                });
            });
        };

        obj.getJobScriptHistory = function (scriptId) {
            return new Promise(function (res, rej) {
                db.all("SELECT doc FROM docs WHERE type = 'job' AND scriptId = $1 ORDER BY COALESCE(completeTime, 0) DESC, queueTime DESC LIMIT 200", {'$1': scriptId }, function (e, rows) {
                    if (e) return rej(e); res(rows.map(rowDoc).filter(Boolean));
                });
            });
        };

        obj.updateScriptJobName = function (scriptId, scriptName) {
            return new Promise(function (res, rej) {
                enqueue(function (next) {
                    db.run("UPDATE docs SET name = $1, doc = json_set(doc, '$.scriptName', json($2)) WHERE type = 'job' AND scriptId = $3",
                        {'$1': scriptName, '$2': JSON.stringify(scriptName), '$3': scriptId },
                        function (e2) { next(); (e2 ? rej(e2) : res()); });
                });
            });
        };

        obj.getJobSchedulesForScript = function (scriptId) {
            return new Promise(function (res, rej) {
                db.all("SELECT doc FROM docs WHERE type = 'jobSchedule' AND scriptId = $1", {'$1': scriptId }, function (e, rows) {
                    if (e) return rej(e); res(rows.map(rowDoc).filter(Boolean));
                });
            });
        };

        obj.getJobSchedulesForNode = function (nodeId) {
            return new Promise(function (res, rej) {
                db.all("SELECT doc FROM docs WHERE type = 'jobSchedule' AND node = $1", {'$1': nodeId }, function (e, rows) {
                    if (e) return rej(e); res(rows.map(rowDoc).filter(Boolean));
                });
            });
        };

        // schedules that target a FILTER (new in 0.1.0)
        // 0.1.9: get ALL schedules (for global mode)
        obj.getAllJobSchedules = function () {
            return new Promise(function (res, rej) {
                db.all("SELECT doc FROM docs WHERE type = 'jobSchedule' ORDER BY queueTime DESC", [], function (e, rows) {
                    if (e) return rej(e); res(rows.map(rowDoc).filter(Boolean));
                });
            });
        };

        obj.getJobSchedulesForFilter = function () {
            return new Promise(function (res, rej) {
                db.all("SELECT doc FROM docs WHERE type = 'jobSchedule' AND filter IS NOT NULL", [], function (e, rows) {
                    if (e) return rej(e); res(rows.map(rowDoc).filter(Boolean));
                });
            });
        };

        obj.getIncompleteJobsForSchedule = function (schedId) {
            return new Promise(function (res, rej) {
                db.all("SELECT doc FROM docs WHERE type = 'job' AND json_extract(doc, '$.jobSchedule') = $1 AND completeTime IS NULL", {'$1': schedId }, function (e, rows) {
                    if (e) return rej(e); res(rows.map(rowDoc).filter(Boolean));
                });
            });
        };

        obj.deletePendingJobsForSchedule = function (schedId) {
            return new Promise(function (res, rej) {
                enqueue(function (next) {
                    db.run("DELETE FROM docs WHERE type = 'job' AND json_extract(doc, '$.jobSchedule') = $1 AND completeTime IS NULL", {'$1': schedId }, function (e) { next(); (e ? rej(e) : res()); });
                });
            });
        };

        obj.deleteOldHistory = function () {
            var oldTime = Math.floor(new Date() / 1000) - (86400 * 90);
            return new Promise(function (res, rej) {
                enqueue(function (next) {
                    db.run("DELETE FROM docs WHERE type = 'job' AND completeTime IS NOT NULL AND completeTime <= $1", {'$1': oldTime }, function (e) { next(); (e ? rej(e) : res()); });
                });
            });
        };

        // ---------- variables ----------
        obj.addVariable = function (name, scope, scopeTarget, value) {
            var id = randId();
            var vObj = { type: 'variable', _id: id, name: name, scope: scope, scopeTarget: scopeTarget, value: value };
            return insertDoc(vObj).then(function () { return vObj; });
        };

        obj.getVariables = function (limiters) {
            if (limiters != null) {
                // D15: names vazio gerava 'IN ()' (erro de sintaxe) — contrato
                // passa a devolver [] em vez de rejeitar.
                if (!Array.isArray(limiters.names) || limiters.names.length == 0) return Promise.resolve([]);
                return new Promise(function (res, rej) {
                    db.all("SELECT doc FROM docs WHERE type = 'variable' AND name IN (" + limiters.names.map(function (_, i) { return '$' + (i + 1); }).join(',') + ') ORDER BY LOWER(name)',
                        limiters.names.reduce(function (a, n, i) { a['$' + (i + 1)] = n; return a; }, {}), function (e, rows) {
                            if (e) return rej(e);
                            var docs = rows.map(rowDoc).filter(function (v) {
                                return (v.scope == 'global') ||
                                    (v.scope == 'script' && v.scopeTarget == limiters.scriptId) ||
                                    (v.scope == 'mesh' && v.scopeTarget == limiters.meshId) ||
                                    (v.scope == 'node' && v.scopeTarget == limiters.nodeId);
                            });
                            res(docs);
                        });
                });
            } else {
                return new Promise(function (res, rej) {
                    db.all("SELECT doc FROM docs WHERE type = 'variable' ORDER BY LOWER(name)", [], function (e, rows) {
                        if (e) return rej(e); res(rows.map(rowDoc).filter(Boolean));
                    });
                });
            }
        };

        // filter schedules listing for UI
        obj.getAllFilterSchedules = obj.getJobSchedulesForFilter;

        obj.checkDefaults = function () {
            db.get("SELECT doc FROM docs WHERE type = 'folder' AND name = 'Shared' AND path = 'Shared'", [], function (e, row) {
                if (!e && !row) obj.addFolder('Shared', 'Shared').catch(function (er) { log('checkDefaults addFolder: ' + er); });
            });
        };

        // ---------- migration from NeDB ----------
        obj.migrateFromNedb = function () {
            return new Promise(function (resolve) {
                if (!fs.existsSync(nedbFile)) return resolve({ migrated: false, reason: 'no-nedb-file' });
                // D1: migração retomável — INSERT OR REPLACE com mesmo _id é
                // idempotente; NÃO exigimos banco alvo vazio (crash parcial já não
                // deixa o restante preso para sempre).
                var raw = fs.readFileSync(nedbFile, 'utf8').split('\n');
                var docs = [];
                for (var i in raw) {
                    if (!raw[i] || raw[i].charAt(0) != '{') continue;
                    try {
                        var d = JSON.parse(raw[i]);
                        if (!d || !d.type || !d._id || d.$$indexCreated != null) continue;
                        // D12: timestamps legados em string-ISO viravam TEXT na coluna
                        // INTEGER e anulavam deletes/getStaleJobs (ordenacao SQLite).
                        ['completeTime', 'dispatchTime', 'queueTime', 'nextRun'].forEach(function (f) {
                            if (typeof d[f] == 'string') { var t = Date.parse(d[f]); d[f] = isNaN(t) ? null : Math.floor(t / 1000); }
                        });
                        docs.push(d);
                    } catch (ex) { }
                }
                if (docs.length == 0) return resolve({ migrated: false, reason: 'no-docs' });
                var done = 0, failed = 0;
                for (var k in docs) {
                    (function (doc) {
                        insertDoc(doc).then(function () { if (++done + failed == docs.length) finish(); })
                            .catch(function () { failed++; if (done + failed == docs.length) finish(); });
                    })(docs[k]);
                }
                function finish() {
                    if (failed > 0) {
                        // D2: NÃO renomeia o NeDB com falhas de inserção — os docs
                        // faltantes ficam retomáveis no próximo boot (nada é perdido).
                        log('Migration incomplete: ' + done + ' ok, ' + failed + ' failed — NeDB kept for retry');
                        resolve({ migrated: false, reason: 'partial-fail', docs: done, failed: failed });
                        return;
                    }
                    var bak = nedbFile + '.migrated-' + Math.floor(new Date() / 1000);
                    try { fs.renameSync(nedbFile, bak); } catch (ex) { log('NeDB backup rename failed: ' + ex); }
                    log('Migrated ' + done + ' documents from NeDB to SQLite (backup: ' + path.basename(bak) + ')');
                    obj.migrated = true;
                    resolve({ migrated: true, docs: done, failed: 0, backup: bak });
                }
            });
        };

        obj.close = function () {
            return new Promise(function (res) { db.close(function () { res(); }); });
        };

        // (checkDefaults é chamado após a migração, em obj.ready)
    };

    function rowDoc(r) {
        // D4: doc corrompido no banco NÃO pode quebrar a query inteira (nem o
        // processo) — linha inválida é pulada com log.
        try { return JSON.parse(r.doc); } catch (e) { log('corrupt row doc (id ' + r.id + ') skipped: ' + e); return null; }
    }

    function insertDoc(d) {
        return new Promise(function (res, rej) {
            enqueue(function (next) {
                db.run('INSERT OR REPLACE INTO docs (id, type, name, path, scriptId, node, completeTime, dispatchTime, queueTime, nextRun, filter, doc) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)',
                    {'$1': d._id, '$2':d.type, '$3':d.name || null, '$4':d.path || null, '$5':d.scriptId || null,
                      6: d.node || null, 7: (d.completeTime != null ? d.completeTime : null),
                      8: (d.dispatchTime != null ? d.dispatchTime : null), 9: (d.queueTime != null ? d.queueTime : null),
                      10: (d.nextRun != null ? d.nextRun : null), 11: d.filter || null, 12: JSON.stringify(d) },
                    function (e) { next(); (e ? rej(e) : res()); });
            });
        });
    }

    // filter column needs to exist in schema (added after initial draft; included in SCHEMA below via extra index)
    // ---------- open ----------
    var ready = new Promise(function (resolve, reject) {
        db = new sqlite3.Database(sqliteFile, sqlite3.OPEN_READWRITE | sqlite3.OPEN_CREATE, function (err) {
            if (err) {
                log('open failed (' + err + '), retrying without flags');
                db = new sqlite3.Database(sqliteFile, function (err2) {
                    if (err2) return reject(err2);
                    afterOpen(resolve, reject);
                });
                return;
            }
            afterOpen(resolve, reject);
        });
    });

    function afterOpen(resolve, reject) {
        db.serialize(function () {
            db.run('PRAGMA journal_mode = WAL');
            db.run('PRAGMA synchronous = NORMAL');
            // S5: busy_timeout — segundo acesso externo ao arquivo (backup/admin)
            // não falha imediatamente com SQLITE_BUSY.
            db.run('PRAGMA busy_timeout = 5000');
            SCHEMA.split(';').forEach(function (stmt) {
                if (stmt.trim()) db.run(stmt + ';');
            });
            db.run('CREATE INDEX IF NOT EXISTS idx_docs_filter ON docs(filter)', [], function (e) { if (e) log('index filter: ' + e); });
            // S4: índice único parcial — impede que fluxos concorrentes
            // (tick do queueRun e jobComplete→makeJobsFromSchedules) criem jobs
            // duplicados do mesmo slot (schedule + dontQueueUntil + node).
            // Jobs ad-hoc (sem jobSchedule) não são afetados (NULL distinto).
            db.run("CREATE UNIQUE INDEX IF NOT EXISTS idx_docs_job_slot ON docs(json_extract(doc, '$.jobSchedule'), json_extract(doc, '$.dontQueueUntil'), node) WHERE type = 'job' AND completeTime IS NULL", [], function (e) { if (e) log('index job_slot: ' + e); resolve(); });
        });
    }

    // initFunctions must only run after schema is ready; migration runs BEFORE
    // initFunctions so checkDefaults doesn't duplicate the 'Shared' folder from the migrated data.
    obj.ready = ready.then(function () {
        obj.initFunctions();           // define todas as funções (incl. migrateFromNedb)
        return obj.migrateFromNedb().then(function (m) {
            obj.checkDefaults();       // depois da migração: não duplica 'Shared'
            return m;
        });
    });

    return obj;
};