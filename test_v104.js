// Regression tests — v1.0.4 fixes (B2 gate granular, B3 slot vazio + throttle, P3 retenção) — node test_v104.js
"use strict";
let pass = 0, fail = 0;
function t(name, cond) { if (cond) { pass++; console.log('  OK ' + name); } else { fail++; console.log('  FALHOU: ' + name); } }

const path = require('path');
const mod = require(__dirname + '/scripttask.js');

function makePlugin(dbStub) {
    var meshServer = {
        debug: function(){},
        db: { GetAllTypeNoTypeField: function(type, domain, cb){ cb(null, []); } },
        webserver: { wsagents: {}, wssessions: {}, users: {}, meshes: {}, domains: [{id:''}] },
        connectivityByNode: {},
        DispatchEvent: function(){}
    };
    var plugin = mod.scripttask({ parent: meshServer });
    plugin.db = dbStub;
    plugin.dbReady = Promise.resolve(dbStub);
    return plugin;
}
function recordedDb(incompleteJobs) {
    var created = [], updated = [];
    return {
        docs: created, updates: updated,
        getIncompleteJobsForSchedule: async function () { return incompleteJobs; },
        addJob: async function (job) { created.push(job); return job; },
        update: async function (id, args) { updated.push({ id: id, args: args }); return { updated: 1 }; }
    };
}

(async function main() {
    var now = Math.floor(Date.now() / 1000);

    // === B2: gate granular por dispositivo ===
    console.log('\n=== B2 gate granular ===');
    var db = recordedDb([{ node: 'node/offline', _id: 'j1' }]);
    var p = makePlugin(db);
    await p.addScheduleJobs({ _id: 'S1', scheduledBy: 'admin', node: null }, 'sc1', 'script', now, ['node/offline', 'node/fresh', 'node/other']);
    t('JOB criado para dispositivo novo (fresh)', db.docs.some(function (j) { return j.node == 'node/fresh'; }));
    t('JOB criado para os demais dispositivos', db.docs.some(function (j) { return j.node == 'node/other'; }));
    t('sem duplicar job do dispositivo com job pendente', !db.docs.some(function (j) { return j.node == 'node/offline'; }));
    t('nextRun avançou mesmo com 1 pendente', db.updates.some(function (u) { return u.id == 'S1' && u.args.nextRun === now; }));

    var db2 = recordedDb([{ node: 'node/gone', _id: 'j2' }]);
    var p2 = makePlugin(db2);
    await p2.addScheduleJobs({ _id: 'S2', scheduledBy: 'admin', node: null }, 'sc1', 'script', now, ['node/a']);
    t('pendente de nó FORA do filtro não bloqueia os alvos', db2.docs.some(function (j) { return j.node == 'node/a'; }));

    var db3 = recordedDb([{ node: 'node/x', _id: 'j3' }]);
    var p3 = makePlugin(db3);
    await p3.addScheduleJobs({ _id: 'S3', scheduledBy: 'admin', node: 'node/x' }, 'sc1', 'script', now, null);
    t('nó direto com pendente: sem job duplicado', db3.docs.length == 0);
    t('nó direto com pendente: nextRun avança', db3.updates.some(function (u) { return u.id == 'S3' && u.args.nextRun === now; }));

    var db3b = recordedDb([]);
    var p3b = makePlugin(db3b);
    await p3b.addScheduleJobs({ _id: 'S3b', scheduledBy: 'admin', node: 'node/y' }, 'sc1', 'script', now, null);
    t('nó direto sem pendente: job criado', db3b.docs.length == 1 && db3b.docs[0].node == 'node/y');

    // === B3: slot vazio é consumido ===
    console.log('\n=== B3 slot vazio ===');
    var db4 = recordedDb([]);
    var p4 = makePlugin(db4);
    await p4.addScheduleJobs({ _id: 'S4', scheduledBy: 'admin', node: null }, 'sc1', 'script', now, []);
    t('match 0: nenhum job criado', db4.docs.length == 0);
    t('match 0: slot consumido (nextRun avança)', db4.updates.some(function (u) { return u.id == 'S4' && u.args.nextRun === now; }));

    // === B3: throttle de log ===
    console.log('\n=== B3 throttle de log ===');
    var p5 = makePlugin(recordedDb([]));
    var logs = 0;
    p5.consoleLog = function () { logs++; };
    p5.throttledLog('match0:X', 'primeiro');
    p5.throttledLog('match0:X', 'segundo');
    t('repetição dentro de 1h suprimida', logs == 1);
    p5.throttleState['match0:X'] = Math.floor(Date.now() / 1000) - 3601;
    p5.throttledLog('match0:X', 'terceiro');
    t('após 1h o log retorna', logs == 2);
    p5.throttledLog('match0:Y', 'outro agendamento');
    t('chave diferente loga imediatamente', logs == 3);

    // === P3: retenção 30 dias (db2 real em tmp isolado) ===
    console.log('\n=== P3 retenção 30 dias ===');
    const fs = require('fs'), os = require('os');
    const TESTDIR = fs.mkdtempSync(path.join(os.tmpdir(), 'st-v104-test-'));
    process.env.SQLITE_TEST_PATH = TESTDIR;
    var dbr;
    try {
    const CreateDB = require(__dirname + '/db2.js').CreateDB;
    var dbr = CreateDB({ datapath: TESTDIR, parentpath: null });
    await dbr.ready;
    var sc = await dbr.addScript('ret.sh', '#!/bin/bash\necho oi\n', 'Shared', 'bash');
    var jOld = await dbr.addJob({ scriptId: sc._id, node: 'node/old', runBy: 'admin' });
    var jNew = await dbr.addJob({ scriptId: sc._id, node: 'node/new', runBy: 'admin' });
    await dbr.update(jOld._id, { completeTime: Math.floor(Date.now() / 1000) - (86400 * 31), returnVal: 0 });
    await dbr.update(jNew._id, { completeTime: Math.floor(Date.now() / 1000) - 86400, returnVal: 0 });
    await dbr.deleteOldHistory();
    var h = await dbr.getJobScriptHistory(sc._id);
    t('job concluído há 31 dias removido', !h.some(function (j) { return j._id == jOld._id; }));
    t('job concluído há 1 dia mantido', h.some(function (j) { return j._id == jNew._id; }));

    } catch (e) {
        if (String(e).indexOf('sqlite3 driver') !== -1) { console.log('  SKIP local: driver sqlite3 ausente — retenção 30d validada no servidor pós-deploy'); } else { throw e; }
    }

    console.log('\nTotal: ' + pass + ' OK, ' + fail + ' FALHOU');
    process.exit(fail ? 1 : 0);
})().catch(function (e) { console.error(e); process.exit(1); });
