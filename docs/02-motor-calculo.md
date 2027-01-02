# 02 — Motor de cálculo

O motor é o conjunto de funções que, dado um tarifário e um carregamento (quantos kWh, onde, quando), te dizem quanto custa. São funções puras: não falam com a BD nem com a rede, por isso é fácil testá-las.

> **Regra deste documento:** explica as regras e diz-te onde vivem os valores. Preços, margens, perdas e resultados de testes não se copiam para aqui, porque mudam e uma cópia desatualizada engana mais do que nenhuma.

## Onde está o quê

| peça | ficheiro |
|---|---|
| Fixos: `quoteFixed(...)` (total + `parts`, a conta linha a linha) e `quoteSlices(...)` (o mesmo, com o carregamento partido no tempo) | `backend/src/engine/quote.js` |
| Indexados: `indexedPrice(...)`, `breakevenOmie(...)`, `lossFor(...)` | `backend/src/engine/indexed.js` |
| Perdas por quarto de hora: `lossAt(...)`, `lossByPeriod(...)` | `backend/src/engine/losses.js` |
| Períodos: `periodForRegion(...)` (instante) e `periodForWall(...)` (hora de relógio) | `backend/src/engine/regions.js` |
| Indexado vs fixo, quarto a quarto: `compareWithFixed`, `tallyWinners` | `backend/src/engine/compare.js` |
| Ler da BD versões, preços e TAR de uma vez (`loadPricing`) e cotar um tarifário (`quoteOne`) | `backend/src/tariffs.js` |
| Preços, K/CGS/perdas/fórmula por tarifário, campanhas | `backend/src/db/seed-data.js` (`TARIFFS`, `SPLITS`, `VERSIONS`, `CAMPAIGN_END`) |
| TAR | `backend/src/db/tar.js` (`TAR`), tabela `tar` |
| Datas, fusos e mudança de hora partilhados | `backend/src/time.js` |
| Resultados congelados (golden) | `backend/test/golden.test.js` |

## Tempo: instantes, relógios e dias

É aqui que mais bugs nascem, por isso vale a pena perceberes bem. Há três coisas diferentes, que não se misturam:

- **Instante** — um momento exato, em UTC (`ts_utc`, ou `at` em ISO terminado em `Z`). É a chave de tudo, porque é a única coisa que nunca se repete.
- **Hora de relógio da região** — o período (vazio ou fora de vazio) lê-se na hora local da **região do carregamento** (`REGIONS[region].tz`). Nunca no fuso do browser nem no do servidor. A hora que o utilizador escreve é também a da região (`frontend/tz.js`).
- **Dia de calendário** — "hoje" é o dia em Portugal, dado por `civilDay()` (`omie/convert.js`). Nunca uses `CURRENT_DATE` da BD nem `new Date().toISOString().slice(0, 10)`: os dois dão o dia em UTC, que entre a meia-noite e a 01:00 de verão em Lisboa ainda é ontem. A versão do tarifário e a TAR escolhem-se pelo dia **do carregamento**, no relógio da região.

**Mudança de hora** (na UE, sempre à 01:00 UTC):

| dia | em Lisboa (e Madeira) | nos Açores |
|---|---|---|
| último domingo de março | 00:59 → **02:00**: a hora **01:00–02:00 não existe** (dia de 23 h, 92 quartos) | 23:59 de sábado → 01:00: a hora 00:00–01:00 não existe |
| último domingo de outubro | 01:59 → **01:00**: a hora **01:00–02:00 acontece duas vezes** (dia de 25 h, 100 quartos) | 00:59 → 00:00: a hora 00:00–01:00 repete-se |

Em Madrid a hora que salta é a 02:00–03:00. Isto conta porque o OMIE organiza os dias pela hora de Madrid ([03](03-omie-ingestao.md)).

Consequência prática: quando precisas de distinguir as duas passagens da hora repetida, usa o instante e não o texto `HH:MM` (é o que fazem os "8 mais baratos" e as faixas do comparador). Os testes destes casos estão em `tz.test.js`, `omie-tz.test.js`, `regions.test.js` e `frontend-smoke.test.js` (`ranges()`). Se mexeres em código de datas, corre-os.

## Regras de período

- **Simples:** sempre `UNICO`.
- **Bi-horário diário** e **semanal:** as horas de cada região estão em `regions.js` (função `core()`), e as fontes em [07](07-ilhas.md). No Continente, o sábado do ciclo semanal tem horas de verão e de inverno, conforme a hora legal (DST). Nas ilhas, conforme o mês (junho a outubro é verão).
- **Feriados:** contam como o dia da semana em que calham. Em aberto ([06](06-roadmap.md)): a regra de feriados para MT no ciclo semanal.

## Perdas

Nos indexados, o OMIE é multiplicado por `(1 + perdas)`. As perdas vêm do ficheiro oficial da E-REDES, `Perfis_Perdas_E-REDES_<ano>` (<https://www.e-redes.pt/pt-pt/perfis-de-perdas-2027>, uma página por ano), convertido por `scripts/etl-perdas.py` em `backend/src/engine/losses-<ano>.json`.

O ficheiro dá um valor por quarto de hora para cada nível de tensão (BT, MT, AT e rede de transporte). As perdas que pagas são em **cascata**, porque a energia desce por todos os níveis até chegar a ti:

```
BT = (1+BT)(1+MT)(1+AT)(1+AT/RNT) − 1
MT =       (1+MT)(1+AT)(1+AT/RNT) − 1
```

Na hora do ficheiro, o rótulo é o **fim** do quarto de hora.

Como se usam:

- `/v1/indexed/quarters`: cada quarto usa as suas perdas.
- `/v1/simulate` com `useSpot`: as perdas do quarto do carregamento.
- `/v1/simulate` sem `useSpot`: a média das perdas dos quartos de cada período, nesse dia (o mesmo conjunto de quartos de onde vem a média do OMIE). Vem na resposta em `lossByPeriod`.
- Para um ano sem ficheiro, usa-se `LOSS_PLACEHOLDER` (`indexed.js`), a média anual da cascata. Num ano novo, corre o ETL e junta o ano a `YEARS` em `losses.js`.

## Fixos

```
// cada parcela arredonda para cima ao cêntimo (como na fatura),
// e o total também, depois do IVA:
base  = ROUNDUP(ativação,2) + ROUNDUP(apoio,2) + ROUNDUP(kWh × preço_final,2) + ROUNDUP(kWh × IEC,2)
total = ROUNDUP(base × IVA_região, 2)          // IVA por região: REGIONS (regions.js)
```

O preço final já traz a TAR, por isso a tabela `tar` **não** se soma nos fixos. Serve para partir a conta em energia + TAR e para os indexados.

**A conta linha a linha (`parts`):** `quoteFixed` devolve as mesmas parcelas arredondadas que entram no total: `energyTar` (kWh × preço final), `iec`, `activation`, `support`, `base` (sem IVA) e `vatEur`. Somam o total ao cêntimo (testado em `engine.test.js`). Quando se conhece a separação energia/TAR do período, `energyTar` aparece também partido em `energy` + `tar`: a TAR arredonda ao cêntimo e a energia fica com o resto, para não se perder nenhum cêntimo. É esta conta que o detalhe de cada tarifário mostra no simulador.

### Carregamentos partidos no tempo (`quoteSlices`)

Um carregamento leva minutos a horas, e pelo caminho pode mudar de período (começa às 21:30 e acaba às 22:45, com o vazio a começar às 22:00), de quarto de hora OMIE, de dia (TAR do dia seguinte) e até de hora legal. O `quoteSlices` recebe o carregamento em fatias `{ at, kWh, preço final }` e cota cada uma no período em que cai:

```
energia+TAR = ROUNDUP( Σ kWh_fatia × preço_final_do_período_da_fatia , 2)
IEC         = ROUNDUP( kWh_total × IEC , 2)
ativação, apoio: uma vez; IVA no fim, como nos fixos
```

Arredonda a soma uma vez, porque a fatura traz uma linha por carregamento, não uma por quarto de hora. O `quoteFixed` é só o `quoteSlices` com uma fatia, por isso dão exatamente o mesmo (e os golden não mudam).

Nos fixos, o `quoteOne` dá a cada fatia o preço da versão em vigor no dia dela na região (uma TAR nova muda à meia-noite o preço de quem a soma à energia, `TAR_ON_TOP` em `seed-data.js`; um preço publicado já com a TAR dentro fica igual até o CEME o mudar). Se o tarifário acabou entretanto, fica o preço do início. Nos indexados, calcula o preço de cada fatia com o OMIE do seu quarto (ou a média do período, se não houver), as perdas desse quarto e a TAR do dia da fatia na região. Os casos de fronteira (vazio ↔ fora, as duas mudanças da hora, o sábado semanal antes e depois da mudança, as ilhas, a meia-noite com TAR nova) estão em `test/profile.test.js`. A API recebe as fatias no `profile` do `/v1/simulate` ([04](04-api-auth.md)).

### Quem cobra pela média do OMIE da sessão (`engine/session.js`)

Cobrar cada kWh ao OMIE do quarto em que entrou (a **curva de carga**) é a conta mais justa, mas não é a de todos os CEME. A LUZiGÁS fatura assim: pega no preço OMIE de **cada hora em que o carro esteve ligado**, do início ao fim da sessão, faz a média simples dessas horas (todas pesam igual, carregue o carro muito ou nada nelas) e aplica esse OMIE, com um só valor de perdas, a todos os kWh:

```
energia = (OMIE_médio + K + CGS) × (1 + perdas_médias) × kWh_total
TAR     = Σ kWh de cada período × TAR desse período   (à parte, como sempre)
```

O preço de uma hora é a média dos seus quatro quartos. Repara no efeito: se carregas ao meio-dia com o OMIE a zero e deixas o carro ligado até de manhã, pagas a média da noite toda. As horas paradas também contam.

Que tarifários cobram assim diz o seed (`billing: 'MEDIA_SESSAO'` em `VERSIONS`). Com um `profile` e `useSpot`, a API calcula o OMIE médio das horas tocadas (`sessionOmie`) e as perdas médias dos mesmos quartos (`sessionLoss`, do perfil da E-REDES). O `quoteOne` desses tarifários dá então o total pela média, e a conta pela curva vai ao lado, em `curve`, para comparar. Se faltar o OMIE de algum quarto dessas horas, fica a curva. Sem profile, o simulador cota um quarto só e mostra um aviso. A sessão da faturação que serviu para confirmar a conta está em `test/session.test.js`.

### O preço final e a separação energia + TAR

O que o CEME publica é, quase sempre, o preço **final** (com a TAR dentro). Quando o CEME publica a energia à parte, guardamos a separação (`SPLITS` no seed). Quando só há o final, **não o partimos**: a diferença seria uma conta nossa, e o CEME pode ter publicado com uma TAR que entretanto mudou.

Nos indexados a separação é sempre exata: a TAR é uma parcela da fórmula.

Alguns CEME publicam só a energia e dizem explicitamente que a TAR, os impostos e as taxas vêm à parte (a Enable é um exemplo). Aí o seed calcula o final como `energia + TAR`, arredondado para cima a 4 casas (`regionFinal`). É a conta que o próprio CEME anuncia, e o `golden.test.js` congela o resultado.

### Taxa de ativação (EGME)

A taxa é a legal do ano, salvo se o CEME cobrar outra. Quem cobra a legal passa sozinho para a do ano seguinte no dia em que ela começa (`versionsOf`, em `db/seed-data.js`). Quem cobra outro valor, ou ainda o de um ano mais antigo, fica com ele até o vermos mudar na app ou numa fatura. Os valores legais estão em `EGME_LEGAL` (`db/egme.js`), uma entrada por ano, e o do dia do carregamento vai em cada resposta como `egme_legal`. Quando o CEME ainda cobra o valor legal de um ano anterior, a API devolve `activation_stale: true` e o cartão mostra um aviso. Um valor próprio acima do legal (taxas do próprio CEME) é legítimo e não é marcado.

Para atualizares estes valores, segue a verificação do seed (`.opencode/commands/ceme-check.md`). Os testes: `poc.test.js` («auditoria EGME») e, no `golden.test.js`, o «cenário regulatório» (quanto custaria se o CEME aplicasse o valor legal).

## Indexados

Duas fórmulas (`indexed.js`), escolhidas por tarifário em `VERSIONS[id].formula` no seed:

```
standard:  preço = (OMIE + K + CGS) × (1 + perdas) + TAR
ynerluz:   preço = (1 + perdas) × (OMIE + K) + CGS + TAR
```

- `OMIE`: em €/kWh (`omie_spot.price_pt_eur_mwh / 1000`).
- `K`, `CGS`: da `tariff_version` (`k_index_eur_mwh`, `cgs_eur_mwh`), que vêm de `VERSIONS` no seed. **Atenção à unidade:** apesar do `_eur_mwh` no nome, os valores estão em **€/kWh** (somam-se diretamente ao OMIE em €/kWh).
- `perdas`: vê «Perdas», acima.
- `TAR`: a da tabela `tar` **para a região do carregamento**, em vigor no dia do carregamento. Se não houver TAR para (região, tensão, período), o tarifário vai para a quarentena em vez de sair um preço sem rede.

### Que OMIE usar (`tariff_version.omie_aggregation`)

| valor | regra |
|---|---|
| `SPLIT_VAZIO_FORA` | o OMIE de cada período é a média desse período **no ciclo do próprio tarifário** (diário ≠ semanal: ao fim de semana as horas são outras) |
| `UNICA` | um só OMIE para os dois períodos |

Todos os indexados do seed são bi-horários e usam `SPLIT_VAZIO_FORA`. Um indexado SIMPLES (preço único) vai para a quarentena: a TAR é bi-horária e ainda não há regra para o juntar num preço só ([06](06-roadmap.md)).

O `POST /v1/simulate` aceita:

- `useSpot: true` — cota os indexados ao OMIE **do quarto de hora de `at`** (e às perdas desse quarto). É o que o CEME cobra de facto. Se esse quarto não existir, usa as médias abaixo. `omieSpot` na resposta diz que quarto foi usado. A web envia-o sempre que o OMIE está em automático.
- `omieCycles: { DIARIO: {vazio, fora}, SEMANAL: {vazio, fora} }` — as médias por ciclo; cada indexado usa o par do seu ciclo.
- `omie` / `omieVazio` / `omieFora` — valores escolhidos à mão, que valem para todos (é o que o slider do comparador manda).

A web tira as médias de `/v1/omie/daily` (`bd_*` = ciclo diário, `bs_*` = semanal), do **último dia completo** (`complete: true`). Depois das ~13:00 o dia de amanhã já aparece, mas sem a última hora de Lisboa ([03](03-omie-ingestao.md)).

### Nas ilhas

O mercado ibérico não chega às ilhas. Mesmo assim, o motor calcula os indexados com o OMIE do Continente e marca-os com o aviso `OMIE_CONT_REF` ([07](07-ilhas.md)).

## Resultados congelados (golden)

`backend/test/golden.test.js` congela os totais de um conjunto de fixos (a 40 kWh, num instante fixo, no Continente). Passa pelo seed e pelo motor **reais**, por isso apanha erros no motor e alterações acidentais nos dados. Os valores estão **só** no teste.

Blocos do teste:

- **âncoras dos fixos** — comparação exata ao cêntimo;
- **cenário regulatório** — quanto daria cada CEME com taxa de ativação acima do legal se aplicasse o legal;
- **o motor arredonda como a fatura** — um caso de ponta a ponta e a prova de que o arredondamento é por parcela;
- **cobertura do seed** — as contagens de CEME e tarifários (apanha um tarifário que desapareça) e os preços com no máximo 4 casas decimais.

Uma âncora só muda quando muda um preço publicado, e re-congela-se **correndo o motor**, nunca à mão. O procedimento está em `.opencode/commands/ceme-check.md` e no ficheiro que ele indica.

**Os indexados não estão nas âncoras** porque dependem do OMIE do dia. São testados com OMIE fixo em `indexed.test.js` e `formula.test.js` (que também garante que a cópia da fórmula no frontend dá o mesmo que o motor).
