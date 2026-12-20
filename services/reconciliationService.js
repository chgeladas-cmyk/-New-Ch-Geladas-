'use strict';
/**
 * services/reconciliationService.js — CH Geladas PDV
 * ─────────────────────────────────────────────────────────────
 * Rotina de conciliação (Seção 28 do documento de rastreabilidade):
 * confere se estoque agregado × lotes × movimentações de lote × vendas
 * estão consistentes entre si, e reporta cada divergência encontrada —
 * nunca "conserta" nada sozinho, só detecta e relata (correção é uma
 * decisão humana, com auditoria).
 *
 * A lógica de verificação (`verificarConsistencia`) é uma função PURA —
 * recebe os arrays já carregados e devolve a lista de divergências, sem
 * tocar em Store/Firebase. Isso permite testar exaustivamente com dados
 * sintéticos (inclusive dados propositalmente quebrados) sem precisar de
 * um ambiente de banco de verdade.
 *
 * Requer: core.js, services/custoService.js carregados antes (para rodar
 * via executarReconciliacao(); verificarConsistencia() sozinha não
 * precisa de nada além do que é passado por parâmetro).
 */

(function () {
  const EPS = 1e-6;

  function _custo() { return window.CH?.CustoService; }

  /**
   * @param {Object} dados
   * @param {Array} dados.estoque             — Store.getEstoque()
   * @param {Array} dados.lotes               — Store.getLotes()
   * @param {Array} dados.movimentacoesLote   — Store.getMovimentacoesLote()
   * @param {Array} dados.vendas              — Store.getVendas()
   * @param {Array} dados.movimentacoes       — Store.getMovimentacoes() (agregadas; opcional — só p/ checar perda/ajuste)
   * @returns {Array<{tipo, severidade, produtoId, produtoNome, loteId, detalhe}>}
   */
  // Tipos de movimentação de lote (espelha LoteService.TIPOS — duplicado aqui de
  // propósito para manter esta função PURA, sem depender de nenhum outro serviço).
  const T_SAIDAS  = ['SAIDA_VENDA', 'DEVOLUCAO', 'PERDA', 'AJUSTE_SAIDA'];
  const T_ESTORNO = 'ESTORNO';
  const T_CHECK_CUSTO = ['SAIDA_VENDA', 'ESTORNO', 'DEVOLUCAO', 'PERDA', 'AJUSTE_SAIDA', 'ENTRADA_AJUSTE'];

  function verificarConsistencia({ estoque = [], lotes = [], movimentacoesLote = [], vendas = [], movimentacoes = [] } = {}) {
    const divergencias = [];
    const add = (tipo, severidade, produtoId, produtoNome, detalhe, loteId = null) =>
      divergencias.push({ tipo, severidade, produtoId, produtoNome, loteId, detalhe });

    const produtosPorId = new Map(estoque.map(p => [p.id, p]));
    const lotesPorProduto = new Map();
    for (const l of lotes) {
      if (!lotesPorProduto.has(l.produtoId)) lotesPorProduto.set(l.produtoId, []);
      lotesPorProduto.get(l.produtoId).push(l);
    }
    const movsPorLote = new Map();
    for (const m of movimentacoesLote) {
      if (!movsPorLote.has(m.loteId)) movsPorLote.set(m.loteId, []);
      movsPorLote.get(m.loteId).push(m);
    }

    // ── 1) Por lote: saldo negativo, custo/quantidade inválidos,
    //      consumido além do comprado, saldo divergente do histórico
    //      de movimentações, CMV de cada parcela mal calculado ──────
    for (const lote of lotes) {
      const nome = lote.produtoNome || produtosPorId.get(lote.produtoId)?.nome || lote.produtoId;

      if (lote.quantidadeDisponivel < -EPS) {
        add('lote_saldo_negativo', 'alta', lote.produtoId, nome,
          `Lote ${lote.id.slice(0,8)}: saldo disponível negativo (${lote.quantidadeDisponivel})`, lote.id);
      }
      if (lote.custoUnitario < 0 || lote.quantidadeInicial <= 0) {
        add('lote_dados_invalidos', 'alta', lote.produtoId, nome,
          `Lote ${lote.id.slice(0,8)}: custoUnitario=${lote.custoUnitario}, quantidadeInicial=${lote.quantidadeInicial}`, lote.id);
      }

      const movs = movsPorLote.get(lote.id) || [];
      // Saídas que reduzem o saldo: vendas, devoluções ao fornecedor, perdas e ajustes negativos.
      // Entradas que aumentam de volta: estornos de venda cancelada.
      const totalSaidas   = movs.filter(m => T_SAIDAS.includes(m.tipo)).reduce((s, m) => s + m.quantidade, 0);
      const totalEstornos = movs.filter(m => m.tipo === T_ESTORNO).reduce((s, m) => s + m.quantidade, 0);
      const consumoLiquido = totalSaidas - totalEstornos;

      // Movimentação duplicada (mesma operação gravada 2x — ex.: espelho local + transação).
      // Saída que foi estornada e refeita (rollback + reprocesso) NÃO é duplicata:
      // conta saídas − estornos da mesma chave.
      const vistos = new Map();
      for (const m of movs) {
        if (!['SAIDA_VENDA', 'PERDA', 'AJUSTE_SAIDA', T_ESTORNO].includes(m.tipo) || !m.origemId) continue;
        const k = `${m.tipo === T_ESTORNO ? 'SAIDA_VENDA' : m.tipo}|${m.origem}|${m.origemId}|${m.quantidade}`;
        vistos.set(k, (vistos.get(k) || 0) + (m.tipo === T_ESTORNO ? -1 : 1));
      }
      for (const [k, n] of vistos) {
        if (n > 1) {
          add('movimentacao_lote_duplicada', 'alta', lote.produtoId, nome,
            `Lote ${lote.id.slice(0,8)}: a mesma movimentação (${k}) aparece ${n}x — saldo/CMV podem estar em dobro`, lote.id);
        }
      }

      if (consumoLiquido > lote.quantidadeInicial + EPS) {
        add('lote_consumido_alem_do_comprado', 'alta', lote.produtoId, nome,
          `Lote ${lote.id.slice(0,8)}: consumo líquido ${consumoLiquido} (vendas+devoluções-estornos) > quantidade comprada ${lote.quantidadeInicial}`, lote.id);
      }

      const saldoEsperado = lote.quantidadeInicial - consumoLiquido;
      if (Math.abs(saldoEsperado - lote.quantidadeDisponivel) > EPS) {
        add('lote_saldo_diverge_do_historico', 'alta', lote.produtoId, nome,
          `Lote ${lote.id.slice(0,8)}: saldo armazenado ${lote.quantidadeDisponivel} ≠ saldo calculado pelo histórico ${saldoEsperado}`, lote.id);
      }

      for (const m of movs) {
        if (!T_CHECK_CUSTO.includes(m.tipo)) continue;
        const esperado = _custo() ? _custo().paraCentavos(m.quantidade * m.custoUnitario) : Math.round(m.quantidade * m.custoUnitario * 100) / 100;
        if (Math.abs(esperado - m.custoTotal) > 0.01) {
          add('cmv_parcela_incorreta', 'alta', lote.produtoId, nome,
            `Movimentação ${m.id.slice(0,8)} (${m.tipo}): custoTotal registrado ${m.custoTotal} ≠ quantidade×custoUnitario ${esperado}`, lote.id);
        }
      }
    }

    // ── 2) Por produto: estoque agregado × soma dos lotes ativos ────
    for (const [produtoId, lotesDoProduto] of lotesPorProduto) {
      const prod = produtosPorId.get(produtoId);
      if (!prod) {
        add('lote_sem_produto', 'media', produtoId, lotesDoProduto[0]?.produtoNome || produtoId,
          `Existe(m) ${lotesDoProduto.length} lote(s) para um produto que não está mais cadastrado no estoque`);
        continue;
      }
      const somaLotes = lotesDoProduto.reduce((s, l) => s + l.quantidadeDisponivel, 0);
      const estoqueAgregado = prod.estoqueAtual ?? prod.qtdUn ?? 0;
      if (Math.abs(somaLotes - estoqueAgregado) > EPS) {
        add('saldo_agregado_diverge', 'alta', produtoId, prod.nome,
          `Estoque agregado do produto (${estoqueAgregado}) ≠ soma dos lotes ativos (${somaLotes})`);
      }
    }

    // ── 3) Produtos com estoque mas sem nenhum lote (esperado pra
    //      produtos legados — severidade baixa, é aviso, não erro) ──
    for (const p of estoque) {
      const qtd = p.estoqueAtual ?? p.qtdUn ?? 0;
      if (qtd > EPS && !lotesPorProduto.has(p.id)) {
        add('estoque_sem_lote', 'baixa', p.id, p.nome,
          `Produto tem ${qtd} em estoque mas nenhum lote de compra registrado (sem rastreabilidade de custo ainda)`);
      }
    }

    // ── 4) Vendas de produtos COM lote que não geraram consumo LÍQUIDO de lote
    //      (saídas − estornos). Só vale para vendas feitas a partir do 1º lote
    //      do produto — antes disso é estoque legado, sem lote possível. ──
    const primeiroLoteDia = new Map();
    for (const l of lotes) {
      const dia = String(l.createdAt || l.dataCompra || '').slice(0, 10);
      if (!dia) continue;
      const atual = primeiroLoteDia.get(l.produtoId);
      if (!atual || dia < atual) primeiroLoteDia.set(l.produtoId, dia);
    }
    const liquidoVendaProduto = new Map(); // `${vendaId}|${produtoId}` → qtd líquida
    for (const m of movimentacoesLote) {
      if (m.origem !== 'venda' || !m.origemId) continue;
      if (m.tipo !== 'SAIDA_VENDA' && m.tipo !== T_ESTORNO) continue;
      const k = `${m.origemId}|${m.produtoId}`;
      liquidoVendaProduto.set(k, (liquidoVendaProduto.get(k) || 0) + (m.tipo === 'SAIDA_VENDA' ? m.quantidade : -m.quantidade));
    }
    for (const venda of vendas) {
      if (venda.status === 'cancelada' || venda.status === 'rejeitada') {
        // venda cancelada que ainda mantém consumo líquido de lote = estorno que não aconteceu
        const vistos = new Set();
        for (const item of (venda.itens || [])) {
          if (vistos.has(item.prodId)) continue;
          vistos.add(item.prodId);
          if ((liquidoVendaProduto.get(`${venda.id}|${item.prodId}`) || 0) > EPS) {
            add('venda_cancelada_sem_estorno', 'media', item.prodId, produtosPorId.get(item.prodId)?.nome || item.prodId,
              `Venda ${venda.id} está ${venda.status}, mas o consumo de lote não foi estornado (unidades seguem baixadas dos lotes)`);
          }
        }
        continue;
      }
      const dia = venda.dataCurta || String(venda.criadoEm || venda.timestamp || '').slice(0, 10);
      const jaReportado = new Set();
      for (const item of (venda.itens || [])) {
        if (!lotesPorProduto.has(item.prodId) || jaReportado.has(item.prodId)) continue;
        const prod = produtosPorId.get(item.prodId);
        if (prod && prod.controlaEstoque === false) continue;
        const desde = primeiroLoteDia.get(item.prodId);
        if (desde && dia && dia < desde) continue; // venda anterior ao 1º lote = legado
        if ((liquidoVendaProduto.get(`${venda.id}|${item.prodId}`) || 0) <= EPS) {
          jaReportado.add(item.prodId);
          add('venda_sem_consumo_de_lote', 'media', item.prodId, prod?.nome || item.prodId,
            `Venda ${venda.id} vendeu produto com lote mas não há consumo líquido de lote (CMV real não registrado — reprocesse o custeio da venda)`);
        }
      }
    }

    // ── 5) Perda / ajuste de inventário (movimentação agregada) sem a
    //      movimentação de lote correspondente. A checagem só vale a partir da
    //      1ª perda/ajuste que passou pelos lotes (antes disso era o
    //      comportamento antigo, sem rastreio de lote — não é erro). ──
    let desdePerdaLote = null;
    for (const m of movimentacoesLote) {
      if (['PERDA', 'AJUSTE_SAIDA', 'ENTRADA_AJUSTE'].includes(m.tipo) && m.timestamp) {
        if (!desdePerdaLote || m.timestamp < desdePerdaLote) desdePerdaLote = m.timestamp;
      }
    }
    if (desdePerdaLote) {
      const origensComLote = new Set();
      for (const m of movimentacoesLote) {
        if (['PERDA', 'AJUSTE_SAIDA', 'ENTRADA_AJUSTE'].includes(m.tipo) && m.origemId) origensComLote.add(`${m.origem}|${m.origemId}`);
      }
      for (const mv of movimentacoes) {
        if (mv.tipo !== 'avaria' && mv.tipo !== 'ajuste') continue;
        if (!mv.timestamp || mv.timestamp < desdePerdaLote) continue;
        if (!lotesPorProduto.has(mv.produtoId)) continue; // legado
        const origem = mv.tipo === 'avaria' ? 'perda' : 'ajuste';
        if (!origensComLote.has(`${origem}|${mv.id}`)) {
          add('perda_ajuste_sem_movimento_de_lote', 'media', mv.produtoId, mv.nomeProduto || produtosPorId.get(mv.produtoId)?.nome || mv.produtoId,
            `${mv.tipo === 'avaria' ? 'Perda' : 'Ajuste de inventário'} de ${mv.quantidade} un (${mv.timestamp}) sem movimentação de lote correspondente`);
        }
      }
    }

    return divergencias;
  }

  /** Roda a verificação usando os dados atuais do Store, e loga no AuditService se houver divergências. */
  function executarReconciliacao() {
    const { Store } = window.CH;
    const dados = {
      estoque: Store.getEstoque(),
      lotes: Store.getLotes(),
      movimentacoesLote: Store.getMovimentacoesLote(),
      vendas: Store.getVendas(),
      movimentacoes: Store.getMovimentacoes(),
    };
    const divergencias = verificarConsistencia(dados);

    if (divergencias.length) {
      window.CH.AuditService?.registrar?.('RECONCILIACAO_DIVERGENCIA', 'lotes', {
        detalhe: `${divergencias.length} divergência(s) encontrada(s) na reconciliação`,
      });
    }

    return {
      executadoEm: window.CH.Utils.nowISO(),
      totalDivergencias: divergencias.length,
      porSeveridade: {
        alta:  divergencias.filter(d => d.severidade === 'alta').length,
        media: divergencias.filter(d => d.severidade === 'media').length,
        baixa: divergencias.filter(d => d.severidade === 'baixa').length,
      },
      divergencias,
    };
  }

  window.CH = window.CH || {};
  window.CH.ReconciliationService = { verificarConsistencia, executarReconciliacao };
  console.info('%c reconciliationService ✓', 'color:#64748b');
})();
