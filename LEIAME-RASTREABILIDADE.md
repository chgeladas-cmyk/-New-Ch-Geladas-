# Central de Rastreabilidade — CH Geladas PDV (FIFO + Custo Médio Ponderado)

## Arquivos deste pacote (só o que mudou)
| Arquivo | O que mudou |
|---|---|
| `services/custoService.js` | + `ratearDesconto` (exato em centavos) e funções puras do CMP |
| `services/loteService.js` | Reescrito: movimento único de lote (transação online / fila offline), CMP, perda e ajuste pelos lotes, rollback, mutex por aparelho |
| `services/estoqueService.js` | Avaria e ajuste passam pelos lotes; consumo FIFO soma linhas do mesmo produto; falha vira pendência visível; `reprocessarCusteioVenda` |
| `services/rentabilidadeService.js` | Desconto rateado, cancelada fora, FIFO × CMP, fichas (produto/venda/lote), listagens com filtros, período, CSV |
| `services/reconciliationService.js` | Entende PERDA/AJUSTE; detecta movimentação duplicada, venda sem custeio (líquido) e cancelada sem estorno |
| `estoque.html` | Avaria e "+/−" passam pelo `EstoqueService`; receita líquida na ficha; atalho para a Central; aviso de pendência |
| `rastreabilidade.html` | **Novo** — Central (Produtos · Vendas · Lotes · Rentabilidade · Integridade) |
| `sw.js` | Cache v86 + precache dos novos arquivos |
| `tests/rastreabilidade.test.js` | **Novo** — 136 verificações (`node tests/rastreabilidade.test.js`) |

`core.js`, `firestore.rules` e demais arquivos **não foram alterados**. Nenhuma migração: nada é apagado, recalculado ou reescrito no histórico.

## Implantação
1. Faça backup (exportação/backup do próprio sistema) antes de publicar.
2. Suba os arquivos do ZIP mantendo as pastas (GitHub Pages). O `sw.js` v86 troca o cache sozinho; em cada aparelho recarregue 1x (ou feche e abra o PWA).
3. Entre em **Estoque → Rentabilidade → Central de Rastreabilidade** (acesso: admin/gerente).
4. Abra a aba **Integridade** e anote o que já aparece (divergências antigas existem independente desta entrega).
5. Faça 1 venda, 1 avaria e 1 ajuste de teste e confira nas fichas.

## Decisões de política (validar com o contador)
- **CMP**: venda/perda/ajuste(−) não mudam o CMP; compra recalcula; estoque zerado reinicia a base; devolução ao fornecedor sai pelo custo do lote; estorno de venda volta ao CMP da venda original.
- **Ajuste de inventário positivo** cria um lote próprio `AJUSTE_INVENTARIO` ao **CMP vigente**, marcado `custoEstimado`. Não conta como investimento.
- **Perdas e ajustes(−)** ficam **fora do CMV** (mostrados à parte).
- **Lucro bruto** só considera vendas com lote de origem ("receita custeada"); o restante aparece como "receita sem custeio".
- Frete/desconto/despesas de compra entram no custo do lote (regra que já existia).

## Limitações conhecidas
- **Estoque legado misto** (produto com parte do estoque anterior aos lotes): a venda que ultrapassa o saldo em lote não é custeada e vira pendência. Solução recomendada: lote de saldo inicial com custo informado por você.
- Duplicatas de movimentação geradas pelo comportamento antigo (espelho local + transação) **não são corrigidas** — são apenas acusadas na aba Integridade.
- Só existe cancelamento de venda inteira (não há devolução parcial de cliente).
- CMP de vendas anteriores a esta versão é **reconstruído** do histórico (aparece como "reconstruído").

## Reversão
1. Restaure os 7 arquivos alterados do ZIP original e apague `rastreabilidade.html` e `tests/`.
2. Os movimentos novos (`PERDA`, `AJUSTE_SAIDA`, `ENTRADA_AJUSTE`, lotes `AJUSTE_INVENTARIO`) permanecem como histórico no Firestore (não apague). Com o código antigo, a reconciliação antiga vai acusar divergência nos lotes que tiveram perda/ajuste — esperado.
