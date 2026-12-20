'use strict';
/**
 * services/rentabilidadeService.js — CH Geladas PDV
 * ─────────────────────────────────────────────────────────────
 * Camada de agregação (somente leitura): junta lotes + movimentações de
 * lote + vendas pra responder as perguntas do documento de rastreabilidade
 * (quanto investi, quanto vendi, quanto lucrei, ROI, margem, quanto ainda
 * tenho investido) — sempre decompondo até a origem (lote/movimentação),
 * nunca um número solto sem rastro.
 *
 * DOIS MÉTODOS DE CUSTEIO, SEMPRE SEPARADOS:
 *   • FIFO  — referência principal: custo real do lote que saiu.
 *   • CMP   — visão gerencial comparativa: custo médio ponderado móvel
 *             vigente no momento de cada saída (gravado na movimentação).
 *
 * DEFINIÇÕES FINANCEIRAS (valem em todas as telas):
 *   receita líquida = Σ(preço × qtd) − desconto rateado        (cancelada = fora)
 *   lucro bruto FIFO = receita líquida custeada − CMV FIFO
 *   lucro bruto CMP  = receita líquida custeada − CMV CMP
 *   margem           = lucro bruto / receita líquida custeada × 100
 *   Perdas e ajustes NÃO entram no CMV: são mostrados à parte.
 *   "Receita custeada" = receita das vendas que têm consumo de lote; venda sem
 *   lote (estoque legado ou custeio pendente) NÃO entra no lucro — senão a
 *   margem sairia inflada. A diferença aparece como `receitaSemCusteio`.
 *
 * DESCONTO: o desconto da venda é global (cart._desconto); aqui é rateado
 * entre os itens proporcional ao valor bruto, exato em centavos
 * (CustoService.ratearDesconto). O lucro por produto já sai líquido.
 *
 * IMPORTANTE: nada é recalculado a partir do custo ATUAL do produto — tudo
 * vem das movimentações já gravadas no momento de cada venda (CMV congelado).
 * Vendas anteriores à versão com CMP não têm `cmpUnitario` gravado: o CMP delas
 * é RECONSTRUÍDO do histórico (marcado como `cmpReconstruido`), nunca inventado.
 *
 * Produtos sem nenhum lote (estoque legado) não têm custo rastreável: aparecem
 * como `legado` nas listagens e ficam fora do lucro.
 *
 * Requer: core.js, services/custoService.js, services/loteService.js
 * carregados antes (reconciliationService/estoqueService são opcionais).
 */

(function () {
  const { Store } = window.CH;
  const EPS = 1e-9;

  function _custo() { return window.CH.CustoService; }
  function _lote()  { return window.CH.LoteService; }
  const _r2 = (v) => _custo().paraCentavos(v);

  // ══════════════════════════════════════════════════════════════════
  //  ÍNDICE (montado UMA vez por consulta — evita O(produtos × movimentações))
  // ══════════════════════════════════════════════════════════════════

  function _push(map, k, v) { const a = map.get(k); if (a) a.push(v); else map.set(k, [v]); }

  function _indexar() {
    const lotes = Store.getLotes();
    const movs  = Store.getMovimentacoesLote();
    const vendas = Store.getVendas();
    const estoque = Store.getEstoque();
    const idx = {
      lotes, movs, vendas, estoque,
      lotesPorId: new Map(), lotesPorProduto: new Map(),
      movsPorProduto: new Map(), movsPorLote: new Map(), movsPorVenda: new Map(),
      vendasPorId: new Map(vendas.map(v => [v.id, v])),
      estoquePorId: new Map(estoque.map(p => [p.id, p])),
      _recon: new Map(), _analise: new Map(),
    };
    for (const l of lotes) { idx.lotesPorId.set(l.id, l); _push(idx.lotesPorProduto, l.produtoId, l); }
    for (const m of movs) {
      _push(idx.movsPorProduto, m.produtoId, m);
      _push(idx.movsPorLote, m.loteId, m);
      if (m.origem === 'venda' && m.origemId && (m.tipo === 'SAIDA_VENDA' || m.tipo === 'ESTORNO')) {
        _push(idx.movsPorVenda, m.origemId, m);
      }
    }
    return idx;
  }

  /** CMP unitário da movimentação: o gravado no momento da operação; senão, reconstruído. */
  function _cmpDaMov(m, idx) {
    if (m.cmpUnitario != null) return { cmp: m.cmpUnitario, reconstruido: false };
    let mapa = idx._recon.get(m.produtoId);
    if (!mapa) {
      mapa = _lote().replayCMP(idx.lotesPorProduto.get(m.produtoId) || [], idx.movsPorProduto.get(m.produtoId) || []).cmpPorMov;
      idx._recon.set(m.produtoId, mapa);
    }
    return { cmp: mapa.get(m.id) ?? 0, reconstruido: true };
  }

  function _qtdUn(item, idx) {
    const prod = idx.estoquePorId.get(item.prodId);
    const pack = prod?.packs?.find(pk => pk.label === item.label || (pk.qtd + 'x') === item.label);
    return item.label === 'UNID' ? (item.qtd || 0) : (item.qtd || 0) * (pack?.qtd || 1);
  }

  const _vendaCancelada = (v) => v.status === 'cancelada' || v.status === 'rejeitada';
  const _dia = (v) => v.dataCurta || String(v.criadoEm || '').slice(0, 10);

  // ══════════════════════════════════════════════════════════════════
  //  ANÁLISE DE UMA VENDA (receita rateada + custo FIFO + custo CMP por produto)
  // ══════════════════════════════════════════════════════════════════

  function _analisarVenda(venda, idx) {
    const cache = idx._analise.get(venda.id);
    if (cache) return cache;
    const Custo = _custo();
    const itens = venda.itens || [];
    const brutos = itens.map(i => (i.preco || 0) * (i.qtd || 0));
    const descs  = Custo.ratearDesconto(brutos, venda.desconto || 0);
    const cancelada = _vendaCancelada(venda);

    const porProduto = new Map();
    itens.forEach((it, i) => {
      let reg = porProduto.get(it.prodId);
      if (!reg) {
        reg = { prodId: it.prodId, nome: it.nome || idx.estoquePorId.get(it.prodId)?.nome || it.prodId,
                qtdUn: 0, receitaBruta: 0, desconto: 0, receitaLiquida: 0, linhas: [] };
        porProduto.set(it.prodId, reg);
      }
      const qtdUn = _qtdUn(it, idx);
      const liquido = brutos[i] - descs[i];
      reg.qtdUn += qtdUn; reg.receitaBruta += brutos[i]; reg.desconto += descs[i]; reg.receitaLiquida += liquido;
      reg.linhas.push({ indice: i, item: it, qtdUn, bruto: brutos[i], desconto: descs[i], liquido });
    });

    const movsVenda = idx.movsPorVenda.get(venda.id) || [];
    const t = { receitaBruta: 0, desconto: 0, receitaLiquida: 0, receitaCusteada: 0, cmvFIFO: 0, cmvCMP: 0, cmpReconstruido: false };

    for (const reg of porProduto.values()) {
      const movsP = movsVenda.filter(m => m.produtoId === reg.prodId);
      let liqQtd = 0, fifo = 0, cmp = 0, brutoFifo = 0;
      const parcelas = [];
      for (const m of movsP) {
        const sinal = m.tipo === 'SAIDA_VENDA' ? 1 : -1;
        const c = _cmpDaMov(m, idx);
        if (c.reconstruido && m.tipo === 'SAIDA_VENDA') reg.cmpReconstruido = true;
        liqQtd += sinal * m.quantidade;
        fifo   += sinal * m.quantidade * m.custoUnitario;
        cmp    += sinal * m.quantidade * c.cmp;
        if (m.tipo === 'SAIDA_VENDA') {
          parcelas.push({ movimentacaoId: m.id, loteId: m.loteId, quantidade: m.quantidade, custoUnitario: m.custoUnitario,
                          custoTotal: m.custoTotal, cmpUnitario: c.cmp, timestamp: m.timestamp });
          brutoFifo += m.quantidade;
        }
      }
      reg.parcelas = parcelas.sort((a, b) => (a.timestamp < b.timestamp ? -1 : a.timestamp > b.timestamp ? 1 : 0));
      reg.temSaida = brutoFifo > EPS;
      reg.consumoLiquido = Math.max(0, liqQtd);
      reg.temLotes = idx.lotesPorProduto.has(reg.prodId);
      reg.cmpUnitario = parcelas[0]?.cmpUnitario ?? 0;

      const fracao = (!cancelada && reg.qtdUn > EPS) ? Math.min(1, reg.consumoLiquido / reg.qtdUn) : 0;
      reg.situacao = cancelada ? 'cancelada'
        : !reg.temLotes ? 'legado'
        : reg.consumoLiquido <= EPS ? 'sem_custeio'
        : fracao < 1 - 1e-6 ? 'parcial' : 'ok';
      reg.receitaBrutaCusteada   = reg.receitaBruta * fracao;
      reg.descontoCusteado       = reg.desconto * fracao;
      reg.receitaLiquidaCusteada = reg.receitaLiquida * fracao;
      reg.cmvFIFO = fracao > 0 ? Math.max(0, fifo) : 0;
      reg.cmvCMP  = fracao > 0 ? Math.max(0, cmp)  : 0;
      reg.lucroFIFO = reg.receitaLiquidaCusteada - reg.cmvFIFO;
      reg.lucroCMP  = reg.receitaLiquidaCusteada - reg.cmvCMP;

      if (!cancelada) {
        t.receitaBruta += reg.receitaBruta; t.desconto += reg.desconto; t.receitaLiquida += reg.receitaLiquida;
        t.receitaCusteada += reg.receitaLiquidaCusteada; t.cmvFIFO += reg.cmvFIFO; t.cmvCMP += reg.cmvCMP;
        if (reg.cmpReconstruido) t.cmpReconstruido = true;
      }
    }

    // Venda sem itens/produtos: desconto global sem item não tem onde ratear — ignorado (receita 0).
    const situacoes = [...porProduto.values()].map(r => r.situacao);
    const situacao = cancelada ? 'cancelada'
      : situacoes.length === 0 ? 'sem_itens'
      : situacoes.every(s => s === 'ok') ? 'ok'
      : situacoes.every(s => s === 'legado') ? 'legado'
      : situacoes.some(s => s === 'sem_custeio' || s === 'parcial') ? 'pendente' : 'misto';

    const res = {
      venda, cancelada, situacao, porProduto, itens: itens.length,
      receitaBruta: _r2(t.receitaBruta), desconto: _r2(t.desconto), receitaLiquida: _r2(t.receitaLiquida),
      receitaCusteada: _r2(t.receitaCusteada), receitaSemCusteio: _r2(t.receitaLiquida - t.receitaCusteada),
      cmvFIFO: _r2(t.cmvFIFO), cmvCMP: _r2(t.cmvCMP),
      lucroFIFO: _r2(t.receitaCusteada - t.cmvFIFO), lucroCMP: _r2(t.receitaCusteada - t.cmvCMP),
      cmpReconstruido: t.cmpReconstruido,
    };
    res.margemFIFO = Custo.calcularMargem(res.lucroFIFO, res.receitaCusteada);
    res.margemCMP  = Custo.calcularMargem(res.lucroCMP,  res.receitaCusteada);
    idx._analise.set(venda.id, res);
    return res;
  }

  // ══════════════════════════════════════════════════════════════════
  //  RENTABILIDADE DE UM PRODUTO
  // ══════════════════════════════════════════════════════════════════

  function _rentabilidadeProduto(produtoId, produtoNome, idx) {
    const Custo = _custo();
    const lotes = (idx.lotesPorProduto.get(produtoId) || []).slice()
      .sort((a, b) => new Date(b.dataCompra) - new Date(a.dataCompra));
    if (!lotes.length) return null; // sem lote = estoque legado

    const movs = idx.movsPorProduto.get(produtoId) || [];
    const lotesCompra = lotes.filter(l => l.tipoLote !== 'AJUSTE_INVENTARIO');
    const lotesAjuste = lotes.filter(l => l.tipoLote === 'AJUSTE_INVENTARIO');
    const soma = (arr, f) => arr.reduce((s, x) => s + f(x), 0);

    const perdas   = movs.filter(m => m.tipo === 'PERDA');
    const ajSaida  = movs.filter(m => m.tipo === 'AJUSTE_SAIDA');
    const devForn  = movs.filter(m => m.tipo === 'DEVOLUCAO');
    const estornosReais = movs.filter(m => m.tipo === 'ESTORNO' && !m.rollback);
    const saidas   = movs.filter(m => m.tipo === 'SAIDA_VENDA');

    const quantidadeComprada   = soma(lotesCompra, l => l.quantidadeInicial);
    const quantidadeAjusteEnt  = soma(lotesAjuste, l => l.quantidadeInicial);
    const quantidadeDisponivel = soma(lotes, l => l.quantidadeDisponivel);
    const quantidadePerdida    = soma(perdas, m => m.quantidade);
    const quantidadeAjusteSai  = soma(ajSaida, m => m.quantidade);
    const quantidadeDevolvidaFornecedor = soma(devForn, m => m.quantidade);
    const quantidadeDevolvidaCliente    = soma(estornosReais, m => m.quantidade);

    // vendas: percorre as vendas que tocaram este produto
    const vendaIds = [...new Set(saidas.map(m => m.origemId).filter(Boolean))];
    let quantidadeVendida = 0, receitaBruta = 0, descontos = 0, receitaLiquida = 0, cmvFIFO = 0, cmvCMP = 0;
    let saidasSemVenda = 0, cmpReconstruido = false;
    const vendasDetalhe = [];
    for (const vid of vendaIds) {
      const venda = idx.vendasPorId.get(vid);
      if (!venda) { saidasSemVenda += soma(saidas.filter(m => m.origemId === vid), m => m.quantidade); continue; }
      const an = _analisarVenda(venda, idx);
      const reg = an.porProduto.get(produtoId);
      if (!reg || an.cancelada) continue;
      quantidadeVendida += reg.consumoLiquido;
      receitaBruta   += reg.receitaBrutaCusteada;
      descontos      += reg.descontoCusteado;
      receitaLiquida += reg.receitaLiquidaCusteada;
      cmvFIFO += reg.cmvFIFO; cmvCMP += reg.cmvCMP;
      if (reg.cmpReconstruido) cmpReconstruido = true;
      vendasDetalhe.push({
        vendaId: vid, data: _dia(venda), hora: venda.hora || '', operador: venda.operador || '',
        quantidade: reg.consumoLiquido, receitaLiquida: _r2(reg.receitaLiquidaCusteada),
        cmvFIFO: _r2(reg.cmvFIFO), cmvCMP: _r2(reg.cmvCMP),
        lucroFIFO: _r2(reg.lucroFIFO), lucroCMP: _r2(reg.lucroCMP),
        lotes: [...new Set(reg.parcelas.map(p => p.loteId))],
      });
    }
    receitaBruta = _r2(receitaBruta); descontos = _r2(descontos); receitaLiquida = _r2(receitaLiquida);
    cmvFIFO = _r2(cmvFIFO); cmvCMP = _r2(cmvCMP);

    const investimentoInicial  = _r2(soma(lotesCompra, l => l.custoTotalReal));
    const investimentoRestante = _r2(soma(lotes, l => l.quantidadeDisponivel * l.custoUnitario));
    const lucroFIFO = _r2(receitaLiquida - cmvFIFO);
    const lucroCMP  = _r2(receitaLiquida - cmvCMP);
    const margemFIFO = Custo.calcularMargem(lucroFIFO, receitaLiquida);
    const margemCMP  = Custo.calcularMargem(lucroCMP, receitaLiquida);
    const roi = Custo.calcularROI(lucroFIFO, investimentoInicial);

    const estCMP = _lote().replayCMP(lotes, movs);
    const cmpAtual = estCMP.estado.cmp;
    const valorEstoqueCMP = _r2(quantidadeDisponivel * cmpAtual);

    const prod = idx.estoquePorId.get(produtoId);
    const precoVendaAtual = prod?.precoVenda ?? prod?.precoUn ?? 0;
    const receitaPotencial = _r2(quantidadeDisponivel * precoVendaAtual);
    const lucroPotencial   = _r2(receitaPotencial - investimentoRestante);

    const custoPerdas = _r2(soma(perdas, m => m.quantidade * m.custoUnitario));
    const custoAjustesSaida = _r2(soma(ajSaida, m => m.quantidade * m.custoUnitario));

    const status = quantidadeDisponivel <= EPS
      ? (lucroFIFO >= 0 ? 'INVESTIMENTO TOTALMENTE RECUPERADO' : 'INVESTIMENTO NÃO RECUPERADO (PREJUÍZO)')
      : (cmvFIFO >= investimentoInicial ? 'INVESTIMENTO RECUPERADO — ESTOQUE RESTANTE É LUCRO' : 'INVESTIMENTO PARCIALMENTE RECUPERADO');

    // Conciliação do produto: recebido = vendido(líq.) + perdido + ajuste(−) + devolvido ao fornecedor + disponível
    const recebido = quantidadeComprada + quantidadeAjusteEnt;
    const esperadoDisp = recebido - (quantidadeVendida + saidasSemVenda + quantidadePerdida + quantidadeAjusteSai + quantidadeDevolvidaFornecedor);
    const conciliacao = { recebido, esperadoDisponivel: esperadoDisp, disponivel: quantidadeDisponivel,
                          diferenca: Math.round((quantidadeDisponivel - esperadoDisp) * 1e6) / 1e6 };
    conciliacao.ok = Math.abs(conciliacao.diferenca) < 1e-6;

    const evolucao = estCMP.linha;
    const evolucaoCustos = evolucao
      .filter(e => e.tipo === 'ENTRADA_COMPRA' || e.tipo === 'ENTRADA_AJUSTE')
      .map(e => ({ data: e.ts, loteId: e.loteId, tipo: e.tipo, custoUnitario: e.custoUnitario, cmpDepois: e.cmpDepois, quantidadeDepois: e.quantidadeDepois }));

    const movimentos = movs.slice().sort((a, b) => (a.timestamp < b.timestamp ? 1 : a.timestamp > b.timestamp ? -1 : 0))
      .map(m => ({ id: m.id, timestamp: m.timestamp, tipo: m.tipo, loteId: m.loteId, quantidade: m.quantidade,
                   custoUnitario: m.custoUnitario, custoTotal: m.custoTotal, cmpUnitario: m.cmpUnitario ?? null,
                   origem: m.origem, origemId: m.origemId, operador: m.operador, observacao: m.observacao,
                   saldoPosterior: m.saldoPosterior, rollback: !!m.rollback }));

    return {
      produtoId, produtoNome: produtoNome || lotes[0].produtoNome,
      // — campos históricos (compatíveis com a UI existente) —
      investimentoInicial, quantidadeComprada, quantidadeVendida, quantidadeDisponivel,
      receitaBruta, cmvRealizado: cmvFIFO, lucroRealizado: lucroFIFO, margem: margemFIFO, roi,
      investimentoRestante, receitaPotencial, lucroPotencial, status,
      // — novos —
      descontos, receitaLiquida,
      cmvFIFO, cmvCMP, lucroFIFO, lucroCMP, margemFIFO, margemCMP,
      diferencaFIFOxCMP: _r2(lucroFIFO - lucroCMP), cmpReconstruido,
      cmpAtual, valorEstoqueFIFO: investimentoRestante, valorEstoqueCMP,
      quantidadeAjusteEntrada: quantidadeAjusteEnt, quantidadeRecebida: recebido,
      quantidadePerdida, quantidadeAjusteSaida: quantidadeAjusteSai,
      quantidadeDevolvidaFornecedor, quantidadeDevolvidaCliente,
      custoPerdas, custoAjustesSaida, resultadoAposPerdas: _r2(lucroFIFO - custoPerdas - custoAjustesSaida),
      saidasSemVenda, conciliacao,
      legado: false,
      lotes: lotes.map(l => ({
        id: l.id, dataCompra: l.dataCompra, fornecedorId: l.fornecedorId, fornecedorNome: l.fornecedorNome,
        quantidadeInicial: l.quantidadeInicial, quantidadeDisponivel: l.quantidadeDisponivel,
        custoTotalReal: l.custoTotalReal, custoUnitario: l.custoUnitario, status: l.status,
        tipoLote: l.tipoLote || 'COMPRA', custoEstimado: !!l.custoEstimado,
      })),
      vendas: saidas
        .filter(m => { const v = idx.vendasPorId.get(m.origemId); return !v || !_vendaCancelada(v); })
        .map(m => ({
          movimentacaoId: m.id, vendaId: m.origemId, loteId: m.loteId,
          quantidade: m.quantidade, custoUnitario: m.custoUnitario, custoTotal: m.custoTotal,
          cmpUnitario: m.cmpUnitario ?? null, timestamp: m.timestamp,
        })),
      vendasDetalhe: vendasDetalhe.sort((a, b) => (a.data < b.data ? 1 : -1)),
      movimentos, evolucaoCustos, evolucaoCMP: evolucao,
    };
  }

  /** Rentabilidade completa de UM produto (compatível com a chamada antiga). */
  function getRentabilidadeProduto(produtoId, produtoNome = '') {
    return _rentabilidadeProduto(produtoId, produtoNome, _indexar());
  }

  /**
   * Ficha completa do produto. Produto sem lote → `{ legado: true, ... }` com o saldo
   * agregado atual (nada de origem/custo inventado).
   */
  function getFichaProduto(produtoId) {
    const idx = _indexar();
    const r = _rentabilidadeProduto(produtoId, '', idx);
    if (r) return r;
    const prod = idx.estoquePorId.get(produtoId);
    if (!prod) return null;
    const movsAgregadas = Store.getMovimentacoes().filter(m => m.produtoId === produtoId).slice(0, 200);
    return {
      produtoId, produtoNome: prod.nome, legado: true,
      quantidadeDisponivel: prod.estoqueAtual ?? prod.qtdUn ?? 0,
      mensagem: 'Estoque legado: este produto ainda não tem nenhum lote de compra. Não há origem nem custo histórico rastreável.',
      movimentosAgregados: movsAgregadas,
      lotes: [], vendas: [], vendasDetalhe: [], movimentos: [], evolucaoCustos: [],
    };
  }

  /** Relatório "ROI por produto" (Seção 33) — todos os produtos com lote, ordenável. */
  function getRelatorioROI({ ordenarPor = 'roi', desc = true } = {}) {
    const idx = _indexar();
    const linhas = [...idx.lotesPorProduto.keys()]
      .map(pid => _rentabilidadeProduto(pid, '', idx))
      .filter(Boolean);

    const chaves = {
      roi: r => r.roi, lucro: r => r.lucroRealizado, investimento: r => r.investimentoInicial,
      estoqueParado: r => r.investimentoRestante, margem: r => r.margem,
    };
    const chave = chaves[ordenarPor] || chaves.roi;
    linhas.sort((a, b) => desc ? chave(b) - chave(a) : chave(a) - chave(b));
    return linhas;
  }

  /** Dashboard consolidado (Seção 17, parte financeira). */
  function getDashboardConsolidado() {
    const linhas = getRelatorioROI();
    const soma = (fn) => _r2(linhas.reduce((s, r) => s + fn(r), 0));
    const receitaLiq = soma(r => r.receitaLiquida);
    const lucroFifo  = soma(r => r.lucroFIFO);
    const lucroCmp   = soma(r => r.lucroCMP);
    return {
      totalInvestidoEstoque: soma(r => r.investimentoRestante),
      totalVendido:          soma(r => r.quantidadeVendida > 0 ? r.receitaLiquida : 0),
      receitaBruta:          soma(r => r.receitaBruta),
      receitaLiquida:        receitaLiq,
      descontos:             soma(r => r.descontos),
      cmvTotal:              soma(r => r.cmvFIFO),
      cmvCMP:                soma(r => r.cmvCMP),
      lucroBrutoTotal:       lucroFifo,
      lucroBrutoCMP:         lucroCmp,
      margemFIFO:            _custo().calcularMargem(lucroFifo, receitaLiq),
      margemCMP:             _custo().calcularMargem(lucroCmp, receitaLiq),
      margemMedia:           linhas.length ? _custo().arredondar(linhas.reduce((s, r) => s + r.margem, 0) / linhas.length, 2) : 0,
      lucroPotencialTotal:   soma(r => r.lucroPotencial),
      custoPerdasTotal:      soma(r => r.custoPerdas),
      valorEstoqueCMP:       soma(r => r.valorEstoqueCMP),
      produtosComPrejuizo:   linhas.filter(r => r.lucroRealizado < 0).length,
      produtosSemVenda:      linhas.filter(r => r.quantidadeVendida <= EPS).length,
      qtdProdutosRastreados: linhas.length,
    };
  }

  /**
   * Alertas gerenciais (Seção 34). Limiares configuráveis via
   * `Store.getConfig().rentabilidade` — usa padrão sensato se a loja
   * nunca configurou nada.
   */
  function getAlertas() {
    const cfg = Store.getConfig()?.rentabilidade || {};
    const margemMinima        = cfg.margemMinima ?? 20;   // %
    const diasEstoqueParado   = cfg.diasEstoqueParado ?? 30;
    const roiObjetivo         = cfg.roiObjetivo ?? 50;    // %

    const alertas = [];
    const agora = Date.now();
    const lotesPorProduto = new Map();
    for (const l of Store.getLotes()) {
      if (l.status !== 'ativo') continue;
      _push(lotesPorProduto, l.produtoId, l);
    }

    for (const r of getRelatorioROI()) {
      const prod = window.CH.EstoqueService?.getProduto?.(r.produtoId);
      const precoVendaAtual = prod?.precoVenda ?? prod?.precoUn ?? 0;

      // 🔴 Prejuízo: existe lote ativo cujo custo unitário já é maior que o preço de venda atual
      const lotesAtivos = lotesPorProduto.get(r.produtoId) || [];
      const loteComPrejuizo = lotesAtivos.find(l => l.custoUnitario > precoVendaAtual);
      if (loteComPrejuizo) {
        alertas.push({
          tipo: 'prejuizo', icone: '🔴', produtoId: r.produtoId, produtoNome: r.produtoNome,
          detalhe: `Preço de venda (${_r2(precoVendaAtual)}) é menor que o custo do lote ${loteComPrejuizo.id.slice(0,8)} (${loteComPrejuizo.custoUnitario.toFixed(2)}/un)`,
        });
      }

      // 🟠 Margem baixa (só avalia produto que já teve venda — sem venda ainda não tem margem real)
      if (r.quantidadeVendida > 0 && r.margem < margemMinima) {
        alertas.push({
          tipo: 'margem_baixa', icone: '🟠', produtoId: r.produtoId, produtoNome: r.produtoNome,
          detalhe: `Margem realizada de ${r.margem}% está abaixo do mínimo configurado (${margemMinima}%)`,
        });
      }

      // 🟡 Estoque parado: tem lote ativo mas sem nenhuma venda há mais de X dias (ou nunca vendeu)
      if (r.quantidadeDisponivel > EPS && lotesAtivos.length) {
        const ultimaVenda = r.vendas.reduce((max, v) => Math.max(max, new Date(v.timestamp).getTime()), 0);
        const referencia = ultimaVenda || Math.min(...lotesAtivos.map(l => new Date(l.dataCompra).getTime()));
        const diasParado = Math.floor((agora - referencia) / 86400000);
        if (diasParado >= diasEstoqueParado) {
          alertas.push({
            tipo: 'estoque_parado', icone: '🟡', produtoId: r.produtoId, produtoNome: r.produtoNome,
            detalhe: `${diasParado} dia(s) sem vender, com ${r.quantidadeDisponivel} ainda em estoque (${window.CH.Utils.formatCurrency(r.investimentoRestante)} parados)`,
          });
        }
      }

      // 🟢 Alto retorno
      if (r.quantidadeVendida > 0 && r.roi >= roiObjetivo) {
        alertas.push({
          tipo: 'alto_retorno', icone: '🟢', produtoId: r.produtoId, produtoNome: r.produtoNome,
          detalhe: `ROI de ${r.roi}% já superou a meta configurada (${roiObjetivo}%)`,
        });
      }
    }

    return alertas;
  }

  // ══════════════════════════════════════════════════════════════════
  //  FICHA DA VENDA — venda → itens → lotes → custo → lucro
  // ══════════════════════════════════════════════════════════════════

  /**
   * Fatia as parcelas FIFO de um produto entre as linhas da venda, em ordem
   * (a 1ª linha consome as primeiras parcelas) — é o que o FIFO faria de fato.
   */
  function _alocarParcelas(linhas, parcelas) {
    const fila = parcelas.map(p => ({ ...p, restante: p.quantidade }));
    let i = 0;
    return linhas.map(l => {
      let falta = l.qtdUn;
      const fatias = [];
      while (falta > EPS && i < fila.length) {
        const p = fila[i];
        const q = Math.min(p.restante, falta);
        if (q > EPS) fatias.push({ loteId: p.loteId, quantidade: q, custoUnitario: p.custoUnitario, cmpUnitario: p.cmpUnitario, movimentacaoId: p.movimentacaoId });
        p.restante -= q; falta -= q;
        if (p.restante <= EPS) i++;
      }
      return { fatias, semLote: falta > EPS ? falta : 0 };
    });
  }

  function getFichaVenda(vendaId) {
    const idx = _indexar();
    const venda = idx.vendasPorId.get(vendaId);
    if (!venda) return null;
    const Custo = _custo();
    const an = _analisarVenda(venda, idx);

    const itens = [];
    for (const reg of an.porProduto.values()) {
      const alocadas = _alocarParcelas(reg.linhas, reg.parcelas);
      reg.linhas.forEach((l, k) => {
        const { fatias, semLote } = alocadas[k];
        const fifo = fatias.reduce((s, f) => s + f.quantidade * f.custoUnitario, 0);
        const cmpV = fatias.reduce((s, f) => s + f.quantidade * (f.cmpUnitario || 0), 0);
        const coberto = !an.cancelada && semLote <= EPS && fatias.length > 0;
        const custeadoParcial = !an.cancelada && fatias.length > 0;
        const qtdCob = fatias.reduce((s, f) => s + f.quantidade, 0);
        const fr = l.qtdUn > EPS ? Math.min(1, qtdCob / l.qtdUn) : 0;
        const receitaCust = custeadoParcial ? l.liquido * fr : 0;
        const cmvFifo = _r2(custeadoParcial ? fifo : 0);
        const cmvCmp  = _r2(custeadoParcial ? cmpV : 0);
        itens.push({
          produtoId: reg.prodId, nome: l.item.nome || reg.nome, label: l.item.label || '',
          qtd: l.item.qtd, qtdUn: l.qtdUn, precoUnitario: l.item.preco || 0,
          bruto: _r2(l.bruto), desconto: _r2(l.desconto), receitaLiquida: _r2(l.liquido),
          situacao: an.cancelada ? 'cancelada' : coberto ? 'ok' : (!reg.temLotes ? 'legado' : fatias.length ? 'parcial' : 'sem_custeio'),
          lotes: fatias.map(f => {
            const lote = idx.lotesPorId.get(f.loteId);
            return { loteId: f.loteId, fornecedorNome: lote?.fornecedorNome || '', dataCompra: lote?.dataCompra || null,
                     quantidade: f.quantidade, custoUnitario: f.custoUnitario, custoTotal: _r2(f.quantidade * f.custoUnitario),
                     tipoLote: lote?.tipoLote || 'COMPRA' };
          }),
          semLote,
          cmpUnitario: reg.cmpUnitario, cmpReconstruido: !!reg.cmpReconstruido,
          cmvFIFO: cmvFifo, cmvCMP: cmvCmp,
          receitaCusteada: _r2(receitaCust),
          lucroFIFO: _r2(receitaCust - cmvFifo), lucroCMP: _r2(receitaCust - cmvCmp),
        });
      });
    }

    const estornos = (idx.movsPorVenda.get(vendaId) || []).filter(m => m.tipo === 'ESTORNO');
    return {
      vendaId, data: _dia(venda), hora: venda.hora || '', criadoEm: venda.criadoEm || null,
      operador: venda.operador || '', formaPgto: venda.formaPgto || '', status: venda.status || '',
      cancelada: an.cancelada, situacao: an.situacao, origem: venda.origem || '',
      itens,
      totais: {
        receitaBruta: an.receitaBruta, desconto: an.desconto, receitaLiquida: an.receitaLiquida,
        receitaCusteada: an.receitaCusteada, receitaSemCusteio: an.receitaSemCusteio,
        cmvFIFO: an.cmvFIFO, cmvCMP: an.cmvCMP,
        lucroFIFO: an.lucroFIFO, lucroCMP: an.lucroCMP,
        margemFIFO: an.margemFIFO, margemCMP: an.margemCMP,
        diferencaFIFOxCMP: _r2(an.lucroFIFO - an.lucroCMP),
        total: venda.total ?? null,
      },
      cmpReconstruido: an.cmpReconstruido,
      estornos: estornos.map(m => ({ loteId: m.loteId, quantidade: m.quantidade, timestamp: m.timestamp, rollback: !!m.rollback })),
      // conferência: total cobrado × (bruto − desconto) calculado pelos itens
      conferenciaTotal: venda.total != null
        ? { cobrado: venda.total, calculado: _r2(an.receitaBruta - an.desconto), diferenca: _r2(venda.total - (an.receitaBruta - an.desconto)) }
        : null,
    };
  }

  // ══════════════════════════════════════════════════════════════════
  //  FICHA DO LOTE
  // ══════════════════════════════════════════════════════════════════

  function _metricasLote(l, idx) {
    const movs = idx.movsPorLote.get(l.id) || [];
    const soma = (f) => movs.filter(f).reduce((s, m) => s + m.quantidade, 0);
    const saidasVenda = soma(m => m.tipo === 'SAIDA_VENDA');
    const estornos    = soma(m => m.tipo === 'ESTORNO');
    const vendasLiq   = saidasVenda - estornos;
    const perdas      = soma(m => m.tipo === 'PERDA');
    const ajusteSai   = soma(m => m.tipo === 'AJUSTE_SAIDA');
    const devolvidoF  = soma(m => m.tipo === 'DEVOLUCAO');
    const esperado    = l.quantidadeInicial - (vendasLiq + perdas + ajusteSai + devolvidoF);
    const cmvLote = _r2(movs.filter(m => m.tipo === 'SAIDA_VENDA' || m.tipo === 'ESTORNO')
      .reduce((s, m) => s + (m.tipo === 'SAIDA_VENDA' ? 1 : -1) * m.quantidade * m.custoUnitario, 0));
    return {
      loteId: l.id, produtoId: l.produtoId, produtoNome: l.produtoNome,
      fornecedorId: l.fornecedorId || null, fornecedorNome: l.fornecedorNome || '',
      dataCompra: l.dataCompra, tipoLote: l.tipoLote || 'COMPRA', custoEstimado: !!l.custoEstimado,
      status: l.status, origemCompraId: l.origemCompraId || null,
      quantidadeInicial: l.quantidadeInicial, quantidadeConsumida: l.quantidadeInicial - l.quantidadeDisponivel,
      quantidadeRestante: l.quantidadeDisponivel,
      custoUnitario: l.custoUnitario, valorTotal: l.custoTotalReal,
      valorRestante: _r2(l.quantidadeDisponivel * l.custoUnitario),
      custoMercadoria: l.custoMercadoria, frete: l.frete, desconto: l.desconto, outrasDespesas: l.outrasDespesas,
      vendidoLiquido: vendasLiq, estornado: estornos, perdido: perdas, ajusteSaida: ajusteSai, devolvidoFornecedor: devolvidoF,
      cmvLote,
      conciliacao: { esperadoRestante: esperado, restante: l.quantidadeDisponivel,
                     diferenca: Math.round((l.quantidadeDisponivel - esperado) * 1e6) / 1e6,
                     ok: Math.abs(l.quantidadeDisponivel - esperado) < 1e-6 },
    };
  }

  function getFichaLote(loteId) {
    const idx = _indexar();
    const lote = idx.lotesPorId.get(loteId);
    if (!lote) return null;
    const base = _metricasLote(lote, idx);
    const movs = (idx.movsPorLote.get(loteId) || []).slice()
      .sort((a, b) => (a.timestamp < b.timestamp ? 1 : a.timestamp > b.timestamp ? -1 : 0));

    // vendas relacionadas: quantidade líquida e custo por venda
    const porVenda = new Map();
    for (const m of movs) {
      if (m.origem !== 'venda' || !m.origemId || (m.tipo !== 'SAIDA_VENDA' && m.tipo !== 'ESTORNO')) continue;
      const r = porVenda.get(m.origemId) || { vendaId: m.origemId, quantidade: 0, custoTotal: 0, estornada: false };
      const sinal = m.tipo === 'SAIDA_VENDA' ? 1 : -1;
      r.quantidade += sinal * m.quantidade; r.custoTotal += sinal * m.quantidade * m.custoUnitario;
      if (m.tipo === 'ESTORNO') r.estornada = true;
      porVenda.set(m.origemId, r);
    }
    const vendasRelacionadas = [...porVenda.values()].map(r => {
      const v = idx.vendasPorId.get(r.vendaId);
      return { ...r, quantidade: Math.round(r.quantidade * 1e6) / 1e6, custoTotal: _r2(r.custoTotal),
               data: v ? _dia(v) : '', operador: v?.operador || '', status: v?.status || 'venda não encontrada' };
    }).sort((a, b) => (a.data < b.data ? 1 : -1));

    return {
      ...base,
      vendasRelacionadas,
      devolucoes: movs.filter(m => m.tipo === 'DEVOLUCAO'),
      perdas:     movs.filter(m => m.tipo === 'PERDA'),
      ajustes:    movs.filter(m => m.tipo === 'AJUSTE_SAIDA' || m.tipo === 'ENTRADA_AJUSTE'),
      estornosLista: movs.filter(m => m.tipo === 'ESTORNO'),
      movimentos: movs,
    };
  }

  // ══════════════════════════════════════════════════════════════════
  //  LISTAGENS COM FILTROS (alimentam a Central de Rastreabilidade)
  // ══════════════════════════════════════════════════════════════════

  const _norm = (s) => String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  const _dentro = (dia, de, ate) => (!de || dia >= de) && (!ate || dia <= ate);

  /** Vendas com custeio FIFO/CMP. Filtros: de, ate, produtoId, loteId, fornecedorId, operador, busca, status, limite. */
  function _listarVendas({ de, ate, produtoId, loteId, fornecedorId, operador, busca, status, limite = 500 } = {}, idx) {
    let vendasAlvo = idx.vendas;

    if (loteId || fornecedorId) {
      const loteIds = new Set();
      if (loteId) loteIds.add(loteId);
      if (fornecedorId) idx.lotes.filter(l => l.fornecedorId === fornecedorId).forEach(l => loteIds.add(l.id));
      const vids = new Set();
      for (const m of idx.movs) {
        if (m.origem === 'venda' && m.tipo === 'SAIDA_VENDA' && loteIds.has(m.loteId)) vids.add(m.origemId);
      }
      vendasAlvo = vendasAlvo.filter(v => vids.has(v.id));
    }

    const q = _norm(busca);
    const op = _norm(operador);
    const linhas = [];
    for (const v of vendasAlvo) {
      if (!_dentro(_dia(v), de, ate)) continue;
      if (produtoId && !(v.itens || []).some(i => i.prodId === produtoId)) continue;
      if (op && !_norm(v.operador).includes(op)) continue;
      if (q && !(String(v.id).toLowerCase().startsWith(q) || _norm(v.id).includes(q) ||
                 (v.itens || []).some(i => _norm(i.nome).includes(q)))) continue;
      const an = _analisarVenda(v, idx);
      if (status && an.situacao !== status && v.status !== status) continue;
      linhas.push({
        vendaId: v.id, data: _dia(v), hora: v.hora || '', criadoEm: v.criadoEm || '',
        operador: v.operador || '', formaPgto: v.formaPgto || '', statusVenda: v.status || '',
        situacao: an.situacao, itens: an.itens,
        receitaBruta: an.receitaBruta, desconto: an.desconto, receitaLiquida: an.receitaLiquida,
        receitaCusteada: an.receitaCusteada, receitaSemCusteio: an.receitaSemCusteio,
        cmvFIFO: an.cmvFIFO, cmvCMP: an.cmvCMP, lucroFIFO: an.lucroFIFO, lucroCMP: an.lucroCMP,
        margemFIFO: an.margemFIFO, margemCMP: an.margemCMP, cmpReconstruido: an.cmpReconstruido,
      });
    }
    linhas.sort((a, b) => (a.criadoEm < b.criadoEm ? 1 : a.criadoEm > b.criadoEm ? -1 : 0));
    return { total: linhas.length, linhas: linhas.slice(0, limite), truncado: linhas.length > limite };
  }

  function listarVendas(filtros = {}) { return _listarVendas(filtros, _indexar()); }

  /** Lotes com métricas. Filtros: de, ate, produtoId, fornecedorId, status, tipo ('COMPRA'|'AJUSTE_INVENTARIO'), busca, limite. */
  function listarLotes({ de, ate, produtoId, fornecedorId, status, tipo, busca, limite = 500 } = {}) {
    const idx = _indexar();
    const q = _norm(busca);
    const linhas = [];
    for (const l of idx.lotes) {
      if (produtoId && l.produtoId !== produtoId) continue;
      if (fornecedorId && l.fornecedorId !== fornecedorId) continue;
      if (status && l.status !== status) continue;
      if (tipo && (l.tipoLote || 'COMPRA') !== tipo) continue;
      if (!_dentro(String(l.dataCompra || '').slice(0, 10), de, ate)) continue;
      if (q && !(String(l.id).toLowerCase().startsWith(q) || _norm(l.produtoNome).includes(q) || _norm(l.fornecedorNome).includes(q))) continue;
      linhas.push(_metricasLote(l, idx));
    }
    linhas.sort((a, b) => (a.dataCompra < b.dataCompra ? 1 : -1));
    return { total: linhas.length, linhas: linhas.slice(0, limite), truncado: linhas.length > limite };
  }

  /** Produtos (com lote + legados). Filtros: produtoId, fornecedorId, busca, incluirLegado (default true). */
  function listarProdutos({ produtoId, fornecedorId, busca, incluirLegado = true } = {}) {
    const idx = _indexar();
    const q = _norm(busca);
    const linhas = [];
    for (const pid of idx.lotesPorProduto.keys()) {
      if (produtoId && pid !== produtoId) continue;
      if (fornecedorId && !(idx.lotesPorProduto.get(pid) || []).some(l => l.fornecedorId === fornecedorId)) continue;
      const r = _rentabilidadeProduto(pid, idx.estoquePorId.get(pid)?.nome || '', idx);
      if (!r) continue;
      if (q && !_norm(r.produtoNome).includes(q)) continue;
      linhas.push(r);
    }
    if (incluirLegado && !fornecedorId) {
      for (const p of idx.estoque) {
        if (idx.lotesPorProduto.has(p.id)) continue;
        if (produtoId && p.id !== produtoId) continue;
        const qtd = p.estoqueAtual ?? p.qtdUn ?? 0;
        if (qtd <= EPS) continue;
        if (q && !_norm(p.nome).includes(q)) continue;
        linhas.push({ produtoId: p.id, produtoNome: p.nome, legado: true, quantidadeDisponivel: qtd });
      }
    }
    linhas.sort((a, b) => String(a.produtoNome).localeCompare(String(b.produtoNome)));
    return { total: linhas.length, linhas };
  }

  /**
   * Rentabilidade de um período (por data da venda): totais FIFO × CMP + quebra por produto.
   * Filtros: de, ate, produtoId, fornecedorId, operador.
   */
  function getRentabilidadePeriodo({ de, ate, produtoId, fornecedorId, operador } = {}) {
    const idx = _indexar();
    const Custo = _custo();
    const lista = _listarVendas({ de, ate, produtoId, fornecedorId, operador, limite: Infinity }, idx).linhas;
    const t = { vendas: 0, vendasCanceladas: 0, vendasSemCusteio: 0, receitaBruta: 0, desconto: 0, receitaLiquida: 0,
                receitaCusteada: 0, cmvFIFO: 0, cmvCMP: 0 };
    const porProd = new Map();
    for (const row of lista) {
      const an = idx._analise.get(row.vendaId);
      if (!an) continue;
      if (an.cancelada) { t.vendasCanceladas++; continue; }
      t.vendas++;
      if (!['ok'].includes(an.situacao) && an.receitaSemCusteio > 0) t.vendasSemCusteio++;
      for (const reg of an.porProduto.values()) {
        if (produtoId && reg.prodId !== produtoId) continue;
        t.receitaBruta += reg.receitaBruta; t.desconto += reg.desconto; t.receitaLiquida += reg.receitaLiquida;
        t.receitaCusteada += reg.receitaLiquidaCusteada; t.cmvFIFO += reg.cmvFIFO; t.cmvCMP += reg.cmvCMP;
        const p = porProd.get(reg.prodId) || { produtoId: reg.prodId, produtoNome: reg.nome, quantidade: 0, receitaLiquida: 0,
                                               receitaCusteada: 0, cmvFIFO: 0, cmvCMP: 0 };
        p.quantidade += reg.consumoLiquido; p.receitaLiquida += reg.receitaLiquida; p.receitaCusteada += reg.receitaLiquidaCusteada;
        p.cmvFIFO += reg.cmvFIFO; p.cmvCMP += reg.cmvCMP;
        porProd.set(reg.prodId, p);
      }
    }
    // perdas/ajustes do período (custo FIFO do lote) — à parte do CMV
    let custoPerdas = 0, qtdPerdas = 0, custoAjustes = 0;
    for (const m of idx.movs) {
      if (m.tipo !== 'PERDA' && m.tipo !== 'AJUSTE_SAIDA') continue;
      if (!_dentro(m.dataCurta || String(m.timestamp || '').slice(0, 10), de, ate)) continue;
      if (produtoId && m.produtoId !== produtoId) continue;
      if (fornecedorId && idx.lotesPorId.get(m.loteId)?.fornecedorId !== fornecedorId) continue;
      if (m.tipo === 'PERDA') { custoPerdas += m.quantidade * m.custoUnitario; qtdPerdas += m.quantidade; }
      else custoAjustes += m.quantidade * m.custoUnitario;
    }
    const totais = {
      vendas: t.vendas, vendasCanceladas: t.vendasCanceladas, vendasSemCusteio: t.vendasSemCusteio,
      receitaBruta: _r2(t.receitaBruta), desconto: _r2(t.desconto), receitaLiquida: _r2(t.receitaLiquida),
      receitaCusteada: _r2(t.receitaCusteada), receitaSemCusteio: _r2(t.receitaLiquida - t.receitaCusteada),
      cmvFIFO: _r2(t.cmvFIFO), cmvCMP: _r2(t.cmvCMP),
      lucroFIFO: _r2(t.receitaCusteada - t.cmvFIFO), lucroCMP: _r2(t.receitaCusteada - t.cmvCMP),
      custoPerdas: _r2(custoPerdas), quantidadePerdas: qtdPerdas, custoAjustesSaida: _r2(custoAjustes),
    };
    totais.margemFIFO = Custo.calcularMargem(totais.lucroFIFO, totais.receitaCusteada);
    totais.margemCMP  = Custo.calcularMargem(totais.lucroCMP,  totais.receitaCusteada);
    totais.diferencaFIFOxCMP = _r2(totais.lucroFIFO - totais.lucroCMP);

    const produtos = [...porProd.values()].map(p => {
      const lf = _r2(p.receitaCusteada - p.cmvFIFO), lc = _r2(p.receitaCusteada - p.cmvCMP);
      return { ...p, receitaLiquida: _r2(p.receitaLiquida), receitaCusteada: _r2(p.receitaCusteada),
               cmvFIFO: _r2(p.cmvFIFO), cmvCMP: _r2(p.cmvCMP), lucroFIFO: lf, lucroCMP: lc,
               margemFIFO: Custo.calcularMargem(lf, p.receitaCusteada), margemCMP: Custo.calcularMargem(lc, p.receitaCusteada) };
    }).sort((a, b) => b.lucroFIFO - a.lucroFIFO);

    return { totais, produtos };
  }

  // ══════════════════════════════════════════════════════════════════
  //  PENDÊNCIAS / INTEGRIDADE
  // ══════════════════════════════════════════════════════════════════

  /** Divergências da reconciliação (sem auditar) + pendências locais deste aparelho. */
  function getPendencias() {
    const rec = window.CH.ReconciliationService;
    const divergencias = rec ? rec.verificarConsistencia({
      estoque: Store.getEstoque(), lotes: Store.getLotes(), movimentacoesLote: Store.getMovimentacoesLote(),
      vendas: Store.getVendas(), movimentacoes: Store.getMovimentacoes(),
    }) : [];
    const locais = window.CH.EstoqueService?.getPendenciasRastreio?.() || [];
    return {
      divergencias, pendenciasLocais: locais,
      resumo: {
        alta:  divergencias.filter(d => d.severidade === 'alta').length,
        media: divergencias.filter(d => d.severidade === 'media').length,
        baixa: divergencias.filter(d => d.severidade === 'baixa').length,
        locais: locais.length,
      },
    };
  }

  // ══════════════════════════════════════════════════════════════════
  //  EXPORTAÇÃO (CSV compatível com Excel pt-BR: ';' + vírgula decimal + BOM)
  // ══════════════════════════════════════════════════════════════════

  /**
   * @param {Array<Object>} linhas
   * @param {Array<{k:string, t:string, f?:Function}>} colunas  k = campo; t = título; f = formatador opcional
   */
  function paraCSV(linhas, colunas) {
    const fmt = (v) => {
      if (v == null) return '';
      if (typeof v === 'number') return Number.isFinite(v) ? String(v).replace('.', ',') : '';
      if (typeof v === 'boolean') return v ? 'sim' : 'não';
      let s = String(v);
      if (/^[=+\-@]/.test(s)) s = "'" + s; // evita injeção de fórmula no Excel
      return /[;"\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
    };
    const cab = colunas.map(c => fmt(c.t)).join(';');
    const corpo = (linhas || []).map(l => colunas.map(c => fmt(c.f ? c.f(l) : l[c.k])).join(';'));
    return '\ufeff' + [cab, ...corpo].join('\r\n');
  }

  window.CH = window.CH || {};
  window.CH.RentabilidadeService = {
    // histórico (assinaturas preservadas)
    getRentabilidadeProduto, getRelatorioROI, getDashboardConsolidado, getAlertas,
    // rastreabilidade
    getFichaProduto, getFichaVenda, getFichaLote,
    listarProdutos, listarVendas, listarLotes, getRentabilidadePeriodo,
    getPendencias, paraCSV,
  };
  console.info('%c rentabilidadeService ✓', 'color:#64748b');
})();
