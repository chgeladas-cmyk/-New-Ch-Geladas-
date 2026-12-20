'use strict';
/** node tests/estoque-circuit.test.js — salvarEdicao/salvarProduto, sem navegador/Firebase real */
const path = require('path'); const assert = require('assert');
global.window = global;
const online = { v: true }; Object.defineProperty(globalThis, 'navigator', { get: () => ({ onLine: online.v }), configurable: true });
const _ls = new Map(); global.localStorage = { getItem: k => _ls.get(k) ?? null, setItem: (k, v) => _ls.set(k, String(v)), removeItem: k => _ls.delete(k) };
let _id = 0; const col = { estoque: [], movimentacoes: [], fornecedores: [], categorias: [], config: {} };
const syncs = [], events = [], audits = [];
const Store = { getEstoque: () => col.estoque, getMovimentacoes: () => col.movimentacoes, getLotes: () => [], getConfig: () => col.config,
  getFornecedores: () => [], getCategorias: () => [],
  mutateEstoque: (fn, o) => { fn(col.estoque); syncs.push(o); }, mutateMovimentacoes: fn => fn(col.movimentacoes),
  mutateFornecedores: fn => fn([]), mutateCategorias: fn => fn([]) };
const fb = { txCalls: 0, fail: false, qtd: 10, salvarCalls: 0 };
const FirebaseService = { getAdminToken: () => 'tok', isReady: () => true, docRef: () => ({}), newDocRef: () => ({ id: 'm' + (++_id) }),
  salvar: async () => { fb.salvarCalls++; },
  runTransaction: async (fn) => { fb.txCalls++; if (fb.fail) throw new Error('unavailable');
    await fn({ get: async () => ({ exists: () => true, data: () => ({ dados: [{ id: 'p1', qtdUn: fb.qtd }] }) }), set: () => {} }); } };
window.CH = { Store, FirebaseService, AuthService: { getNome: () => 'T' }, EventBus: { emit: (n, d) => events.push(n), on() {} },
  Utils: { generateId: () => 'id' + (++_id), nowISO: () => new Date().toISOString(), todayISO: () => '2026-12-20' },
  AuditService: { auditarEstoque: (...a) => audits.push(a[0]), auditarMovimentacao: () => audits.push('mov') }, CONSTANTS: {} };
require(path.join(__dirname, '..', 'services', 'estoqueService.js'));
const S = window.CH.EstoqueService;
const reset = () => { col.estoque.length = 0; col.estoque.push({ id: 'p1', nome: 'Skol', qtdUn: 10, estoqueAtual: 10, custoUn: 3, precoUn: 6 }); fb.txCalls = 0; fb.fail = false; fb.salvarCalls = 0;  };

(async () => {
  // 1) salvarEdicao: mudar qtd 10→15 TEM que abrir transação e gerar movimentação (antes era diff=0 → nada)
  reset(); fb.qtd = 10;
  let r = await S.salvarEdicao('p1', { nome: 'Skol 350', qtdUn: 15, precoUn: 7, packs: [] }, { motivo: 'Entrada' });
  assert.strictEqual(fb.txCalls, 1, 'transação aberta'); assert.strictEqual(r.antes, 10); assert.strictEqual(r.depois, 15); assert.strictEqual(r.delta, 5);
  assert.ok(r.mov && r.refId === r.mov.id, 'refId = id da movimentação');
  assert.strictEqual(col.estoque[0].nome, 'Skol 350'); assert.strictEqual(col.estoque[0].qtdUn, 15); assert.strictEqual(col.estoque[0].precoUn, 7);
  assert.strictEqual(fb.salvarCalls, 0, 'nenhum FirebaseService.salvar paralelo');

  // 2) sem mudar qtd: sem transação, refId = id do produto
  reset(); r = await S.salvarEdicao('p1', { nome: 'Skol', qtdUn: 10, precoUn: 8 });
  assert.strictEqual(fb.txCalls, 0); assert.strictEqual(r.mov, null); assert.strictEqual(r.refId, 'p1'); assert.strictEqual(r.delta, 0);

  // 3) salvarProduto novo
  reset(); r = await S.salvarProduto({ nome: 'Brahma', qtdUn: 6, custoUn: 2, precoUn: 5, categoria: 'Cerveja', packs: [] });
  assert.ok(r.criado && r.antes === 0 && r.depois === 6 && r.refId === r.produto.id); assert.strictEqual(col.estoque.length, 2);
  await assert.rejects(() => S.salvarProduto({ nome: '  ' }), /Nome obrigatório/);

  console.log('OK — todos os testes passaram');
})().catch(e => { console.error('FALHOU:', e); process.exit(1); });
