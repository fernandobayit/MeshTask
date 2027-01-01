// node test_targeting_new.js
"use strict";
let pass = 0, fail = 0;
function t(name, cond) { if (cond) { pass++; console.log('  ✓ ' + name); } else { fail++; console.log('  ✗ FALHOU: ' + name); } }
function section(s) { console.log('\n=== ' + s + ' ==='); }

const T = require('./targeting.js');
// === N1 (v1.0.3): filtro new: — First agent connection (node.firstconnect, epoch ms) ===
section('N1 filtro new: recém-adicionados');
var NOW = 1800000000000; // timestamp fixo para os testes
var NFLEET = [
    { _id: 'fresh',  name: 'fresh',  firstconnect: NOW - (2 * 86400000) },  // 2 dias
    { _id: 'recent', name: 'recent', firstconnect: NOW - (6 * 86400000) },  // 6 dias
    { _id: 'border', name: 'border', firstconnect: NOW - (7 * 86400000) },  // exatamente 7 dias
    { _id: 'old',    name: 'old',    firstconnect: NOW - (30 * 86400000) }, // 30 dias
    { _id: 'nodata', name: 'nodata' }                                       // sem firstconnect
];
var NCTX = { meshes: {}, connectivity: {}, nowMs: NOW };
t('new:7d casa fresh e recent (menor que 7 dias)', JSON.stringify(T.matchNodes(NFLEET, 'new:7d', NCTX)) == JSON.stringify(['fresh', 'recent']));
t('new:7d NÃO casa border (exatamente 7 dias) nem old', T.matchNodes(NFLEET, 'new:7d', NCTX).indexOf('border') === -1 && T.matchNodes(NFLEET, 'new:7d', NCTX).indexOf('old') === -1);
t('new:7d sem firstconnect nunca casa (fail-closed)', T.matchNodes(NFLEET, 'new:7d', NCTX).indexOf('nodata') === -1);
t('new:24h casa apenas dispositivo com <24h (2 dias NÃO)', T.matchNodes([{ _id: 'h2', firstconnect: NOW - 7200000 }, { _id: 'fresh2', firstconnect: NOW - (2 * 86400000) }], 'new:24h', NCTX).length == 1 && T.matchNodes(NFLEET, 'new:24h', NCTX).length == 0);
t('!new:7d inverte (old, border, nodata)', JSON.stringify(T.matchNodes(NFLEET, '!new:7d', NCTX).sort()) == JSON.stringify(['border', 'nodata', 'old']));
t('new:7d and os:linux combina', T.matchNodes([{ _id: 'a', firstconnect: NOW - 86400000, osdesc: 'Ubuntu 24.04' }], 'new:7d and os:linux', NCTX).length == 1);
t('validate aceita new:7d', T.validate('new:7d').ok === true);
t('validate aceita new:24h', T.validate('new:24h').ok === true);
t('validate rejeita new: sem unidade', T.validate('new:7').ok === false);
t('validate rejeita new: valor inválido', T.validate('new:abc').ok === false);
t('validate rejeita new: zero', T.validate('new:0d').ok === false);
t('describe new:7d', T.describe('new:7d') == 'new:7d');

console.log('\n' + pass + ' passaram, ' + fail + ' falharam');
process.exit(fail ? 1 : 0);
