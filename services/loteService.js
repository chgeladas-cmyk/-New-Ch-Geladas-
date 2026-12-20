'use strict';
/**
 * services/loteService.js — CH Geladas PDV
 * ─────────────────────────────────────────────────────────────
 * Rastreabilidade de investimento/custo por lote de compra (FIFO).
 *
 * MODELO — CompraLote (coleção 'lotes', 1 doc por lote):
 *   {
 *     id, empresaId, produtoId, produtoNome,
 *     fornecedorId, fornecedorNome,
 *     dataCompra, unidadeCompra,
 *     quantidadeInicial, quantidadeDisponivel,
 *     custoMercadoria, frete, desconto, outrasDespesas, custoTotalReal,
 *     custoUnitario,        // alta precisão (6 casas) — ver custoService
 *     status,                // 'ativo' | 'esgotado' | 'devolvido'
 *     origemCompraId,        // referência externa opcional (idempotência)
 *     createdAt, updatedAt, createdBy,
 *   }
 *
 * MODELO — MovimentacaoLote (coleção 'movimentacoesLote', 1 doc por evento):
 *   {
 *     id, empresaId, loteId, produtoId,
 *     tipo,                  // 'ENTRADA_COMPRA' | 'ENTRADA_AJUSTE' | 'SAIDA_VENDA' | 'ESTORNO'
 *                            // | 'DEVOLUCAO' (ao fornecedor) | 'PERDA' | 'AJUSTE_SAIDA'
 *     quantidade,             // sempre positiva; o `tipo` indica o sentido
 *     cmpUnitario,            // (SAIDA_VENDA/PERDA/AJUSTE_SAIDA/ESTORNO) CMP vigente no
 *                             // momento — snapshot congelado, nunca recalculado
 *     saldoAnterior, saldoPosterior,   // saldo do LOTE (não do produto agregado)
 *     custoUnitario, custoTotal,
 *     origem, origemId,       // ex.: origem='venda', origemId=vendaId — chave de idempotência
 *     operador, observacao,
 *     timestamp, dataCurta,
 *   }
 *
 * IDEMPOTÊNCIA: toda operação que referencia origem+origemId confere se já
 * existe movimentação com essa chave antes de agir de novo — mesmo padrão
 * já usado em estoqueService.baixarEstoqueVenda().
 *
 * CONCORRÊNCIA: consumirFIFO usa Firebase Transaction por lote (cada lote é
 * seu próprio documento) quando online — evita duas vendas simultâneas em
 * aparelhos diferentes consumirem além do disponível do mesmo lote. Sem
 * conexão, aplica local e deixa o SyncQueue reconciliar depois.
 *
 * CUSTO MÉDIO PONDERADO (CMP): visão gerencial comparativa, derivada do
 * MESMO log de movimentações (sem estado paralelo): getCMP() reexecuta, em
 * ordem cronológica, entradas (lotes) e saídas do produto. O CMP vigente de
 * cada saída é gravado na própria movimentação (`cmpUnitario`) no instante
 * da operação — por isso o histórico nunca muda quando o CMP evolui.
 *
 * PERDA / AJUSTE: passam pelos lotes. Perda e ajuste negativo consomem FIFO
 * (tipos PERDA e AJUSTE_SAIDA). Ajuste positivo cria um lote próprio
 * (tipoLote 'AJUSTE_INVENTARIO', custoEstimado=true) ao CMP vigente —
 * política explícita, a validar com o contador. Produto SEM nenhum lote é
 * "estoque legado": nada é criado nem inventado para ele.
 *
 * Requer: core.js, services/custoService.js, services/tenantService.js
 * carregados antes.
 */

(function () {
  const { Store, AuthService, Utils, EventBus, FirebaseService } = window.CH;

  function _usuario() { return AuthService.getNome(); }
  function _isOnline() { return navigator.onLine; }
  function _empresaId() { return window.CH.TenantService.getEmpresaId(); }

  // ══════════════════════════════════════════════════════════════════
  //  PLANEJAMENTO FIFO — função pura, sem I/O, 100% testável isolada
  // ══════════════════════════════════════════════════════════════════

  /**
   * Decide de quais lotes consumir `quantidadeNecessaria` unidades, em
   * ordem FIFO (lote mais antigo primeiro). Não muta nada — só planeja.
   *
   * @param {Array} lotesDisponiveis  [{ id, dataCompra, quantidadeDisponivel, custoUnitario }, ...]
   * @param {number} quantidadeNecessaria
   * @returns {{ parcelas: Array<{loteId,quantidade,custoUnitario}>, faltante: number }}
   *          faltante > 0 significa estoque insuficiente nos lotes ativos.
   */
  function planejarConsumoFIFO(lotesDisponiveis, quantidadeNecessaria) {
    const EPS = 1e-9; // tolerância pra comparação de ponto flutuante em quantidades fracionadas
    const ordenados = [...(lotesDisponiveis || [])]
      .filter(l => (l.quantidadeDisponivel || 0) > EPS)
      .sort((a, b) => new Date(a.dataCompra) - new Date(b.dataCompra) || String(a.id).localeCompare(String(b.id)));

    let restante = quantidadeNecessaria;
    const parcelas = [];

    for (const lote of ordenados) {
      if (restante <= EPS) break;
      const consumir = Math.min(lote.quantidadeDisponivel, restante);
      if (consumir <= EPS) continue;
      parcelas.push({ loteId: lote.id, quantidade: consumir, custoUnitario: lote.custoUnitario });
      restante -= consumir;
    }

    const faltante = restante > EPS ? restante : 0;
    return { parcelas, faltante };
  }

  // ══════════════════════════════════════════════════════════════════
  //  CRIAR LOTE (entrada de compra)
  // ══════════════════════════════════════════════════════════════════

  /**
   * Cria um CompraLote a partir de uma compra confirmada. Idempotente por
   * `origemCompraId` — uma segunda chamada com o mesmo origemCompraId
   * retorna o lote já existente em vez de duplicar.
   *
   * CONVERSÃO DE UNIDADE (Seção 31): se `unidadeProduto` for informada e
   * for diferente de `unidadeCompra` (ex.: comprou em KG mas o produto é
   * vendido em G), a quantidade é convertida automaticamente e o lote
   * passa a existir na unidade de VENDA do produto — assim o FIFO, o CMV
   * e a rentabilidade sempre trabalham numa unidade só por produto, sem
   * precisar converter de novo em nenhum outro lugar do sistema. Se as
   * unidades forem incompatíveis (ex.: comprou em L pra um produto vendido
   * em KG), lança erro em vez de adivinhar — nunca cria um lote com
   * quantidade errada silenciosamente.
   */
  async function criarLote({
    produtoId, produtoNome, fornecedorId = null, fornecedorNome = '',
    dataCompra = Utils.nowISO(), unidadeCompra = 'UN', unidadeProduto = null, unidadeCompraOriginal = undefined,
    quantidadeInicial, custoMercadoria, frete = 0, desconto = 0, outrasDespesas = 0,
    observacao = '', origemCompraId = null,
  }) {
    if (!produtoId) throw new Error('produtoId é obrigatório para criar um lote.');
    if (!(quantidadeInicial > 0)) throw new Error('quantidadeInicial precisa ser maior que zero.');

    if (origemCompraId) {
      const existente = Store.getLotes().find(l => l.origemCompraId === origemCompraId);
      if (existente) {
        console.info('[LoteService] Lote já existia para origemCompraId, ignorando duplicata:', origemCompraId);
        return existente;
      }
    }

    const Custo = window.CH.CustoService;
    let quantidadeFinal = quantidadeInicial;
    let unidadeFinal = unidadeCompra;
    let unidadeOriginalFinal = unidadeCompraOriginal;
    // Só converte aqui se o CALLER não converteu antes (ex.: chamada direta
    // a criarLote, sem passar por estoqueService.entradaEstoque, que já
    // faz sua própria conversão e informa unidadeCompraOriginal explícita).
    if (unidadeCompraOriginal === undefined && unidadeProduto && unidadeProduto !== unidadeCompra) {
      quantidadeFinal = Custo.converterQuantidade(quantidadeInicial, unidadeCompra, unidadeProduto);
      unidadeFinal = unidadeProduto;
      unidadeOriginalFinal = unidadeCompra;
      console.info(`[LoteService] Convertido ${quantidadeInicial}${unidadeCompra} → ${quantidadeFinal}${unidadeProduto} para o lote de ${produtoNome}`);
    }

    const custo = Custo.calcularCustoReal({ custoMercadoria, frete, desconto, outrasDespesas });
    const custoUnitario = Custo.custoUnitarioPreciso(custo.custoTotalReal, quantidadeFinal);

    const lote = {
      id: Utils.generateId(),
      empresaId: _empresaId(),
      produtoId, produtoNome,
      fornecedorId, fornecedorNome,
      dataCompra, unidadeCompra: unidadeFinal,
      unidadeCompraOriginal: unidadeOriginalFinal,
      quantidadeInicial: quantidadeFinal,
      quantidadeDisponivel: quantidadeFinal,
      ...custo,
      custoUnitario,
      status: 'ativo',
      origemCompraId,
      observacao,
      createdAt: Utils.nowISO(),
      updatedAt: Utils.nowISO(),
      createdBy: _usuario(),
    };

    Store.mutateLotes(lotes => { lotes.unshift(lote); });

    const mov = {
      id: Utils.generateId(),
      empresaId: lote.empresaId,
      loteId: lote.id,
      produtoId,
      tipo: 'ENTRADA_COMPRA',
      quantidade: quantidadeFinal,
      saldoAnterior: 0,
      saldoPosterior: quantidadeFinal,
      custoUnitario,
      custoTotal: custo.custoTotalReal,
      origem: 'compra',
      origemId: origemCompraId,
      operador: _usuario(),
      observacao,
      timestamp: Utils.nowISO(),
      dataCurta: Utils.todayISO(),
    };
    Store.mutateMovimentacoesLote(movs => { movs.unshift(mov); });

    window.CH.AuditService?.registrar?.('LOTE_CRIADO', 'lotes', {
      detalhe: `${produtoNome}: ${quantidadeInicial} ${unidadeCompra} · custo real ${custo.custoTotalReal}`,
      referencia: lote.id,
    });
    EventBus.emit('lote:criado', lote);
    return lote;
  }

  // ══════════════════════════════════════════════════════════════════
  //  TIPOS DE MOVIMENTAÇÃO DE LOTE (fonte única — usada também pela
  //  reconciliação e pela Central de Rastreabilidade)
  // ══════════════════════════════════════════════════════════════════

  const TIPOS = Object.freeze({
    // saem do lote (reduzem quantidadeDisponivel)
    SAIDAS:   ['SAIDA_VENDA', 'DEVOLUCAO', 'PERDA', 'AJUSTE_SAIDA'],
    // voltam ao lote já existente
    RETORNOS: ['ESTORNO'],
    // criam/abrem o lote
    ENTRADAS: ['ENTRADA_COMPRA', 'ENTRADA_AJUSTE'],
  });
  const EPS = 1e-9;

  // Fila de exclusão mútua NO APARELHO: planejar (ler saldos) e aplicar (gravar) um
  // consumo precisam ser indivisíveis — senão duas vendas disparadas ao mesmo tempo
  // planejariam o mesmo lote antes de qualquer uma gravar. Entre aparelhos, quem
  // protege é a transação do Firestore (ver _aplicarMovimento).
  let _cadeia = Promise.resolve();
  function _exclusivo(fn) {
    const p = _cadeia.then(fn, fn);
    _cadeia = p.catch(() => {});
    return p;
  }

  // ══════════════════════════════════════════════════════════════════
  //  CMP — reconstrução cronológica a partir do log (função de leitura)
  // ══════════════════════════════════════════════════════════════════

  function _eventosCMP(lotesProduto, movsProduto) {
    const ev = [];
    for (const l of lotesProduto) {
      ev.push({
        ts: l.createdAt || l.dataCompra || '', ord: 0, id: l.id, kind: 'ENTRADA',
        tipo: l.tipoLote === 'AJUSTE_INVENTARIO' ? 'ENTRADA_AJUSTE' : 'ENTRADA_COMPRA',
        loteId: l.id, quantidade: l.quantidadeInicial, custoUnitario: l.custoUnitario,
      });
    }
    for (const m of movsProduto) {
      if (TIPOS.ENTRADAS.includes(m.tipo)) continue; // a entrada já vem do próprio lote
      ev.push({
        ts: m.timestamp || '', ord: 1, id: m.id, kind: m.tipo, tipo: m.tipo,
        loteId: m.loteId, quantidade: m.quantidade, custoUnitario: m.custoUnitario,
        cmpUnitario: m.cmpUnitario,
      });
    }
    ev.sort((a, b) => (a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : 0) || a.ord - b.ord || String(a.id).localeCompare(String(b.id)));
    return ev;
  }

  /**
   * Reexecuta o histórico de UM produto aplicando as regras do CMP.
   * Função pura: recebe os lotes e as movimentações já filtradas do produto.
   * @returns {{ estado, cmpPorMov: Map<movId, cmpAntes>, linha: Array }}
   */
  function replayCMP(lotesProduto, movsProduto) {
    const Custo = window.CH.CustoService;
    let st = Custo.novoEstadoCMP();
    const cmpPorMov = new Map();
    const linha = [];
    for (const e of _eventosCMP(lotesProduto || [], movsProduto || [])) {
      const antes = st;
      switch (e.kind) {
        case 'ENTRADA':
          st = Custo.aplicarEntradaCMP(st, e.quantidade, e.custoUnitario);
          break;
        case 'SAIDA_VENDA': case 'PERDA': case 'AJUSTE_SAIDA':
          cmpPorMov.set(e.id, antes.cmp);
          st = Custo.aplicarSaidaCMP(st, e.quantidade);
          break;
        case 'ESTORNO': {
          // devolução de venda: volta ao custo médio que a venda usou (preserva o histórico)
          const c = (e.cmpUnitario != null && e.cmpUnitario > 0) ? e.cmpUnitario : (antes.cmp || antes.ultimoCmp);
          cmpPorMov.set(e.id, c);
          st = Custo.aplicarEntradaCMP(st, e.quantidade, c);
          break;
        }
        case 'DEVOLUCAO':
          cmpPorMov.set(e.id, antes.cmp);
          st = Custo.aplicarSaidaPorCustoCMP(st, e.quantidade, e.custoUnitario);
          break;
        default: break;
      }
      linha.push({
        ts: e.ts, tipo: e.tipo, movId: e.id, loteId: e.loteId, quantidade: e.quantidade,
        custoUnitario: e.custoUnitario, cmpAntes: antes.cmp,
        quantidadeDepois: st.quantidade, cmpDepois: st.cmp,
      });
    }
    return { estado: st, cmpPorMov, linha };
  }

  function _replayCMP(produtoId) {
    return replayCMP(
      Store.getLotes().filter(l => l.produtoId === produtoId),
      Store.getMovimentacoesLote().filter(m => m.produtoId === produtoId)
    );
  }

  /** CMP vigente do produto agora: { quantidade, cmp, ultimoCmp, cmpReferencia }. */
  function getCMP(produtoId) {
    const { estado } = _replayCMP(produtoId);
    return { ...estado, cmpReferencia: estado.cmp > 0 ? estado.cmp : estado.ultimoCmp };
  }

  /** Map movId → CMP unitário vigente imediatamente antes daquela movimentação (reconstrução). */
  function getCMPPorMov(produtoId) { return _replayCMP(produtoId).cmpPorMov; }

  /** Evolução cronológica do CMP (para gráfico/ficha): uma linha por movimentação. */
  function getEvolucaoCMP(produtoId) { return _replayCMP(produtoId).linha; }

  // ══════════════════════════════════════════════════════════════════
  //  MOVIMENTO UNIFICADO DE LOTE — ponto único de escrita
  //  (transação Firestore por lote quando online; local + fila offline)
  // ══════════════════════════════════════════════════════════════════

  function _erroSaldo(msg) { const e = new Error(msg); e.code = 'SALDO_LOTE'; return e; }

  /**
   * Aplica UMA movimentação a UM lote.
   *  • Online: transação (lê o saldo real do servidor, valida, atualiza o lote e grava a
   *    movimentação com o MESMO id que o espelho local, marcada _fbSynced — sem duplicar).
   *  • Saldo insuficiente no servidor: NÃO cai pro modo local (sobrescreveria o servidor
   *    com um saldo velho) — propaga o erro.
   *  • Offline / falha de rede / lote ainda não enviado: aplica local e marca o lote como
   *    pendente (_fbSynced=false) para o SyncQueue enviar o saldo novo.
   */
  async function _aplicarMovimento(lote, {
    tipo, sentido, quantidade, custoUnitario, produtoId,
    origem, origemId = null, operador = null, observacao = '', extra = {},
  }) {
    const Custo = window.CH.CustoService;
    const agora = Utils.nowISO();
    const movId = Utils.generateId();
    const saida = sentido === 'saida';
    const calcNovo = (atual, inicial) => saida
      ? Math.max(0, atual - quantidade)
      : Math.min(inicial, atual + quantidade);

    let saldoAnterior  = lote.quantidadeDisponivel;
    let saldoPosterior = calcNovo(saldoAnterior, lote.quantidadeInicial);
    let viaTransacao = false;

    const montarMov = (ant, pos) => {
      const o = {
        id: movId, empresaId: lote.empresaId, loteId: lote.id, produtoId,
        tipo, quantidade,
        saldoAnterior: ant, saldoPosterior: pos,
        custoUnitario,
        custoTotal: Custo.paraCentavos(quantidade * custoUnitario),
        origem: origem || null, origemId,
        operador: operador || _usuario(), observacao,
        timestamp: agora, dataCurta: Utils.todayISO(),
        ...extra,
      };
      // Firestore recusa `undefined` (ex.: estorno de venda antiga, sem cmpUnitario gravado)
      for (const k of Object.keys(o)) if (o[k] === undefined) delete o[k];
      return o;
    };

    if (_isOnline() && FirebaseService.isReady?.()) {
      try {
        let ant = null, pos = null;
        await FirebaseService.runTransaction(async (tx) => {
          const ref  = FirebaseService.docRef('lotes', lote.id);
          const snap = await tx.get(ref);
          if (!snap.exists()) throw new Error(`Lote ${lote.id} ainda não existe no Firestore.`);
          const atual = snap.data();
          const qFB = atual.quantidadeDisponivel ?? 0;
          if (saida && qFB < quantidade - EPS) {
            throw _erroSaldo(`Lote ${lote.id.slice(0, 8)} sem saldo suficiente no servidor (disponível ${qFB}, pedido ${quantidade}).`);
          }
          const novo = calcNovo(qFB, atual.quantidadeInicial ?? lote.quantidadeInicial);
          tx.update(ref, {
            quantidadeDisponivel: novo,
            status: novo <= EPS ? 'esgotado' : 'ativo',
            updatedAt: agora,
          });
          tx.set(FirebaseService.docRef('movimentacoesLote', movId), {
            ...montarMov(qFB, novo), _fbSynced: true, syncedAt: agora,
          });
          ant = qFB; pos = novo;
        });
        saldoAnterior = ant; saldoPosterior = pos; viaTransacao = true;
      } catch (e) {
        if (e.code === 'SALDO_LOTE') throw e;
        console.warn('[LoteService] Transação falhou, aplicando localmente:', e.message);
      }
    }

    // Espelho local (UI imediata). Via transação: movimentação já nasce _fbSynced e o lote
    // fica como está; sem transação: lote e movimentação vão para a fila de sync.
    Store.mutateLotes(lotes => {
      const l = lotes.find(x => x.id === lote.id);
      if (!l) return;
      l.quantidadeDisponivel = saldoPosterior;
      l.status = saldoPosterior <= EPS ? 'esgotado' : 'ativo';
      l.updatedAt = agora;
      if (!viaTransacao) l._fbSynced = false;
    }, viaTransacao ? { _semSync: true } : {});

    const mov = montarMov(saldoAnterior, saldoPosterior);
    if (viaTransacao) mov._fbSynced = true;
    Store.mutateMovimentacoesLote(movs => { movs.unshift(mov); }, viaTransacao ? { _semSync: true } : {});

    window.CH.AuditService?.registrar?.(`LOTE_${tipo}`, 'lotes', {
      detalhe: `Lote ${lote.id.slice(0, 8)}: ${saida ? '-' : '+'}${quantidade} (${tipo} ${origem || ''}:${origemId || '-'})`,
      referencia: lote.id,
    });
    return mov;
  }

  /** Movimentações já registradas para (produto, tipo, origem, origemId). */
  function _movsOrigem(produtoId, tipo, origem, origemId) {
    return Store.getMovimentacoesLote().filter(
      m => m.produtoId === produtoId && m.tipo === tipo && m.origem === origem && m.origemId === origemId
    );
  }

  /** Quanto de cada lote ainda está "consumido" por esta origem (SAIDA_VENDA − ESTORNO). */
  function _liquidoPorLote(produtoId, origem, origemId) {
    const porLote = new Map();
    for (const m of Store.getMovimentacoesLote()) {
      if (m.produtoId !== produtoId || m.origem !== origem || m.origemId !== origemId) continue;
      if (m.tipo === 'SAIDA_VENDA') {
        const r = porLote.get(m.loteId) || { quantidade: 0, custoUnitario: m.custoUnitario, cmpUnitario: m.cmpUnitario };
        r.quantidade += m.quantidade; r.custoUnitario = m.custoUnitario; r.cmpUnitario = m.cmpUnitario;
        porLote.set(m.loteId, r);
      } else if (m.tipo === 'ESTORNO') {
        const r = porLote.get(m.loteId) || { quantidade: 0, custoUnitario: m.custoUnitario, cmpUnitario: m.cmpUnitario };
        r.quantidade -= m.quantidade;
        porLote.set(m.loteId, r);
      }
    }
    return porLote;
  }

  /**
   * Consumo FIFO genérico (venda, perda, ajuste negativo). Atômico do ponto de vista do
   * chamador: se uma parcela falha depois de outras terem sido aplicadas, as já aplicadas
   * são devolvidas (ESTORNO marcado rollback) e o erro é propagado — nunca fica consumo pela metade.
   */
  async function _consumirGenerico(produtoId, quantidade, { tipo, origem, origemId = null, operador = null, observacao = '', permitirParcial = false }) {
    if (!(quantidade > 0)) throw new Error('Quantidade a consumir precisa ser maior que zero.');
    const Custo = window.CH.CustoService;

    const estadoCMP = getCMP(produtoId);
    const lotesAtivos = Store.getLotes().filter(l => l.produtoId === produtoId && l.status === 'ativo');
    const disponivel = lotesAtivos.reduce((s, l) => s + (l.quantidadeDisponivel || 0), 0);
    const alvo = permitirParcial ? Math.min(quantidade, disponivel) : quantidade;
    const { parcelas, faltante } = planejarConsumoFIFO(lotesAtivos, alvo);

    if (faltante > 0) {
      throw new Error(
        `Estoque em lote insuficiente para consumir ${quantidade} unidade(s): ` +
        `faltam ${faltante} (sem lote de origem para cobrir o custo desta quantidade).`
      );
    }

    const cmpUnitario = estadoCMP.cmp;
    const aplicadas = [];
    try {
      for (const parcela of parcelas) {
        const lote = Store.getLotes().find(l => l.id === parcela.loteId);
        if (!lote) throw new Error(`Lote ${parcela.loteId} não encontrado ao aplicar consumo.`);
        const mov = await _aplicarMovimento(lote, {
          tipo, sentido: 'saida', quantidade: parcela.quantidade, custoUnitario: parcela.custoUnitario,
          produtoId, origem, origemId, operador, observacao, extra: { cmpUnitario },
        });
        aplicadas.push({ lote, mov });
      }
    } catch (e) {
      for (const { lote, mov } of aplicadas.reverse()) {
        try {
          await _aplicarMovimento(Store.getLotes().find(l => l.id === lote.id) || lote, {
            tipo: 'ESTORNO', sentido: 'entrada', quantidade: mov.quantidade, custoUnitario: mov.custoUnitario,
            produtoId, origem, origemId, operador, observacao: 'Rollback: consumo interrompido',
            extra: { cmpUnitario, rollback: true },
          });
        } catch (e2) { console.error('[LoteService] Falha no rollback do lote', lote.id, e2.message); }
      }
      throw e;
    }

    const cmv = Custo.calcularCMV(parcelas);
    const consumido = parcelas.reduce((s, p) => s + p.quantidade, 0);
    return {
      ...cmv, quantidade: consumido, solicitado: quantidade, semLote: Math.max(0, quantidade - consumido),
      cmpUnitario, cmvCMP: Custo.calcularCMVporCMP(consumido, cmpUnitario),
      parcelas,
    };
  }

  // ══════════════════════════════════════════════════════════════════
  //  CONSUMIR FIFO (venda)
  // ══════════════════════════════════════════════════════════════════

  /**
   * Consome `quantidade` unidades do produto via FIFO, gerando o CMV real
   * (soma dos custos de cada lote efetivamente consumido) e capturando o
   * CMP vigente para o CMV gerencial comparativo.
   *
   * Idempotente: se esta origem+origemId já tem consumo LÍQUIDO (saídas − estornos)
   * para o produto, devolve o resultado registrado sem consumir de novo.
   * Bloqueia (lança erro) se o total disponível nos lotes for insuficiente
   * — nunca consome parcialmente em silêncio.
   *
   * @returns {{cmvTotal, detalhe, quantidade, cmpUnitario, cmvCMP, jaProcessado?}}
   */
  async function _consumirFIFOInterno(produtoId, quantidade, { origem, origemId, operador = null, observacao = '' } = {}) {
    if (!(quantidade > 0)) throw new Error('Quantidade a consumir precisa ser maior que zero.');
    const Custo = window.CH.CustoService;

    if (origem && origemId) {
      const liquido = _liquidoPorLote(produtoId, origem, origemId);
      const ativos = [...liquido.entries()].filter(([, r]) => r.quantidade > EPS);
      if (ativos.length) {
        console.info(`[LoteService] Consumo já processado para ${origem}:${origemId}, retornando resultado existente.`);
        const parcelas = ativos.map(([loteId, r]) => ({ loteId, quantidade: r.quantidade, custoUnitario: r.custoUnitario }));
        const qtd = parcelas.reduce((s, p) => s + p.quantidade, 0);
        const cmpUnitario = ativos[0][1].cmpUnitario ?? 0;
        return { ...Custo.calcularCMV(parcelas), quantidade: qtd, cmpUnitario, cmvCMP: Custo.calcularCMVporCMP(qtd, cmpUnitario), jaProcessado: true };
      }
    }

    const resultado = await _consumirGenerico(produtoId, quantidade, {
      tipo: 'SAIDA_VENDA', origem: origem || 'venda', origemId: origemId || null, operador, observacao,
    });
    EventBus.emit('lote:consumido', { produtoId, origem, origemId, ...resultado });
    return resultado;
  }

  // ══════════════════════════════════════════════════════════════════
  //  PERDA E AJUSTE DE INVENTÁRIO — passam pelos lotes
  // ══════════════════════════════════════════════════════════════════

  function _temLotes(produtoId) { return Store.getLotes().some(l => l.produtoId === produtoId); }

  /**
   * Perda de mercadoria (avaria/vencimento/furto): consome FIFO com tipo PERDA.
   * Produto sem nenhum lote = estoque legado → não faz nada (nada é inventado).
   * Se os lotes cobrem só parte da quantidade, consome o que há e informa `semLote`.
   * Idempotente por origemId (ex.: id da movimentação agregada).
   */
  async function _registrarPerdaInterno(produtoId, quantidade, { motivo = '', operador = null, origemId = null } = {}) {
    if (!_temLotes(produtoId)) return { legado: true, consumido: 0, semLote: quantidade, cmvTotal: 0, detalhe: [] };
    if (origemId && _movsOrigem(produtoId, 'PERDA', 'perda', origemId).length) {
      return { jaProcessado: true, consumido: 0, semLote: 0, cmvTotal: 0, detalhe: [] };
    }
    const r = await _consumirGenerico(produtoId, quantidade, {
      tipo: 'PERDA', origem: 'perda', origemId, operador, observacao: motivo, permitirParcial: true,
    });
    EventBus.emit('lote:perda', { produtoId, ...r });
    return { ...r, consumido: r.quantidade };
  }

  /**
   * Ajuste de inventário. delta < 0 → consome FIFO (AJUSTE_SAIDA).
   * delta > 0 → cria lote próprio 'AJUSTE_INVENTARIO' ao CMP vigente (custoEstimado=true),
   * sem alterar o CMP e sem mexer em nenhum lote ou venda anterior.
   * Produto sem lote (legado) → ignora. Idempotente por origemId.
   */
  async function _registrarAjusteInventarioInterno(produtoId, delta, { produtoNome = '', motivo = '', operador = null, origemId = null } = {}) {
    if (!delta) return { ignorado: true };
    if (!_temLotes(produtoId)) return { legado: true, consumido: 0, semLote: Math.abs(delta) };

    if (delta < 0) {
      if (origemId && _movsOrigem(produtoId, 'AJUSTE_SAIDA', 'ajuste', origemId).length) return { jaProcessado: true };
      const r = await _consumirGenerico(produtoId, Math.abs(delta), {
        tipo: 'AJUSTE_SAIDA', origem: 'ajuste', origemId, operador, observacao: motivo, permitirParcial: true,
      });
      EventBus.emit('lote:ajuste', { produtoId, delta, ...r });
      return { ...r, consumido: r.quantidade };
    }

    // delta > 0 → lote de ajuste
    const chave = origemId ? `ajuste:${produtoId}:${origemId}` : null;
    if (chave) {
      const existente = Store.getLotes().find(l => l.origemCompraId === chave);
      if (existente) return { jaProcessado: true, lote: existente };
    }
    const Custo = window.CH.CustoService;
    const est = getCMP(produtoId);
    let custoUnit = est.cmpReferencia;
    if (!(custoUnit > 0)) {
      const maisRecente = getLotesProduto(produtoId)[0];
      custoUnit = maisRecente?.custoUnitario || 0;
    }
    const agora = Utils.nowISO();
    const total = Custo.paraCentavos(delta * custoUnit);
    const lote = {
      id: Utils.generateId(), empresaId: _empresaId(),
      produtoId, produtoNome: produtoNome || getLotesProduto(produtoId)[0]?.produtoNome || '',
      fornecedorId: null, fornecedorNome: 'Ajuste de inventário',
      dataCompra: agora, unidadeCompra: 'UN',
      quantidadeInicial: delta, quantidadeDisponivel: delta,
      custoMercadoria: total, frete: 0, desconto: 0, outrasDespesas: 0, custoTotalReal: total,
      custoUnitario: custoUnit,
      status: 'ativo', tipoLote: 'AJUSTE_INVENTARIO', custoEstimado: true,
      origemCompraId: chave, observacao: motivo,
      createdAt: agora, updatedAt: agora, createdBy: operador || _usuario(),
    };
    Store.mutateLotes(lotes => { lotes.unshift(lote); });
    const mov = {
      id: Utils.generateId(), empresaId: lote.empresaId, loteId: lote.id, produtoId,
      tipo: 'ENTRADA_AJUSTE', quantidade: delta, saldoAnterior: 0, saldoPosterior: delta,
      custoUnitario: custoUnit, custoTotal: total,
      origem: 'ajuste', origemId, operador: operador || _usuario(), observacao: motivo,
      timestamp: agora, dataCurta: Utils.todayISO(), cmpUnitario: est.cmp, custoEstimado: true,
    };
    Store.mutateMovimentacoesLote(movs => { movs.unshift(mov); });
    window.CH.AuditService?.registrar?.('LOTE_AJUSTE_ENTRADA', 'lotes', {
      detalhe: `${lote.produtoNome}: +${delta} un (ajuste de inventário, custo estimado ${custoUnit})`, referencia: lote.id,
    });
    EventBus.emit('lote:criado', lote);
    return { lote, mov, consumido: 0 };
  }

  // ══════════════════════════════════════════════════════════════════
  //  ESTORNO (cancelamento de venda) — Seção 22
  // ══════════════════════════════════════════════════════════════════

  /**
   * Reverte o consumo de lote associado a uma origem+origemId (ex.: venda
   * cancelada). Devolve a quantidade ao(s) lote(s) originalmente
   * consumido(s), ao CUSTO HISTÓRICO e com o CMP da venda original, e registra
   * movimentações ESTORNO — nunca apaga a SAIDA_VENDA original.
   * Idempotente: só estorna o que ainda está líquido (saídas − estornos).
   */
  async function _reverterConsumoInterno(produtoId, { origem, origemId, operador = null, observacao = 'Estorno' } = {}) {
    const liquido = _liquidoPorLote(produtoId, origem, origemId);
    const temSaida = Store.getMovimentacoesLote().some(
      m => m.produtoId === produtoId && m.origem === origem && m.origemId === origemId && m.tipo === 'SAIDA_VENDA');
    if (!temSaida) {
      console.info('[LoteService] Nada para estornar em', origem, origemId);
      return { revertido: false, motivo: 'nenhuma saída encontrada' };
    }
    const pendentes = [...liquido.entries()].filter(([, r]) => r.quantidade > EPS);
    if (!pendentes.length) {
      console.info('[LoteService] Estorno já processado para', origem, origemId);
      return { revertido: false, motivo: 'já estornado' };
    }

    for (const [loteId, r] of pendentes) {
      const lote = Store.getLotes().find(l => l.id === loteId);
      if (!lote) continue; // lote removido — segue pras demais parcelas
      await _aplicarMovimento(lote, {
        tipo: 'ESTORNO', sentido: 'entrada', quantidade: r.quantidade, custoUnitario: r.custoUnitario,
        produtoId, origem, origemId, operador, observacao, extra: { cmpUnitario: r.cmpUnitario },
      });
    }

    window.CH.AuditService?.registrar?.('ESTORNO', 'lotes', { detalhe: `Estorno de ${origem}:${origemId}`, referencia: origemId });
    EventBus.emit('lote:estornado', { produtoId, origem, origemId });
    return { revertido: true };
  }

  // ══════════════════════════════════════════════════════════════════
  //  CONSULTAS
  // ══════════════════════════════════════════════════════════════════

  function getLotesProduto(produtoId) {
    return Store.getLotes()
      .filter(l => l.produtoId === produtoId)
      .sort((a, b) => new Date(b.dataCompra) - new Date(a.dataCompra));
  }

  function getLote(loteId) {
    return Store.getLotes().find(l => l.id === loteId) || null;
  }

  function getMovimentacoesProduto(produtoId) {
    return Store.getMovimentacoesLote()
      .filter(m => m.produtoId === produtoId)
      .sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp));
  }

  /** Saldo consolidado de investimento/estoque de um produto, com base nos lotes. */
  function getSaldoProduto(produtoId) {
    const lotes = getLotesProduto(produtoId);
    const quantidadeComprada   = lotes.reduce((s, l) => s + l.quantidadeInicial, 0);
    const quantidadeDisponivel = lotes.reduce((s, l) => s + l.quantidadeDisponivel, 0);
    const investimentoTotal    = lotes.reduce((s, l) => s + l.custoTotalReal, 0);
    const investimentoRestante = window.CH.CustoService.paraCentavos(
      lotes.reduce((s, l) => s + l.quantidadeDisponivel * l.custoUnitario, 0)
    );
    return { lotes, quantidadeComprada, quantidadeDisponivel, investimentoTotal, investimentoRestante };
  }

  // ══════════════════════════════════════════════════════════════════
  //  DEVOLUÇÃO DE COMPRA AO FORNECEDOR — Seção 23
  // ══════════════════════════════════════════════════════════════════

  /**
   * Registra a devolução de `quantidade` unidades de um lote ao
   * fornecedor. Só pode devolver o que ainda está DISPONÍVEL no lote
   * (não afeta unidades já vendidas — pra isso é estorno de venda, não
   * devolução de compra). Reduz `quantidadeDisponivel` permanentemente
   * (a mercadoria sai da loja de vez); NÃO altera `quantidadeInicial`
   * nem `custoUnitario` — o histórico de "quanto foi comprado" e o CMV
   * já registrado em vendas anteriores desse lote continuam intactos
   * (mesmo espírito de nunca recalcular o passado, Seção 21).
   *
   * Quem chama isso pra também baixar o estoque AGREGADO do produto é
   * `estoqueService.devolucaoCompra()` — este método aqui só cuida da
   * parte de lote/rastreabilidade.
   */
  async function _registrarDevolucaoInterno(loteId, quantidade, { motivo = '', operador = null } = {}) {
    const lote = getLote(loteId);
    if (!lote) throw new Error(`Lote ${loteId} não encontrado.`);
    if (!(quantidade > 0)) throw new Error('Quantidade a devolver precisa ser maior que zero.');
    if (quantidade > lote.quantidadeDisponivel + 1e-9) {
      throw new Error(
        `Não é possível devolver ${quantidade}: só há ${lote.quantidadeDisponivel} disponível neste lote ` +
        `(o restante já foi vendido — devolução de compra só cobre o que ainda está em estoque).`
      );
    }

    // Mesmo ponto único de escrita das demais movimentações (transação online / fila offline).
    const mov = await _aplicarMovimento(lote, {
      tipo: 'DEVOLUCAO', sentido: 'saida', quantidade, custoUnitario: lote.custoUnitario,
      produtoId: lote.produtoId, origem: 'devolucao', origemId: null, operador, observacao: motivo,
    });

    window.CH.AuditService?.registrar?.('DEVOLUCAO', 'lotes', {
      detalhe: `Lote ${loteId.slice(0,8)}: devolução de ${quantidade} un ao fornecedor · ${motivo}`,
      referencia: loteId,
    });
    EventBus.emit('lote:devolvido', { loteId, produtoId: lote.produtoId, quantidade });
    return mov;
  }

  // Versões públicas: tudo que escreve em lote passa pela fila (uma operação por vez).
  const consumirFIFO              = (...a) => _exclusivo(() => _consumirFIFOInterno(...a));
  const registrarPerda            = (...a) => _exclusivo(() => _registrarPerdaInterno(...a));
  const registrarAjusteInventario = (...a) => _exclusivo(() => _registrarAjusteInventarioInterno(...a));
  const reverterConsumo           = (...a) => _exclusivo(() => _reverterConsumoInterno(...a));
  const registrarDevolucao        = (...a) => _exclusivo(() => _registrarDevolucaoInterno(...a));

  window.CH = window.CH || {};
  window.CH.LoteService = {
    planejarConsumoFIFO, criarLote, consumirFIFO, reverterConsumo, registrarDevolucao,
    registrarPerda, registrarAjusteInventario,
    getCMP, getCMPPorMov, getEvolucaoCMP, replayCMP,
    getLote, getLotesProduto, getMovimentacoesProduto, getSaldoProduto,
    TIPOS,
  };
  console.info('%c loteService ✓', 'color:#64748b');
})();
