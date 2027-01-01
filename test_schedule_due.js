// node --test test_schedule_due.js (Node >= 22, sqlite3 do MeshCentral)
// Sem sqlite3, Node >= 22.13: NODE_PATH="$PWD/test_support" node --test test_schedule_due.js
// Relógio, inventário e agentes simulados. Cada teste usa um
// SQLite temporário com o db2, o agendador e os filtros reais do plugin.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { CreateDB } = require('./db2');
const { scripttask } = require('./scripttask');

const hour = 3600, day = 24 * hour;
const start = new Date(2027, 0, 4, 10).getTime() / 1000; // segunda, hora local

async function fixture(t) {
    t.mock.timers.enable({ apis: ['Date'], now: (start - hour) * 1000 });
    const datapath = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-due-'));
    const db = CreateDB({ datapath });
    t.after(async () => {
        await db.close();
        fs.rmSync(datapath, { recursive: true, force: true });
    });
    await db.ready;
    const script = await db.addScript('fixture.sh', '', 'Shared', 'bash');
    const fleet = [], snapshots = [], sent = [], agents = {};
    const p = scripttask({ parent: {
        webserver: { wsagents: agents },
        db: { GetAllTypeNoTypeField(type, domain, cb) {
            snapshots.push(Date.now() / 1000);
            cb(null, fleet.slice());
        } }
    } });
    p.db = db;
    p.cleanHistory = () => {};
    const runs = t.mock.method(p, 'makeJobsFromSchedules');
    const at = seconds => t.mock.timers.setTime(seconds * 1000);
    return {
        p, db, snapshots, sent, at,
        node(id, first = Date.now()) { fleet.push({ _id: id, meshid: 'm', firstconnect: first }); },
        online(id) { agents[id] = { send: data => sent.push(JSON.parse(data).jobId) }; },
        async schedule(target, options = {}) {
            const schedule = { recur: 'once', startAt: start, interval: 1, endAt: null, ...options };
            // A versão original não devolve a Promise de criação. Aguarde também
            // o ciclo iniciado por ela para reproduzir o defeito sem sleeps.
            const refreshed = new Promise(resolve => { p.updateFrontEnd = resolve; });
            const before = runs.mock.callCount();
            await p.addScheduledJob({ scriptId: script._id, ...target, schedule }, { name: 'admin' });
            await refreshed;
            for (const call of runs.mock.calls.slice(before)) await call.result;
            const rows = await db.getAllJobSchedules();
            const row = rows.find(s => target.filter ? s.filter === target.filter : s.node === target.nodes[0]);
            assert.ok(row);
            return row._id;
        },
        async tick(seconds) { at(seconds); await p.queueRun(); },
        async cursor(id) { return (await db.get(id))[0].nextRun; },
        async jobs(id) {
            const jobs = await db.getIncompleteJobsForSchedule(id);
            return jobs.map(j => [j.node, j.dontQueueUntil]).sort();
        }
    };
}

for (const [filter, span] of [['new:24h', day], ['new:7d', 7 * day]]) {
    test('once ' + filter + ' seleciona no vencimento e não reabre', async t => {
        const f = await fixture(t);
        f.node('limite', (start - span) * 1000);
        f.node('dentro', (start - span) * 1000 + 1);
        f.node('sem-data', null);
        const id = await f.schedule({ filter });
        assert.deepEqual(await f.db.getSchedulesDueForJob(id), []);
        assert.deepEqual(await f.jobs(id), []);
        f.at(start - 1800);
        f.node('novo');
        await f.tick(start - 1);
        assert.deepEqual(f.snapshots, []);
        assert.equal(await f.cursor(id), null);
        await f.tick(start);
        assert.deepEqual(await f.jobs(id), [['dentro', start], ['novo', start]]);
        assert.equal(await f.cursor(id), start);
        f.node('posterior');
        await f.tick(start + 60);
        assert.deepEqual(f.snapshots, [start]);
        assert.deepEqual(await f.jobs(id), [['dentro', start], ['novo', start]]);
    });
}

for (const [recur, period] of [['minutes', 300], ['hourly', hour], ['daily', day]]) {
    test(recur + ' reavalia após ocorrência vazia, sem antecipar nem pular o ciclo atrasado', async t => {
        const f = await fixture(t);
        const id = await f.schedule({ filter: 'new:24h' }, { recur, interval: recur === 'minutes' ? 5 : 1 });
        await f.tick(start);
        assert.equal(await f.cursor(id), start);
        assert.deepEqual(await f.jobs(id), []);
        f.at(start + 2);
        await f.p.makeJobsFromSchedules(id); // mesma entrada de jobComplete
        f.at(start + period - 30);
        f.node('novo');
        await f.tick(start + period - 1);
        assert.deepEqual(f.snapshots, [start]);
        assert.equal(await f.cursor(id), start);
        await f.tick(start + period + 17);
        assert.deepEqual(await f.jobs(id), [['novo', start + period]]);
        await f.tick(start + period + 18);
        assert.equal(await f.cursor(id), start + period);
        assert.deepEqual(f.snapshots, [start, start + period + 17]);
    });
}

test('weekly respeita dias, hora local e intervalo de duas semanas', async t => {
    const f = await fixture(t);
    const id = await f.schedule({ filter: 'new:7d' }, { recur: 'weekly', interval: 2, dayVals: ['2', '4'] });
    const local = date => new Date(2027, 0, date, 10).getTime() / 1000;
    await f.tick(start); // segunda
    await f.tick(local(5) - 1);
    assert.deepEqual(f.snapshots, []);
    f.node('terça');
    await f.tick(local(5) + 7);
    assert.deepEqual(await f.jobs(id), [['terça', local(5)]]);
    f.node('quinta');
    await f.tick(local(7) + 7);
    assert.equal(await f.cursor(id), local(7));
    await f.tick(local(12));
    await f.tick(local(19) - 1);
    assert.equal(f.snapshots.length, 2);
    f.node('outra');
    await f.tick(local(19));
    assert.equal(await f.cursor(id), local(19));
    assert.deepEqual(await f.jobs(id), [['outra', local(19)]]);
});

test('offline mantém o mesmo job e não bloqueia o novo dispositivo online', async t => {
    const f = await fixture(t);
    f.node('offline');
    const id = await f.schedule({ filter: 'new:7d' }, { recur: 'hourly' });
    await f.tick(start);
    const [original] = await f.db.getIncompleteJobsForSchedule(id);
    assert.equal(original.dispatchTime, null);
    await f.tick(start + 60);
    f.node('online');
    f.online('online');
    await f.tick(start + hour);
    const jobs = await f.db.getIncompleteJobsForSchedule(id);
    assert.equal(jobs.length, 2);
    assert.deepEqual(jobs.find(j => j.node === 'offline'), original);
    const live = jobs.find(j => j.node === 'online');
    assert.equal(live.dontQueueUntil, start + hour);
    assert.deepEqual(f.sent, [live._id]);
    f.online('offline');
    await f.tick(start + hour + 60);
    await f.tick(start + hour + 120);
    assert.deepEqual(f.sent, [live._id, original._id]);
});

test('um inventário por ciclo, nó direto isolado e fim exclusivo', async t => {
    const f = await fixture(t);
    const direct = await f.schedule({ nodes: ['direto'] });
    const a = await f.schedule({ filter: 'new:7d' });
    const b = await f.schedule({ filter: 'new:24h' });
    const expired = await f.schedule({ filter: 'new:1d' }, { recur: 'daily', endAt: start });
    await f.tick(start - 1);
    assert.deepEqual(await f.jobs(direct), []);
    f.node('novo');
    await f.tick(start);
    assert.deepEqual(f.snapshots, [start]);
    assert.deepEqual(await f.jobs(direct), [['direto', start]]);
    for (const id of [a, b]) assert.deepEqual(await f.jobs(id), [['novo', start]]);
    assert.deepEqual(await f.jobs(expired), []);
});

test('once vazio só é consumido na hora, sem execução retroativa', async t => {
    const f = await fixture(t);
    const id = await f.schedule({ filter: 'new:7d' });
    await f.tick(start - 1);
    assert.equal(await f.cursor(id), null);
    await f.tick(start);
    f.node('tarde');
    await f.tick(start + 1);
    assert.equal(await f.cursor(id), start);
    assert.deepEqual(await f.jobs(id), []);
    assert.deepEqual(f.snapshots, [start]);
});

test('dois ciclos simultâneos selecionam e enviam uma única vez', async t => {
    const f = await fixture(t);
    const id = await f.schedule({ filter: 'new:24h' });
    f.node('novo');
    f.online('novo');
    f.at(start);
    await Promise.all([f.p.queueRun(), f.p.queueRun(), f.p.makeJobsFromSchedules(id)]);
    const rows = await f.db.getIncompleteJobsForSchedule(id);
    assert.equal(rows.length, 1);
    assert.deepEqual(f.sent, [rows[0]._id]);
    assert.deepEqual(f.snapshots, [start]);
});

test('hora efetiva do ciclo determina a idade e não há repetição de períodos perdidos', async t => {
    const f = await fixture(t);
    f.at(start);
    const id = await f.schedule({ filter: 'new:24h' }, { recur: 'minutes', interval: 5 });
    assert.equal(await f.cursor(id), start); // já elegível ao criar
    const slot = start + 4 * 300;
    f.at(slot - 1);
    f.node('expirou', (slot - day + 1) * 1000); // elegível no horário nominal
    f.node('atual');
    await f.tick(slot + 9);
    assert.deepEqual(await f.jobs(id), [['atual', slot]]);
    assert.equal(await f.cursor(id), slot);
    assert.deepEqual(f.snapshots, [start, slot + 9]);
});

test('job futuro legado é preservado e aguarda a reconexão sem duplicação', async t => {
    const f = await fixture(t);
    const id = await f.schedule({ filter: 'new:24h' });
    const [s] = await f.db.get(id);
    const legacy = await f.db.addJob({ scriptId: s.scriptId, node: 'legado', jobSchedule: id, dontQueueUntil: start });
    await f.db.update(id, { nextRun: start });
    await f.tick(start - 1);
    await f.tick(start);
    assert.deepEqual(await f.db.getIncompleteJobsForSchedule(id), [legacy]);
    f.online('legado');
    await f.tick(start + 60);
    assert.deepEqual(f.sent, [legacy._id]);
});

test('weekly mantém a hora local entre semanas, inclusive com horário de verão', async t => {
    const f = await fixture(t);
    const local = date => new Date(2027, 2, date, 10).getTime() / 1000;
    const id = await f.schedule({ filter: 'new:7d' },
        { startAt: local(7), recur: 'weekly', dayVals: ['0'] });
    await f.tick(local(7));
    await f.tick(local(14) - 1);
    assert.deepEqual(f.snapshots, [local(7)]);
    f.node('novo');
    await f.tick(local(14));
    assert.deepEqual(await f.jobs(id), [['novo', local(14)]]);
});

test('comando agendado não cria script efêmero antes do vencimento', async t => {
    const f = await fixture(t);
    const insert = t.mock.method(f.db, 'insert');
    const id = await f.schedule({ filter: 'new:24h', command: 'echo ficticio', commandType: 'bash' });
    await f.tick(start - 1);
    assert.equal(insert.mock.callCount(), 0);
    f.node('novo');
    await f.tick(start);
    assert.equal(insert.mock.callCount(), 1);
    assert.equal(insert.mock.calls[0].arguments[0].ephemeral, true);
    assert.deepEqual(await f.jobs(id), [['novo', start]]);
});

test('fila offline conserva o job até o limite de sete dias de elegibilidade', async t => {
    const f = await fixture(t);
    f.node('offline');
    const id = await f.schedule({ filter: 'new:7d' });
    await f.tick(start);
    const [job] = await f.db.getIncompleteJobsForSchedule(id);
    await f.tick(start + 7 * day);
    assert.deepEqual(await f.db.getIncompleteJobsForSchedule(id), [job]);
    await f.tick(start + 7 * day + 1);
    assert.deepEqual(await f.jobs(id), []);
    assert.match((await f.db.get(job._id))[0].errorVal, /offline/);
});
