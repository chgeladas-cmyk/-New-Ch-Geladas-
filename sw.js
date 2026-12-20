// FIX [ALTO]: Service Worker restaurado com cache offline.
// Estava desativado ("temporariamente para testes") — PWA sem cache = quebrado offline.

const CACHE_NAME = 'ch-geladas-v86'; // FEAT (dez/2026): Central de Rastreabilidade (rastreabilidade.html) — FIFO + custo médio ponderado, fichas por produto/venda/lote, perda e ajuste passam pelos lotes, desconto rateado na rentabilidade | FEAT (dez/2026): ponto — tela enxuta (cartões recolhíveis, só pendências, menu ⋯) | FEAT (dez/2026): ponto — pagamento por hora, folga por colaborador, ocultar usuário do histórico | FEAT (dez/2026): ponto — sequência entrada/saída, ponto suspeito, abono de dia sem registro, fechamento mensal, config por colaborador, nome só de usuários ativos | FEAT (dez/2026): colaborador solicita correção de ponto, ADM aprova | FEAT (dez/2026): validação do ADM para crédito/débito de horas | FEAT (dez/2026): resumo salarial do colaborador (R$1621 ±R$7/h) | FEAT (dez/2026): histórico mensal do ponto (jornada 09-21h) | FEAT (dez/2026): módulo validacao.html (validação paralela) | FEAT (nov/2026): relatório de reconciliação em .txt | FIX (nov/2026): reconciliação de estoque inclui vendas aprovadas/validadas hoje (não só criadas hoje) | FIX (out/2026): excluir cliente fiado sincroniza (tombstone + deletar não colapsa) | Top Produtos em unidades (fardo = qtd × un do pack) em financeiro.html | gerente grava estoque sem adminToken (firestore.rules) | diagnóstico de sync no cadastro de estoque (estoque.html) | pesquisa por voz + busca aproximada/sugestões em vendas.html + Permissions-Policy microphone=(self) | FIX (out/2026): FirebaseService.queryCollection adicionado (reconciliação de estoque) | FIX (set/2026, etapa 2): ponto migrado pra coleção própria (core.js + ponto.html + firestore.rules)

const ASSETS_STATIC = [
  './',
  './index.html',
  './vendas.html',
  './estoque.html',
  './rastreabilidade.html',
  './financeiro.html',
  './aprovacao.html',
  './auditoria.html',
  './fiado.html',
  './saidas.html',
  './ponto.html',
  './comanda.html',
  './delivery.html',
  './cambio.html',
  './cardapio.html',
  './documentos.html',
  './scanner.html',
  './avulsa.html',
  './bi-dashboard.html',
  './monitor.html',
  './core.js',
  './services/permissoesService.js',
  './services/syncService.js',
  './services/auditService.js',
  './services/syncMonitor.js',
  './services/backupService.js',
  './services/userService.js',
  './services/tenantService.js',
  './services/custoService.js',
  './services/loteService.js',
  './services/estoqueService.js',
  './services/rentabilidadeService.js',
  './services/reconciliationService.js',
  './services/financeiroService.js',
  './services/vendasService.js',
  './services/aprovacaoService.js',
  './services/biService.js',
  './services/saasService.js',
  './manifest.json',
  './icon-192.png',
  './icon-512.png',
];

// Install: pré-cacheia assets estáticos
self.addEventListener('install', event => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then(cache => cache.addAll(ASSETS_STATIC.map(url => new Request(url, { cache: 'reload' }))))
      .then(() => self.skipWaiting())
      .catch(e => console.warn('[SW] Cache install parcial:', e))
  );
});

// Activate: limpa caches antigos
self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k !== CACHE_NAME).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

// Fetch: Cache-first para assets locais, Network-first para Firebase/CDN
self.addEventListener('fetch', event => {
  const url = new URL(event.request.url);

  // Firebase, Telegram, APIs externas → sempre network
  if (
    url.hostname.includes('firestore.googleapis.com') ||
    url.hostname.includes('identitytoolkit.googleapis.com') ||
    url.hostname.includes('api.telegram.org') ||
    url.hostname.includes('gstatic.com') ||
    url.hostname.includes('cdn.tailwindcss.com') ||
    url.hostname.includes('cdnjs.cloudflare.com') ||
    event.request.method !== 'GET'
  ) {
    event.respondWith(fetch(event.request));
    return;
  }

  // Assets locais → Cache-first com fallback network
  event.respondWith(
    caches.match(event.request)
      .then(cached => {
        if (cached) return cached;
        return fetch(event.request).then(res => {
          if (res && res.status === 200 && res.type === 'basic') {
            const clone = res.clone();
            caches.open(CACHE_NAME).then(cache => cache.put(event.request, clone));
          }
          return res;
        });
      })
      .catch(() => caches.match('./index.html')) // fallback offline
  );
});
