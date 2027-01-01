// node --test test_preview.js — sem navegador, rede ou banco real.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const { webcrypto } = require('node:crypto');
const template = fs.readFileSync(__dirname + '/views/user.handlebars', 'utf8');
const script = new vm.Script(template.split('<script type="text/javascript">')[1]
    .split('</script>')[0].replace('{{{scriptTree}}}', '[]'), { filename: 'views/user.handlebars' });

function clock() {
    let now = 0, serial = 0;
    const timers = new Map();
    return {
        timers,
        setTimeout(fn, delay) { timers.set(++serial, { fn, at: now + delay }); return serial; },
        clearTimeout(id) { timers.delete(id); },
        tick(ms) {
            const end = now + ms;
            while (timers.size) {
                const [id, timer] = [...timers].sort((a, b) => a[1].at - b[1].at)[0];
                if (timer.at > end) break;
                timers.delete(id);
                now = timer.at;
                timer.fn();
            }
            now = end;
        }
    };
}

function element() {
    return {
        style: {}, value: '', rows: [], html: '',
        set innerHTML(html) { this.html = html; this.rows = []; },
        get innerHTML() { return this.html; },
        appendChild(row) { this.rows.push(row.innerHTML); },
        querySelector() { return {}; }
    };
}

function view(globalMode = false, plugin = {}) {
    const time = clock(), sent = [], events = {};
    const elements = new Map([...template.matchAll(/\bid="([^"]+)"/g)].map(m => [m[1], element()]));
    const Q = id => elements.get(id);
    const parent = {
        pluginHandler: { scripttask: plugin },
        nodes: ['A', 'B'].map(_id => ({ _id, name: _id, mtype: 2 })),
        meshserver: { send(msg) { if (msg.pluginaction === 'previewTargets') sent.push(msg); } }
    };
    parent.currentNode = parent.nodes[0];
    const ctx = vm.createContext({
        parent, crypto: webcrypto, location: { search: globalMode ? '?global=1' : '' },
        document: { getElementById: Q, createElement: element, querySelectorAll: () => [] },
        Q, QH(id, html) { Q(id).innerHTML = html; },
        QV(id, show) { Q(id).style.display = show ? '' : 'none'; },
        setTimeout: time.setTimeout, clearTimeout: time.clearTimeout, addEventListener(name, handler) { events[name] = handler; }
    });
    ctx.window = ctx;
    script.runInContext(ctx);
    const open = () => ctx.mtSchedOpenFor('script', { name: 'Teste', filetype: 'bash' });
    open();
    return {
        ctx, parent, open, sent, events, ...time,
        input(value) { Q('mtFilterInput').value = value; ctx.mtPreviewDebounced(); },
        send(value) { Q('mtFilterInput').value = value; ctx.mtPreview(); return sent.at(-1); },
        reply(req, name, extra = {}) {
            plugin.previewTargetsResult({ event: { reqId: req.reqId, filter: req.filter,
                targets: [{ name, online: true }], describe: req.filter, ...extra } });
        },
        error: () => Q('mtPreviewErr').style.display === 'none' ? '' : Q('mtPreviewErr').innerHTML,
        rows: () => Q('mtPreviewBody').rows.join(''),
        empty() {
            assert.equal(this.rows(), '');
            for (const id of ['mtPreviewBox', 'mtPreviewSummary', 'mtPreviewErr'])
                assert.equal(Q(id).style.display, 'none', id);
        }
    };
}

test('fechar e reabrir o agendador descarta a resposta da sessão anterior', () => {
    const v = view(), a = v.send('g:A');
    v.ctx.mtSchedClose();
    v.open();
    v.reply(a, 'PC-ANTIGO');
    v.empty();
});

test('limpar o filtro invalida a resposta mesmo após 600 ms', () => {
    const v = view(), a = v.send('g:A');
    v.input('   ');
    v.tick(600);
    v.reply(a, 'PC-ANTIGO');
    v.empty();
    assert.equal(v.sent.length, 1);
});

test('fechar cancela o debounce e não envia com o popup oculto', () => {
    const v = view();
    v.input('g:A');
    v.tick(599);
    v.ctx.mtSchedClose();
    v.tick(10000);
    assert.equal(v.sent.length, 0);
    assert.equal(v.timers.size, 0);
});

test('trocar script por comando e voltar invalida ambas as sessões', () => {
    const v = view(), a = v.send('g:A');
    v.ctx.mtCmdOpen();
    v.reply(a, 'SCRIPT');
    v.empty();
    const b = v.send('g:A');
    v.ctx.mtCmdClose();
    v.open();
    v.reply(b, 'COMANDO');
    v.empty();
});

test('editar invalida imediatamente, inclusive se retornar ao filtro original', () => {
    const v = view(), a = v.send('g:A');
    v.input('g:B');
    v.input('g:A');
    v.tick(599);
    v.reply(a, 'ANTIGO');
    v.empty();
    assert.equal(v.sent.length, 1);
    v.tick(1);
    assert.equal(v.sent.length, 2);
    v.reply(v.sent[1], 'ATUAL');
    assert.match(v.rows(), /ATUAL/);
    v.input('');
    v.empty();
    assert.equal(v.timers.size, 0);
});

test('visualização manual consome o debounce e não envia duas vezes', () => {
    const v = view();
    v.input('  g:A ');
    v.ctx.mtPreview();
    v.tick(600);
    assert.deepEqual(v.sent.map(x => x.filter), ['g:A']);
});

test('resposta mais nova vence, duplicatas e erros antigos são ignorados', () => {
    const v = view(), a = v.send('g:A'), b = v.send('g:B');
    v.reply(b, 'PC-B');
    v.reply(a, 'PC-A');
    assert.match(v.rows(), /PC-B/);
    v.reply(b, 'DUPLICADA');
    v.reply(a, '', { error: 'antigo' });
    v.tick(11000);
    assert.match(v.rows(), /PC-B/);
    assert.equal(v.error(), '');
});

test('ID estranho, ausente, antigo ou filtro divergente não cancela o timeout atual', () => {
    const v = view(), a = v.send('g:A');
    v.tick(5000);
    const b = v.send('g:B');
    v.reply(a, 'PC-A');
    v.reply(b, 'SEM-ID', { reqId: undefined });
    v.reply(b, 'OUTRA-ABA', { reqId: 999999 });
    v.reply(b, 'FILTRO-ERRADO', { filter: 'g:A' });
    v.tick(9999);
    v.empty();
    v.tick(1);
    assert.match(v.error(), /10 s/);
});

test('timeout aos 10 s é terminal e permite nova tentativa com o mesmo filtro', () => {
    const v = view(), a = v.send('g:A');
    v.tick(9999);
    v.empty();
    v.tick(1);
    assert.match(v.error(), /10 s/);
    v.reply(a, 'TARDIO');
    assert.match(v.error(), /10 s/);
    const b = v.send('g:A');
    v.reply(a, 'TARDIO');
    v.empty();
    v.reply(b, 'ATUAL');
    v.tick(10000);
    assert.match(v.rows(), /ATUAL/);
    assert.equal(v.error(), '');
});

test('callback de timeout antigo já enfileirado não afeta a nova requisição', () => {
    const v = view();
    v.send('g:A');
    const old = [...v.timers.values()][0].fn;
    const b = v.send('g:B');
    old();
    v.empty();
    v.reply(b, 'PC-B');
    assert.match(v.rows(), /PC-B/);
});

test('troca global A → B → A → B cancela debounce, requisição e linhas já exibidas', () => {
    const v = view(true);
    v.ctx.mtSetDevice('A');
    v.input('g:A');
    v.ctx.mtSetDevice('B');
    v.tick(600);
    assert.equal(v.sent.length, 0);
    const b = v.send('g:B');
    v.ctx.mtSetDevice('A');
    v.ctx.mtSetDevice('B');
    v.reply(b, 'ANTIGO');
    v.empty();
    v.reply(v.send('g:B'), 'ATUAL');
    assert.match(v.rows(), /ATUAL/);
    v.ctx.mtSetDevice('');
    v.empty();
});

test('mudança de currentNode na aba do dispositivo bloqueia envio, resposta e timeout', () => {
    const v = view();
    v.input('g:A');
    v.parent.currentNode = v.parent.nodes[1];
    v.tick(600);
    assert.equal(v.sent.length, 0);
    const b = v.send('g:B');
    v.parent.currentNode = v.parent.nodes[0];
    v.reply(b, 'PC-B');
    v.tick(10000);
    v.empty();
    v.send('g:A');
    v.parent.currentNode = null;
    v.tick(10000);
    v.empty();
});

test('duas views do mesmo usuário com o mesmo filtro não confundem IDs', () => {
    const v = view(), w = view(), a = v.send('g:A'), b = w.send('g:A');
    w.reply(a, 'OUTRA-ABA');
    w.empty();
    w.reply(b, 'ATUAL');
    assert.match(w.rows(), /ATUAL/);
});

test('respostas síncronas do servidor do PR com dados sintéticos, inclusive erro sem filtro', () => {
    const v = view();
    const plugin = require('./scripttask').scripttask({ parent: {
        connectivityByNode: {}, webserver: { meshes: {} },
        db: { GetAllTypeNoTypeField(type, domain, cb) {
            cb(null, [{ _id: 'node/A', meshid: 'mesh/1', name: 'PC-TESTE' }]);
        } },
        DispatchEvent(ids, source, ev) { v.parent.pluginHandler.scripttask.previewTargetsResult(ev); }
    } });
    plugin.db = {};
    v.parent.meshserver.send = msg => plugin.serveraction(JSON.parse(JSON.stringify(msg)),
        { user: { _id: 'user/test', siteadmin: 0xFFFFFFFF } });
    v.send('PC-TESTE');
    assert.match(v.rows(), /PC-TESTE/);
    v.tick(10000);
    assert.equal(v.error(), '');
    v.send('new:abc');
    const error = v.error();
    assert.match(error, /prefixo/);
    v.tick(10000);
    assert.equal(v.error(), error);
});

test('dois iframes no mesmo pai recebem somente a própria resposta', () => {
    const plugin = {};
    const device = view(false, plugin), a = device.send('g:A');
    const global = view(true, plugin), b = global.send('g:A');
    global.reply(b, 'GLOBAL');
    device.reply(a, 'DISPOSITIVO');
    assert.match(device.rows(), /DISPOSITIVO/);
    assert.match(global.rows(), /GLOBAL/);
    device.tick(10000);
    global.tick(10000);
    assert.equal(device.error() + global.error(), '');
});

test('descarte do iframe remove a requisição e o timer', () => {
    const v = view(), a = v.send('g:A');
    v.events.pagehide?.();
    v.reply(a, 'DESCARTADO');
    v.empty();
    assert.equal(v.timers.size, 0);
});

test('falha de envio encerra o pedido e preserva o erro escapado', () => {
    const v = view();
    let failed;
    v.parent.meshserver.send = msg => { failed = msg; throw new Error('<offline>'); };
    v.send('g:A');
    assert.match(v.error(), /&lt;offline&gt;/);
    v.reply(failed, 'TARDIO');
    v.tick(10000);
    assert.match(v.error(), /&lt;offline&gt;/);
});

test('resposta antiga após novo envio não interrompe o prazo nem substitui o resultado', () => {
    const v = view(), a = v.send('g:A'), b = v.send('g:B');
    v.reply(a, 'ANTIGO');
    v.empty();
    v.tick(9999);
    v.reply(b, 'ATUAL');
    v.reply(a, 'ANTIGO');
    v.tick(1);
    assert.match(v.rows(), /ATUAL/);
    assert.equal(v.error(), '');
});

test('limpar o filtro antes dos 10 s não mostra timeout nem deixa timers', () => {
    const v = view();
    v.send('g:A');
    v.tick(9999);
    v.input('');
    v.tick(1);
    v.empty();
    assert.equal(v.timers.size, 0);
});
