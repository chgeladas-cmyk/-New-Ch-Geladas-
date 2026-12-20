'use strict';
/**
 * tests/rastreabilidade.test.js — CH Geladas PDV
 * Testes de rastreabilidade (FIFO + CMP) SEM navegador e SEM Firebase real:
 *   Store em memória + Firestore falso (transações serializadas).
 *
 * Rodar:  node tests/rastreabilidade.test.js
 *
 * Todo valor esperado abaixo foi calculado À MÃO (comentado em cada caso),
 * de forma independente do código testado.
 */
const path = require('path');
const root = path.join(__dirname, '..');

// ── Ambiente simulado ──────────────────────────────────────────────
global.window = global;
let _t = Date.parse('2026-12-01T10:00:00.000Z');
let _id = 0;
const online = { v: false };
Object.defineProperty(globalThis, 'navigator', { get: () => ({ onLine: online.v }), configurable: true });
const _ls = new Map();
global.localStorage = { getItem: k => (_ls.has(k) ? _ls.get(k) : null), setItem: (k, v) => _ls.set(k, String(v)), removeItem: k => _ls.delete(k) };

const col = { estoque: [], vendas: [], movimentacoes: [], lotes: [], movimentacoesLote: [], fornecedores: [], config: {}, categorias: [] };
const syncLog = [];
const Store = {
  getEstoque: () => col.estoque, getVendas: () => col.vendas, getMovimentacoes: () => col.movimentacoes,
  getLotes: () => col.lotes, getMovimentacoesLote: () => col.movimentacoesLote, getFornecedores: () => col.fornecedores,
  getConfig: () => col.config, getCategorias: () => col.categorias,
  mutateEstoque: (fn, o) => { fn(col.estoque); syncLog.push(['estoque', o]); },
  mutateVendas: (fn) => fn(col.vendas), mutateMovimentacoes: (fn) => fn(col.movimentacoes),
  mutateLotes: (fn, o) => { fn(col.lotes); syncLog.push(['lotes', o]); },
  mutateMovimentacoesLote: (fn, o) => { fn(col.movimentacoesLote); syncLog.push(['movimentacoesLote', o]); },
  mutateFornecedores: (fn) => fn(col.fornecedores), mutateCategorias: (fn) => fn(col.categorias),
};

// Firestore falso: docs + transações serializadas
const docs = new Map();
let _fila = Promise.resolve();
const FirebaseService = {
  isReady: () => online.v, getAdminToken: () => null,
  docRef: (c, id) => ({ path: id ? `${c}/${id}` : c }),
  newDocRef: (c) => ({ path: `${c}/auto${++_id}`, id: `auto${_id}` }),
  runTransaction(fn) {
    const run = async () => {
      const escritas = [];
      const tx = {
        get: async (ref) => ({ exists: () => docs.has(ref.path), data: () => JSON.parse(JSON.stringify(docs.get(ref.path))) }),
        update: (ref, patch) => escritas.push(() => docs.set(ref.path, { ...docs.get(ref.path), ...patch })),
        set: (ref, data) => escritas.push(() => docs.set(ref.path, JSON.parse(JSON.stringify(data)))),
      };
      await fn(tx);
      escritas.forEach(e => e());
    };
    const p = _fila.then(run, run); _fila = p.catch(() => {}); return p;
  },
};

window.CH = {
  Store, FirebaseService,
  AuthService: { getNome: () => 'Tester', getRole: () => 'admin' },
  Utils: {
    generateId: () => `id${String(++_id).padStart(5, '0')}`,
    nowISO: () => new Date(_t += 1000).toISOString(),
    todayISO: () => '2026-12-17', today: () => '17/12/2026', nowTime: () => '10:00',
    formatCurrency: (v) => 'R$ ' + Number(v).toFixed(2),
  },
  EventBus: { emit() {}, on() {} },
  TenantService: { getEmpresaId: () => 'emp1' },
  AuditService: { registrar() {}, auditarMovimentacao() {} },
  CONSTANTS: { LOW_STOCK: 5 },
};
['custoService', 'loteService', 'estoqueService', 'reconciliationService', 'rentabilidadeService']
  .forEach(n => require(path.join(root, 'services', n + '.js')));
const { CustoService: C, LoteService: L, EstoqueService: E, ReconciliationService: R, RentabilidadeService: RS } = window.CH;

// ── Mini runner ────────────────────────────────────────────────────
let ok = 0, falhas = [];
const near = (a, b, tol = 1e-6) => Math.abs(a - b) <= tol;
function eq(real, esperado, msg) {
  const bom = (typeof esperado === 'number' && typeof real === 'number') ? near(real, esperado, 1e-6) : JSON.stringify(real) === JSON.stringify(esperado);
  if (bom) ok++; else falhas.push(`${msg}\n      esperado: ${JSON.stringify(esperado)}  obtido: ${JSON.stringify(real)}`);
}
const yes = (c, msg) => { if (c) ok++; else falhas.push(msg); };
async function caso(nome, fn) {
  try { await fn(); console.log('  ✓', nome); } catch (e) { falhas.push(`${nome}: EXCEÇÃO ${e.stack || e.message}`); console.log('  ✗', nome, '→', e.message); }
}
const rejeita = async (fn) => { try { await fn(); return null; } catch (e) { return e; } };

function novoProduto(id, nome, qtd = 0, packs = []) {
  col.estoque.push({ id, nome, qtdUn: qtd, estoqueAtual: qtd, ativo: true, unidade: 'UN', packs, precoCusto: 0, precoVenda: 10, precoUn: 10 });
}
function novaVenda(id, itens, { desconto = 0, status = 'concluida', operador = 'Ana' } = {}) {
  const subtotal = itens.reduce((s, i) => s + i.preco * i.qtd, 0);
  const v = { id, dataCurta: '2026-12-17', hora: '10:00', criadoEm: window.CH.Utils.nowISO(), itens, subtotal, desconto, total: subtotal - desconto, status, operador, formaPgto: 'Pix' };
  col.vendas.unshift(v); return v;
}
const lotesDe = (pid) => col.lotes.filter(l => l.produtoId === pid).sort((a, b) => a.createdAt < b.createdAt ? -1 : 1);
const qtdAgregada = (pid) => col.estoque.find(p => p.id === pid).qtdUn;
const somaLotes = (pid) => lotesDe(pid).reduce((s, l) => s + l.quantidadeDisponivel, 0);

(async () => {
  console.log('\n▶ Funções puras (custoService)');
  await caso('rateio de desconto é exato em centavos', () => {
    eq(C.ratearDesconto([10, 20, 30], 0.10), [0.02, 0.03, 0.05], 'rateio 10/20/30 sobre 0,10');
    const r = C.ratearDesconto([33.33, 33.33, 33.34], 10);
    eq(Math.round(r.reduce((a, b) => a + b, 0) * 100), 1000, 'soma dos rateios = desconto');
    eq(C.ratearDesconto([10, 10], 50), [10, 10], 'desconto maior que o bruto é limitado ao bruto');
    eq(C.ratearDesconto([10, 10], 0), [0, 0], 'sem desconto');
    eq(C.ratearDesconto([], 5), [], 'sem itens');
  });
  await caso('CMP: venda não altera, compra recalcula, zero encerra base', () => {
    let e = C.novoEstadoCMP();
    e = C.aplicarEntradaCMP(e, 10, 6);                 // 10 @ 6
    e = C.aplicarSaidaCMP(e, 4);                        // 6 @ 6 (CMP não muda)
    eq(e.cmp, 6, 'venda não altera CMP');
    e = C.aplicarEntradaCMP(e, 10, 10);                 // (6*6 + 10*10)/16 = 8,5
    eq(e.cmp, 8.5, 'CMP após 2ª compra');
    e = C.aplicarSaidaCMP(e, 16);                       // zera
    eq([e.quantidade, e.cmp], [0, 0], 'estoque zerado encerra a base');
    e = C.aplicarEntradaCMP(e, 5, 9);
    eq(e.cmp, 9, 'nova compra após zerar começa do custo de entrada');
  });

  console.log('\n▶ Compras, vendas e CMP (produto P1)');
  novoProduto('P1', 'Cerveja Lata', 0, [{ label: 'Fardo', qtd: 12 }]);
  novoProduto('P2', 'Água', 0);
  await caso('1) primeira compra → lote A (10 un, total 60 = 50 + frete 10 → 6,00/un)', async () => {
    await E.entradaEstoque('P1', 10, { custo: 5, frete: 10 });
    const [A] = lotesDe('P1');
    eq([A.quantidadeInicial, A.custoTotalReal, A.custoUnitario], [10, 60, 6], 'lote A');
    eq(qtdAgregada('P1'), 10, 'estoque agregado');
  });
  const V1 = novaVenda('V1', [{ prodId: 'P1', nome: 'Cerveja Lata', label: 'UNID', qtd: 4, preco: 10, custo: 0 }]);
  await caso('3) venda consumindo UM lote: FIFO = 4×6 = 24; CMP vigente 6 → CMV CMP 24', async () => {
    await E.baixarEstoqueVendaLote(V1);
    const f = RS.getFichaVenda('V1');
    eq([f.totais.cmvFIFO, f.totais.cmvCMP, f.totais.receitaLiquida], [24, 24, 40], 'ficha V1');
    eq(f.itens[0].lotes.length, 1, 'um lote de origem');
    eq(lotesDe('P1')[0].quantidadeDisponivel, 6, 'saldo do lote A');
  });
  await caso('2) segunda compra com custo diferente → lote B (10 un a 10,00); CMP = (6×6+10×10)/16 = 8,50', async () => {
    await E.entradaEstoque('P1', 10, { custo: 10 });
    eq(lotesDe('P1')[1].custoUnitario, 10, 'lote B');
    eq(L.getCMP('P1').cmp, 8.5, 'CMP após compra B');
  });
  const V2 = novaVenda('V2', [{ prodId: 'P1', nome: 'Cerveja Lata', label: 'UNID', qtd: 8, preco: 15, custo: 0 }], { desconto: 6 });
  await caso('4+5) venda consumindo DOIS lotes: FIFO 6×6+2×10 = 56; CMP 8×8,5 = 68; receita 120−6 = 114', async () => {
    await E.baixarEstoqueVendaLote(V2);
    const f = RS.getFichaVenda('V2');
    eq(f.itens[0].lotes.map(l => [l.quantidade, l.custoUnitario]), [[6, 6], [2, 10]], 'lotes de origem (FIFO)');
    eq([f.totais.receitaLiquida, f.totais.cmvFIFO, f.totais.cmvCMP], [114, 56, 68], 'totais V2');
    eq([f.totais.lucroFIFO, f.totais.lucroCMP, f.totais.diferencaFIFOxCMP], [58, 46, 12], 'lucros FIFO × CMP');
    eq(f.itens[0].cmpUnitario, 8.5, 'CMP no momento da venda');
    eq(f.conferenciaTotal.diferenca, 0, 'total cobrado confere com itens − desconto');
  });
  await E.entradaEstoque('P2', 10, { custo: 4 });
  const V3 = novaVenda('V3', [
    { prodId: 'P1', nome: 'Cerveja Lata', label: 'UNID', qtd: 2, preco: 10 },
    { prodId: 'P2', nome: 'Água', label: 'UNID', qtd: 3, preco: 10 },
  ], { desconto: 5 });
  await caso('16) desconto rateado entre produtos: bruto 20/30, desconto 5 → 2/3 (P1 líquido 18; P2 líquido 27)', async () => {
    await E.baixarEstoqueVendaLote(V3);
    const f = RS.getFichaVenda('V3');
    const p1 = f.itens.find(i => i.produtoId === 'P1'), p2 = f.itens.find(i => i.produtoId === 'P2');
    eq([p1.desconto, p1.receitaLiquida, p2.desconto, p2.receitaLiquida], [2, 18, 3, 27], 'rateio');
    eq([p1.cmvFIFO, p1.cmvCMP, p2.cmvFIFO, p2.cmvCMP], [20, 17, 12, 12], 'custos (P1: 2×10 / 2×8,5; P2: 3×4)');
    eq([f.totais.receitaLiquida, f.totais.lucroFIFO], [45, 13], 'lucro V3 = 45 − 32');
  });
  await caso('rentabilidade do produto usa receita LÍQUIDA (desconto rateado), não bruta', () => {
    const r = RS.getRentabilidadeProduto('P1');
    // V1 40 + V2 114 + V3(P1) 18 = 172 ; FIFO 24+56+20 = 100 ; CMP 24+68+17 = 109
    eq([r.receitaLiquida, r.cmvFIFO, r.cmvCMP], [172, 100, 109], 'P1 acumulado');
    eq([r.lucroFIFO, r.lucroCMP], [72, 63], 'lucro P1');
    eq(r.receitaBruta, 180, 'receita bruta = 40 + 120 + 20 (antes do desconto 6 + 2 rateados)');
    eq(r.quantidadeVendida, 14, 'unidades vendidas');
  });

  console.log('\n▶ Cancelamento, devolução, perda, ajuste');
  await caso('6+7) venda cancelada: estorna aos lotes de origem, ao custo histórico; sai da rentabilidade', async () => {
    await E.cancelarVenda('V2', V2.itens);
    V2.status = 'cancelada';
  });
  // A: 10−4(V1)−6(V2)=0 → +6 = 6 ; B: 10−2(V2)−2(V3)=6 → +2 = 8
  await caso('   (conferência dos saldos pós-estorno e idempotência)', async () => {
    eq(lotesDe('P1').map(l => l.quantidadeDisponivel), [6, 8], 'A=6, B=8');
    const r2 = await L.reverterConsumo('P1', { origem: 'venda', origemId: 'V2' });
    eq(r2.revertido, false, 'segundo estorno não repete');
    eq(lotesDe('P1').map(l => l.quantidadeDisponivel), [6, 8], 'saldos intactos');
    const r = RS.getRentabilidadeProduto('P1');
    // sem V2: V1 40 + V3(P1) 18 = 58 ; FIFO 24+20 = 44 ; CMP 24+17 = 41
    eq([r.receitaLiquida, r.cmvFIFO, r.cmvCMP, r.quantidadeVendida], [58, 44, 41, 6], 'P1 sem a venda cancelada');
    eq(r.quantidadeDevolvidaCliente, 8, 'devolvida/estornada (unidades)');
    eq(qtdAgregada('P1'), somaLotes('P1'), 'agregado = soma dos lotes');
  });
  await caso('9) perda de mercadoria passa pelos lotes (PERDA, FIFO: lote A, custo 6)', async () => {
    await E.registrarAvaria('P1', 3, 'quebra');
    const r = RS.getRentabilidadeProduto('P1');
    eq([lotesDe('P1')[0].quantidadeDisponivel, r.quantidadePerdida, r.custoPerdas], [3, 3, 18], 'perda 3×6');
    yes(col.movimentacoesLote.some(m => m.tipo === 'PERDA' && m.cmpUnitario === 8.5), 'PERDA grava o CMP do momento');
    eq(r.cmvFIFO, 44, 'perda NÃO entra no CMV');
    eq(qtdAgregada('P1'), somaLotes('P1'), 'agregado = lotes');
  });
  await caso('10) ajuste de inventário: negativo consome FIFO; positivo cria lote de ajuste ao CMP (8,50)', async () => {
    await E.ajustarEstoque('P1', qtdAgregada('P1') - 2);         // −2 → lote A: 3−2 = 1
    eq(lotesDe('P1')[0].quantidadeDisponivel, 1, 'ajuste negativo no lote A');
    await E.ajustarEstoque('P1', qtdAgregada('P1') + 4);         // +4 → novo lote de ajuste
    const aj = lotesDe('P1').find(l => l.tipoLote === 'AJUSTE_INVENTARIO');
    eq([aj.quantidadeInicial, aj.custoUnitario, aj.custoEstimado, aj.custoTotalReal], [4, 8.5, true, 34], 'lote de ajuste');
    eq(qtdAgregada('P1'), somaLotes('P1'), 'agregado = lotes');
    const r = RS.getRentabilidadeProduto('P1');
    eq([r.quantidadeAjusteSaida, r.quantidadeAjusteEntrada], [2, 4], 'ajustes no relatório');
    eq(r.conciliacao.ok, true, 'conciliação do produto: recebido = vendido + perdido + ajuste + devolvido + disponível');
    eq(r.investimentoInicial, 60 + 100, 'ajuste NÃO conta como investimento');
  });
  await caso('8) devolução ao fornecedor: sai pelo custo do lote e altera o CMP', async () => {
    const B = lotesDe('P1').find(l => l.custoUnitario === 10);
    const antes = L.getCMP('P1');                                 // q = 1+8+4 = 13, cmp 8,5 → valor 110,5
    await E.devolucaoCompra(B.id, 2, { motivo: 'avariado' });
    const dep = L.getCMP('P1');                                   // (110,5 − 2×10)/11 = 8,227273
    eq(antes.quantidade, 13, 'q antes');
    eq([dep.quantidade, dep.cmp], [11, 8.227273], 'CMP após devolução');
    eq(qtdAgregada('P1'), somaLotes('P1'), 'agregado = lotes');
  });

  console.log('\n▶ Estoque zerado e nova compra');
  await caso('11+12) zera o estoque (P2), base de custo encerrada; nova compra recomeça do custo de entrada', async () => {
    const V4 = novaVenda('V4', [{ prodId: 'P2', nome: 'Água', label: 'UNID', qtd: 7, preco: 10 }]);
    await E.baixarEstoqueVendaLote(V4);
    let est = L.getCMP('P2');
    eq([est.quantidade, est.cmp, est.ultimoCmp], [0, 0, 4], 'zerado');
    await E.entradaEstoque('P2', 5, { custo: 9 });
    est = L.getCMP('P2');
    eq([est.quantidade, est.cmp], [5, 9], 'nova base');
    const f = RS.getFichaVenda('V4');
    eq([f.totais.cmvFIFO, f.totais.cmvCMP], [28, 28], 'V4 custeada a 4,00');
  });

  console.log('\n▶ Pack (fardo) e duas linhas do mesmo produto');
  novoProduto('P7', 'Refri', 0, [{ label: 'Fardo', qtd: 12 }]);
  await E.entradaEstoque('P7', 100, { custo: 1 });
  await caso('15) fardo → unidades; UNID + Fardo na mesma venda consomem a SOMA (3 + 12 = 15)', async () => {
    const V5 = novaVenda('V5', [
      { prodId: 'P7', nome: 'Refri', label: 'UNID', qtd: 3, preco: 5 },
      { prodId: 'P7', nome: 'Refri', label: 'Fardo', qtd: 1, preco: 50 },
    ]);
    await E.baixarEstoqueVendaLote(V5);
    eq(lotesDe('P7')[0].quantidadeDisponivel, 85, 'lote consumido 15 un');
    eq(qtdAgregada('P7'), 85, 'agregado');
    const f = RS.getFichaVenda('V5');
    eq(f.itens.map(i => i.qtdUn), [3, 12], 'unidades por linha');
    eq(f.itens.map(i => i.lotes[0].quantidade), [3, 12], 'fatias FIFO por linha');
    eq([f.totais.receitaLiquida, f.totais.cmvFIFO, f.totais.lucroFIFO], [65, 15, 50], 'V5: 15 + 50 − 15 custo');
  });
  await caso('conversão de unidade na compra (KG → G): lote e movimentação na mesma unidade', async () => {
    const lote = await L.criarLote({ produtoId: 'PK', produtoNome: 'Gelo', unidadeCompra: 'KG', unidadeProduto: 'G', quantidadeInicial: 2, custoMercadoria: 20 });
    eq([lote.quantidadeInicial, lote.custoUnitario], [2000, 0.01], 'lote em gramas');
    eq(col.movimentacoesLote.find(m => m.loteId === lote.id).quantidade, 2000, 'mov ENTRADA com a quantidade convertida');
  });

  console.log('\n▶ Concorrência, idempotência, Firestore, offline');
  novoProduto('P3', 'Gelo', 0);
  await E.entradaEstoque('P3', 10, { custo: 2 });
  await caso('13) duas vendas simultâneas no mesmo lote: uma passa, a outra é recusada — nunca baixa em dobro', async () => {
    const res = await Promise.allSettled([
      L.consumirFIFO('P3', 6, { origem: 'venda', origemId: 'S1' }),
      L.consumirFIFO('P3', 6, { origem: 'venda', origemId: 'S2' }),
    ]);
    eq(res.map(r => r.status), ['fulfilled', 'rejected'], 'uma aceita, outra recusada');
    eq(lotesDe('P3')[0].quantidadeDisponivel, 4, 'saldo = 10 − 6');
    eq(col.movimentacoesLote.filter(m => m.produtoId === 'P3' && m.tipo === 'SAIDA_VENDA').length, 1, 'só 1 saída');
  });
  await caso('idempotência: repetir o mesmo consumo não baixa de novo', async () => {
    const r = await L.consumirFIFO('P3', 6, { origem: 'venda', origemId: 'S1' });
    eq([r.jaProcessado, lotesDe('P3')[0].quantidadeDisponivel], [true, 4], 'sem nova baixa');
  });

  novoProduto('P4', 'Suco', 10);
  await L.criarLote({ produtoId: 'P4', produtoNome: 'Suco', quantidadeInicial: 10, custoMercadoria: 30 }); // 3,00/un
  const sincronizarLotesFB = () => col.lotes.forEach(l => docs.set(`lotes/${l.id}`, JSON.parse(JSON.stringify(l))));
  await caso('14a) ONLINE: transação grava lote e movimentação com o MESMO id — sem duplicata', async () => {
    sincronizarLotesFB(); online.v = true;
    const antes = col.movimentacoesLote.length;
    await L.consumirFIFO('P4', 4, { origem: 'venda', origemId: 'O1' });
    online.v = false;
    const l = lotesDe('P4')[0];
    eq([l.quantidadeDisponivel, docs.get(`lotes/${l.id}`).quantidadeDisponivel], [6, 6], 'local = servidor');
    const movsLocal = col.movimentacoesLote.slice(0, col.movimentacoesLote.length - antes);
    const movsFB = [...docs.keys()].filter(k => k.startsWith('movimentacoesLote/'));
    eq([movsLocal.length, movsFB.length, movsLocal[0] && movsFB.includes(`movimentacoesLote/${movsLocal[0].id}`)], [1, 1, true], 'mesmo id nos dois lados');
    yes(movsLocal[0]._fbSynced === true, 'espelho local já nasce _fbSynced (não reenvia)');
  });
  await caso('14b) ONLINE: outro aparelho já consumiu — saldo do servidor manda; local NÃO sobrescreve o servidor', async () => {
    const l = lotesDe('P4')[0];
    docs.set(`lotes/${l.id}`, { ...docs.get(`lotes/${l.id}`), quantidadeDisponivel: 2 }); // outro aparelho baixou
    online.v = true;
    const e = await rejeita(() => L.consumirFIFO('P4', 4, { origem: 'venda', origemId: 'O2' }));
    online.v = false;
    yes(e && e.code === 'SALDO_LOTE', 'recusa por saldo do servidor');
    eq([docs.get(`lotes/${l.id}`).quantidadeDisponivel, lotesDe('P4')[0].quantidadeDisponivel], [2, 6], 'servidor intacto, local intacto');
    docs.set(`lotes/${l.id}`, { ...docs.get(`lotes/${l.id}`), quantidadeDisponivel: 6 }); // volta ao normal
  });
  await caso('14c) OFFLINE: aplica local e marca o lote como pendente para o SyncQueue', async () => {
    await L.consumirFIFO('P4', 2, { origem: 'venda', origemId: 'O3' });
    const l = lotesDe('P4')[0];
    eq([l.quantidadeDisponivel, l._fbSynced], [4, false], 'lote pendente de sync');
    yes(col.movimentacoesLote.find(m => m.origemId === 'O3')._fbSynced !== true, 'movimentação offline vai pra fila');
  });
  await caso('estorno ONLINE de venda ANTIGA (saída sem cmpUnitario) não quebra a transação (sem campo undefined)', async () => {
    // simula movimentação gravada antes da versão com CMP
    const lote = lotesDe('P4')[0];
    col.movimentacoesLote.unshift({ id: 'antiga1', empresaId: 'emp1', loteId: lote.id, produtoId: 'P4', tipo: 'SAIDA_VENDA', quantidade: 1,
      saldoAnterior: 4, saldoPosterior: 3, custoUnitario: 3, custoTotal: 3, origem: 'venda', origemId: 'OLD1', operador: 'x', timestamp: '2026-11-01T10:00:00.000Z', dataCurta: '2026-11-01' });
    lote.quantidadeDisponivel -= 1;
    sincronizarLotesFB(); online.v = true;
    const r = await L.reverterConsumo('P4', { origem: 'venda', origemId: 'OLD1' });
    online.v = false;
    const est = col.movimentacoesLote.find(m => m.tipo === 'ESTORNO' && m.origemId === 'OLD1');
    yes(r.revertido && est && !('cmpUnitario' in est) && est._fbSynced === true, 'estorno via transação, sem cmpUnitario undefined');
    eq(docs.get(`lotes/${lote.id}`).quantidadeDisponivel, lotesDe('P4')[0].quantidadeDisponivel, 'servidor = local');
  });
  novoProduto('P5', 'Energético', 10);
  await L.criarLote({ produtoId: 'P5', produtoNome: 'Energético', quantidadeInicial: 5, custoMercadoria: 5 });
  await L.criarLote({ produtoId: 'P5', produtoNome: 'Energético', quantidadeInicial: 5, custoMercadoria: 10 });
  await caso('consumo interrompido no meio: rollback devolve o que já saiu, sem baixa pela metade', async () => {
    sincronizarLotesFB(); online.v = true;
    const [l1, l2] = lotesDe('P5');
    docs.set(`lotes/${l2.id}`, { ...docs.get(`lotes/${l2.id}`), quantidadeDisponivel: 1 }); // outro aparelho levou 4
    const e = await rejeita(() => L.consumirFIFO('P5', 8, { origem: 'venda', origemId: 'R1' }));
    online.v = false;
    yes(e && e.code === 'SALDO_LOTE', 'falhou no 2º lote');
    eq(lotesDe('P5').map(l => l.quantidadeDisponivel), [5, 5], 'lotes locais restaurados');
    eq(docs.get(`lotes/${l1.id}`).quantidadeDisponivel, 5, 'servidor do 1º lote restaurado');
    const liquido = col.movimentacoesLote.filter(m => m.origemId === 'R1').reduce((s, m) => s + (m.tipo === 'SAIDA_VENDA' ? m.quantidade : -m.quantidade), 0);
    eq(liquido, 0, 'consumo líquido = 0');
    // volta ao normal e reprocessa: como o líquido é 0, consome de verdade
    docs.set(`lotes/${l2.id}`, { ...docs.get(`lotes/${l2.id}`), quantidadeDisponivel: 5 });
    const r = await L.consumirFIFO('P5', 8, { origem: 'venda', origemId: 'R1' });
    eq([r.quantidade, lotesDe('P5').map(l => l.quantidadeDisponivel)], [8, [0, 2]], 'reprocessamento consome');
  });

  console.log('\n▶ Estoque legado, pendências e reprocessamento');
  novoProduto('P6', 'Legado', 5);
  await caso('produto sem lote = estoque legado: não inventa custo, não gera pendência', async () => {
    const V6 = novaVenda('V6', [{ prodId: 'P6', nome: 'Legado', label: 'UNID', qtd: 2, preco: 10 }]);
    const antes = E.getPendenciasRastreio().length;
    await E.baixarEstoqueVendaLote(V6);
    eq(E.getPendenciasRastreio().length, antes, 'sem pendência');
    const f = RS.getFichaVenda('V6');
    eq([f.situacao, f.totais.cmvFIFO, f.totais.receitaCusteada, f.totais.receitaSemCusteio], ['legado', 0, 0, 20], 'sem custeio, receita fora do lucro');
    const ficha = RS.getFichaProduto('P6');
    yes(ficha.legado === true && /legado/i.test(ficha.mensagem), 'ficha marcada como legado');
    yes(RS.listarProdutos().linhas.some(l => l.produtoId === 'P6' && l.legado), 'aparece na lista como legado');
  });
  novoProduto('P8', 'Misto', 10);
  await L.criarLote({ produtoId: 'P8', produtoNome: 'Misto', quantidadeInicial: 2, custoMercadoria: 4 }); // só 2 un com lote
  await caso('falha de consumo vira PENDÊNCIA visível (não só console.warn) e a venda segue', async () => {
    const V7 = novaVenda('V7', [{ prodId: 'P8', nome: 'Misto', label: 'UNID', qtd: 5, preco: 10 }]);
    const r = await E.baixarEstoqueVendaLote(V7);
    yes(r.itensProcessados === 1, 'venda seguiu (estoque agregado baixou)');
    eq(qtdAgregada('P8'), 5, 'agregado baixou 5');
    const p = E.getPendenciasRastreio().filter(x => x.vendaId === 'V7');
    eq([p.length, p[0] && p[0].tipo], [1, 'consumo_lote_venda'], 'pendência registrada');
    const div = R.verificarConsistencia({ estoque: col.estoque, lotes: col.lotes, movimentacoesLote: col.movimentacoesLote, vendas: col.vendas, movimentacoes: col.movimentacoes });
    yes(div.some(d => d.tipo === 'venda_sem_consumo_de_lote' && d.detalhe.includes('V7')), 'reconciliação enxerga entre aparelhos');
    eq(RS.getFichaVenda('V7').situacao, 'pendente', 'ficha da venda: pendente');
    // reprocessar depois de entrar mais lote
    await L.criarLote({ produtoId: 'P8', produtoNome: 'Misto', quantidadeInicial: 8, custoMercadoria: 24 });
    const rep = await E.reprocessarCusteioVenda('V7');
    eq([rep.pendencias.length, rep.resultados[0].quantidade], [0, 5], 'reprocessado');
    eq(E.getPendenciasRastreio().filter(x => x.vendaId === 'V7').length, 0, 'pendência resolvida');
    eq(RS.getFichaVenda('V7').situacao, 'ok', 'agora custeada');
  });

  console.log('\n▶ Reconciliação');
  await caso('17) reconciliação de estoque: produtos rastreados sem divergência de saldo/histórico', () => {
    const div = R.verificarConsistencia({ estoque: col.estoque, lotes: col.lotes, movimentacoesLote: col.movimentacoesLote, vendas: col.vendas, movimentacoes: col.movimentacoes });
    // P3/P4/P5 foram exercitados direto nos lotes (sem baixa do agregado) — só o saldo agregado é artefato do teste
    const graves = div.filter(d => d.severidade === 'alta' && ['P1', 'P2', 'P7'].includes(d.produtoId)
      || d.severidade === 'alta' && ['P3', 'P4', 'P5'].includes(d.produtoId) && d.tipo !== 'saldo_agregado_diverge');
    eq(graves.map(d => d.tipo + ':' + d.produtoId), [], 'sem divergência alta');
    yes(div.filter(d => d.tipo === 'movimentacao_lote_duplicada').length === 0, 'rollback + reprocesso não é duplicata');
    yes(!div.some(d => d.tipo === 'venda_cancelada_sem_estorno'), 'venda cancelada foi estornada');
  });
  await caso('detecta movimentação duplicada (o bug antigo do espelho local + transação)', () => {
    const m = col.movimentacoesLote.find(x => x.tipo === 'SAIDA_VENDA' && x.origemId === 'O1');
    const div = R.verificarConsistencia({ estoque: col.estoque, lotes: col.lotes, movimentacoesLote: [...col.movimentacoesLote, { ...m, id: 'dup1' }], vendas: [] });
    yes(div.some(d => d.tipo === 'movimentacao_lote_duplicada'), 'duplicata acusada');
  });
  await caso('detecta venda cancelada que não foi estornada', () => {
    const fake = [{ id: 'VX', status: 'cancelada', dataCurta: '2026-12-17', itens: [{ prodId: 'P4', qtd: 1 }] }];
    const movs = [...col.movimentacoesLote, { id: 'mx', loteId: lotesDe('P4')[0].id, produtoId: 'P4', tipo: 'SAIDA_VENDA', quantidade: 1, custoUnitario: 3, custoTotal: 3, origem: 'venda', origemId: 'VX', timestamp: '2026-12-17T10:00:00Z' }];
    const div = R.verificarConsistencia({ estoque: col.estoque, lotes: col.lotes, movimentacoesLote: movs, vendas: fake });
    yes(div.some(d => d.tipo === 'venda_cancelada_sem_estorno'), 'cancelada sem estorno acusada');
  });
  await caso('18) reconciliação financeira: Σ receita das fichas = Σ total cobrado; lucro = receita − CMV; período = soma das vendas', () => {
    const lista = RS.listarVendas({ de: '2026-12-17', ate: '2026-12-17' }).linhas.filter(l => l.statusVenda !== 'cancelada' && l.situacao === 'ok');
    let somaRec = 0, somaTotal = 0, somaCmv = 0, somaLucro = 0;
    for (const l of lista) {
      const f = RS.getFichaVenda(l.vendaId);
      somaRec += f.totais.receitaLiquida; somaTotal += col.vendas.find(v => v.id === l.vendaId).total;
      somaCmv += f.totais.cmvFIFO; somaLucro += f.totais.lucroFIFO;
      eq(f.conferenciaTotal.diferenca, 0, `venda ${l.vendaId}: total confere`);
      eq(f.totais.lucroFIFO, Math.round((f.totais.receitaCusteada - f.totais.cmvFIFO) * 100) / 100, `venda ${l.vendaId}: lucro = receita − CMV`);
    }
    eq(Math.round(somaRec * 100), Math.round(somaTotal * 100), 'Σ receita líquida = Σ total cobrado');
    const per = RS.getRentabilidadePeriodo({ de: '2026-12-17', ate: '2026-12-17' }).totais;
    yes(per.vendasCanceladas === 1 && per.receitaLiquida > 0, 'período ignora a venda cancelada');
    eq(Math.round((per.lucroFIFO + per.cmvFIFO) * 100), Math.round(per.receitaCusteada * 100), 'período: lucro + CMV = receita custeada');
    eq(Math.round((per.lucroCMP + per.cmvCMP) * 100), Math.round(per.receitaCusteada * 100), 'período: lucro CMP + CMV CMP = receita custeada');
    const somaProdutos = RS.getRentabilidadePeriodo({ de: '2026-12-17', ate: '2026-12-17' }).produtos.reduce((s, p) => s + p.lucroFIFO, 0);
    eq(Math.round(somaProdutos * 100), Math.round(per.lucroFIFO * 100), 'Σ lucro por produto = lucro do período');
  });

  console.log('\n▶ Ficha de lote, filtros e exportação');
  await caso('ficha do lote: vendas, estornos, perdas, ajustes e conciliação do saldo', () => {
    const A = lotesDe('P1')[0];
    const f = RS.getFichaLote(A.id);
    eq([f.quantidadeInicial, f.perdido, f.ajusteSaida, f.estornado], [10, 3, 2, 6], 'movimentos do lote A');
    eq(f.conciliacao.ok, true, 'saldo do lote = inicial − (vendas líq. + perdas + ajustes + devoluções)');
    yes(f.vendasRelacionadas.some(v => v.vendaId === 'V2' && v.estornada && v.quantidade === 0), 'V2 aparece estornada (líquido 0)');
    yes(f.vendasRelacionadas.some(v => v.vendaId === 'V1' && v.quantidade === 4), 'V1 consumiu 4');
  });
  await caso('filtros: por lote, fornecedor, operador, produto, data', () => {
    const A = lotesDe('P1')[0];
    const porLote = RS.listarVendas({ loteId: A.id }).linhas.map(l => l.vendaId).sort();
    eq(porLote, ['V1', 'V2'], 'vendas que consumiram o lote A');
    eq(RS.listarVendas({ produtoId: 'P2' }).linhas.map(l => l.vendaId).sort(), ['V3', 'V4'], 'por produto');
    eq(RS.listarVendas({ operador: 'ana' }).total >= 5, true, 'operador sem acento/caixa');
    eq(RS.listarVendas({ de: '2027-01-01' }).total, 0, 'por data');
    eq(RS.listarLotes({ tipo: 'AJUSTE_INVENTARIO' }).total, 1, 'lotes de ajuste');
  });
  await caso('exportação CSV (Excel pt-BR) e proteção contra injeção de fórmula', () => {
    const csv = RS.paraCSV([{ a: 'x;y', b: 1.5, c: '=2+2' }], [{ k: 'a', t: 'A' }, { k: 'b', t: 'B' }, { k: 'c', t: 'C' }]);
    yes(csv.charCodeAt(0) === 0xFEFF, 'BOM');
    eq(csv.split('\r\n')[1], '"x;y";1,5;\'=2+2', 'linha CSV');
  });

  console.log('\n▶ Central de Rastreabilidade (interface) — render com os dados acima');
  await caso('páginas, fichas, navegação entre fichas, filtros e exportação funcionam sem erro', async () => {
    const fs = require('fs');
    const html = fs.readFileSync(path.join(root, 'rastreabilidade.html'), 'utf8');
    const codigo = [...html.matchAll(/<script>\n([\s\S]*?)<\/script>/g)].pop()[1];

    const els = new Map(); const handlers = {}; const toasts = []; const baixados = [];
    const mk = (id) => ({ id, value: '', innerHTML: '', textContent: '', style: {}, dataset: {}, scrollTop: 0, disabled: false,
      classList: { _s: new Set(), add(c) { this._s.add(c); }, remove(c) { this._s.delete(c); }, contains(c) { return this._s.has(c); }, toggle(c, f) { (f === undefined ? !this._s.has(c) : f) ? this._s.add(c) : this._s.delete(c); } },
      addEventListener(t, fn) { (this._l = this._l || {})[t] = fn; } });
    const el = (id) => { if (!els.has(id)) els.set(id, mk(id)); return els.get(id); };
    global.document = { getElementById: el, querySelectorAll: () => [], addEventListener: (t, fn) => { handlers[t] = fn; },
      createElement: () => ({ click() { baixados.push(this.download); }, remove() {}, href: '', download: '' }), body: { appendChild() {} } };
    window.CH.UIService = { showToast: (t, sub, tipo) => toasts.push([t, sub, tipo]), openModal: id => el(id).classList.add('open'), closeModal: id => el(id).classList.remove('open') };
    window.CH.AuthService = { ...window.CH.AuthService, isAdmin: () => true, login: async () => true, logout() {} };
    require('vm').runInThisContext(codigo);
    const UI = window.CH_RASTREABILIDADE;
    const pane = (n) => el('pane-' + n).innerHTML;
    const semErro = (n) => !/Erro ao montar/.test(pane(n));

    UI.trocarAba('produtos');
    yes(semErro('produtos') && pane('produtos').includes('Cerveja Lata') && pane('produtos').includes('Legado') && pane('produtos').includes('Estoque legado'), 'aba Produtos: lista rastreados + legado');
    UI.trocarAba('vendas');
    yes(semErro('vendas') && pane('vendas').includes('data-id="V2"') && pane('vendas').includes('Cancelada'), 'aba Vendas: inclui a cancelada, marcada');
    UI.trocarAba('lotes');
    yes(semErro('lotes') && pane('lotes').includes('data-go="lote"') && pane('lotes').includes('Ajuste'), 'aba Lotes');
    UI.trocarAba('rentab');
    yes(semErro('rentab') && pane('rentab').includes('FIFO · referência') && pane('rentab').includes('Custo médio · comparativo'), 'aba Rentabilidade: FIFO e CMP separados');
    yes(pane('rentab').includes('FORA do lucro'), 'aviso de receita sem custeio (legado/pendente)');
    UI.trocarAba('integridade');
    yes(semErro('integridade') && pane('integridade').includes('Divergências'), 'aba Integridade');

    // ficha da venda V2 (cancelada) e V3 (rateio) → navegação para lote → produto
    UI.abrirFicha('venda', 'V3');
    let corpo = el('fichaCorpo').innerHTML;
    yes(corpo.includes('Ficha da venda') || el('fichaTipo').textContent === 'Ficha da venda', 'ficha da venda abre');
    yes(corpo.includes('Cerveja Lata') && corpo.includes('Água') && corpo.includes('R$ 45.00') && corpo.includes('data-go="lote"'), 'ficha mostra itens, receita líquida 45 e link para o lote');
    const loteLink = corpo.match(/data-go="lote" data-id="([^"]+)"/)[1];
    await handlers.click({ target: { closest: () => ({ dataset: { go: 'lote', id: loteLink } }) }, stopPropagation() {} });
    yes(el('fichaTipo').textContent === 'Rastreabilidade do lote' && el('fichaCorpo').innerHTML.includes('Vendas relacionadas'), 'clicar no lote abre a ficha do lote');
    await handlers.click({ target: { closest: () => ({ dataset: { act: 'voltar' } }) }, stopPropagation() {} });
    yes(el('fichaTipo').textContent === 'Ficha da venda', 'voltar retorna à venda');
    UI.abrirFicha('produto', 'P1');
    corpo = el('fichaCorpo').innerHTML;
    yes(corpo.includes('Conciliado') && corpo.includes('Evolução do custo') && corpo.includes('CMV FIFO') && corpo.includes('CMV CMP'), 'ficha do produto completa');
    UI.abrirFicha('produto', 'P6');
    yes(el('fichaCorpo').innerHTML.includes('Estoque legado'), 'ficha de produto legado');
    UI.abrirFicha('venda', 'V2');
    yes(el('fichaCorpo').innerHTML.includes('cancelada'), 'ficha da venda cancelada');

    // filtros: por venda e por lote
    await handlers.click({ target: { closest: () => ({ dataset: { act: 'fechar' } }) }, stopPropagation() {} });
    el('fVenda').value = 'V2'; UI.trocarAba('vendas');
    yes((pane('vendas').match(/data-go="venda"/g) || []).length === 1, 'filtro por código de venda');
    el('fVenda').value = '';
    el('fLote').value = lotesDe('P1')[0].id; UI.trocarAba('vendas');
    yes(pane('vendas').includes('data-id="V1"') && !pane('vendas').includes('data-id="V4"'), 'filtro por lote');
    el('fLote').value = ''; el('fOperador').value = 'zzz'; UI.trocarAba('vendas');
    yes(pane('vendas').includes('Nenhuma venda encontrada'), 'filtro por operador sem resultado');
    el('fOperador').value = '';

    // exportação
    UI.trocarAba('vendas');
    await handlers.click({ target: { closest: () => ({ dataset: { act: 'exportar' } }) }, stopPropagation() {} });
    yes(baixados.some(n => /rastreabilidade-vendas-.*\.csv/.test(n)), 'exportação CSV da lista de vendas');
    // reprocessar pela interface (pendência já resolvida antes: não deve quebrar)
    yes(toasts.every(t => t[2] !== 'error'), 'nenhum toast de erro');
  });

  console.log(`\n${falhas.length ? '✗' : '✓'} ${ok} verificações OK, ${falhas.length} falha(s)`);
  if (falhas.length) { falhas.forEach(f => console.log('  - ' + f)); process.exit(1); }
})();
