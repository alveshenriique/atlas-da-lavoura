# Decisões de engenharia

Este documento registra as decisões técnicas do pipeline do Atlas da Lavoura, cada uma com as alternativas descartadas e o motivo, para que possam ser defendidas e revistas. O critério para uma decisão entrar aqui é ser algo que uma pessoa técnica questionaria (arquitetura, carga, CI, portabilidade, desempenho, identidade visual). O lado analítico (como os números são calculados) está em [METODOLOGIA.md](METODOLOGIA.md) e a auditoria (validação externa, sensibilidade e correções) em [VALIDACAO.md](VALIDACAO.md).

## Índice

- [Stack do MVP](#stack-do-mvp)
- [Reingestão dos anos mais recentes da PAM](#reingestão-dos-anos-mais-recentes-da-pam)
- [Localidades como snapshot da malha atual](#localidades-como-snapshot-da-malha-atual)
- [Carga da camada raw no Postgres](#carga-da-camada-raw-no-postgres)
- [CI com amostra dos dados](#ci-com-amostra-dos-dados)
- [Estratégia de testes](#estratégia-de-testes)
- [Clima: BR-DWGD agregado por município](#clima-br-dwgd-agregado-por-município)
- [SQL portável no dbt: um código para Postgres e BigQuery](#sql-portável-no-dbt-um-código-para-postgres-e-bigquery)
- [Nested loop desligado no modelo de janelas climáticas](#nested-loop-desligado-no-modelo-de-janelas-climáticas)
- [Identidade visual](#identidade-visual)
- [BigQuery em produção: sandbox e arquitetura enxuta](#bigquery-em-produção-sandbox-e-arquitetura-enxuta)
- [Operação do BigQuery: recarga e consumo de cota](#operação-do-bigquery-recarga-e-consumo-de-cota)
- [Camada de servir dados: arquivos estáticos para o site](#camada-de-servir-dados-arquivos-estáticos-para-o-site)
- [Gramática de layout](#gramática-de-layout-fase-12)

## Stack do MVP

A ingestão é feita em Python 3.12, com ambiente e dependências gerenciados pelo uv. Os dados brutos das APIs são salvos primeiro em arquivos Parquet (camada raw) e só depois carregados em um PostgreSQL local, rodando em Docker, que funciona como warehouse de desenvolvimento. As transformações até o modelo dimensional ficam no dbt-core. A camada raw em arquivo permite reprocessar e auditar os dados sem chamar as APIs de novo, e deixa a carga idempotente. O Parquet foi escolhido por preservar os tipos e ocupar pouco espaço.

Alternativas descartadas. DuckDB é mais simples, mas o PostgreSQL tem conexão nativa com o Power BI e fica mais próximo de um warehouse real, o que facilita a migração futura para cloud. pip e Poetry perderam para o uv, que reúne lockfile, gestão da versão do Python e muito mais velocidade numa única ferramenta. Gravar com pandas direto no banco, sem camada raw, acoplaria extração e carga e obrigaria a baixar tudo de novo das APIs a cada erro ou mudança de schema. CSV foi descartado por não preservar tipos. SQL avulso no lugar do dbt perderia a linhagem, os testes de dados e a documentação que o dbt já oferece.

## Reingestão dos anos mais recentes da PAM

A ingestão da PAM é idempotente: cada combinação de cultura e ano vira uma partição Parquet, e partições já existentes são puladas. A exceção são os 2 anos mais recentes disponíveis, que são sempre baixados de novo e sobrescritos. O IBGE revisa os dados da PAM depois da primeira divulgação, então pular esses anos congelaria números preliminares. O "ano mais recente" vem da API de metadados do IBGE a cada execução, e não de um valor fixo no código. Existe também a opção `--force`, que baixa tudo de novo.

Alternativas descartadas. Pular toda partição existente deixaria a camada raw desatualizada sem nenhum aviso. Baixar tudo a cada execução garante dados atualizados, mas custa 184 requisições (de 30 a 60 minutos) para mudar, na prática, só os anos recentes. Comparar hashes do conteúdo exigiria baixar os dados de qualquer forma, então não economizaria requisições.

## Localidades como snapshot da malha atual

A lista de municípios, com UF, região, mesorregião/microrregião e região intermediária/imediata, é baixada da API de Localidades do IBGE como uma foto da malha territorial atual. Cada execução substitui a anterior, sem guardar versões. Isso funciona porque a PAM também publica toda a série histórica na malha atual (municípios criados depois aparecem como "..." nos anos anteriores), então os dois lados do cruzamento usam a mesma referência territorial.

Alternativas descartadas. Guardar um histórico da malha (dimensão de mudança lenta, tipo 2) só teria valor se os fatos viessem em malhas diferentes a cada ano, o que não acontece aqui. O custo é que, se o IBGE redesenhar uma divisão regional, a mudança vale retroativamente para toda a série. Para acompanhar a evolução da malha seria preciso ingerir as tabelas de alterações territoriais do IBGE, o que foge do escopo do MVP.

## Carga da camada raw no Postgres

Cada arquivo Parquet é carregado no schema `raw` com `COPY`, numa transação própria. Na PAM, a transação apaga as linhas daquela partição (cultura e ano) e copia o arquivo. Em Localidades e IPCA, a tabela é esvaziada e recarregada. Se a carga falhar no meio, a transação é desfeita e o banco continua com a versão anterior completa. Para não recarregar 5 milhões de linhas a cada execução, o `_ingested_at` de cada arquivo é comparado com o que já está no banco, e só os arquivos reingeridos desde a última carga são recarregados; `--force` recarrega tudo. Linhas de arquivos que não existem mais no disco geram um aviso na carga e só são apagadas com `--prune`, para que um arquivo removido por engano não apague dados do banco em silêncio. As tabelas raw não têm índices, chaves nem tipagem: isso é papel do dbt.

Alternativas descartadas. `pandas.to_sql` e inserts linha a linha são uma ou duas ordens de grandeza mais lentos que `COPY` e, no caso do pandas, trariam uma dependência só para isso. Um índice em `_source_file` aceleraria o `DELETE` por partição, mas a raw deve ficar sem índices, e com a carga pulando arquivos inalterados o `DELETE` só roda nas poucas partições que mudaram. Comparar hashes do conteúdo seria mais preciso do que comparar `_ingested_at`, mas exigiria ler cada arquivo inteiro a cada execução, e o `_ingested_at` já muda exatamente quando a ingestão regrava um arquivo.

## CI com amostra dos dados

O CI (GitHub Actions) roda em pull requests e em push na `main`, em dois jobs. O primeiro roda o ruff e o pytest. O segundo sobe um PostgreSQL descartável como service container, carrega uma amostra da camada raw com o carregador real (`load-raw`) e roda o `dbt build` completo, com todos os modelos e testes. A amostra fica versionada em `tests/fixtures/raw/`, no mesmo formato de `data/raw/`, e é regerada a partir dos dados reais por `scripts/make_ci_sample.py`. Ela tem a PAM completa (todas as culturas e anos) de 7 municípios escolhidos para cobrir os casos que os modelos precisam tratar: Sorriso-MT, Patrocínio-MG (arábica e bienalidade), Boa Esperança do Norte-MT (sem microrregião, dado só em 2025), Areias-SP (um dos rendimentos de 1998 publicados como "-"), Cascavel-PR, Luís Eduardo Magalhães-BA (desmembrado em 2000) e Cacoal-RO (café canephora). Localidades e IPCA vão completos, porque são pequenos.

Todos os testes do dbt rodam no CI sem exceção, porque foram escritos como invariantes (regras que valem para qualquer subconjunto dos dados): unicidade do grão, relações entre fato e dimensões, a decomposição que fecha, participações que somam 100%, arábica mais canephora igual ao total. Nenhum teste compara com um total nacional publicado, que só valeria com os dados completos. O teste de rendimento com severidade `warn` aparece no CI com 1 caso (Areias-SP em 1998), o que também confirma que o caminho de aviso continua funcionando. Os números da amostra (participações, concentração) não têm significado analítico: o CI verifica que o pipeline funciona e que as regras se mantêm, não os resultados.

As actions do workflow são fixadas pelo SHA do commit da release, com a versão num comentário ao lado (por exemplo, `actions/checkout@3d3c42e… # v7.0.1`), e não por uma tag como `v7`. Tags no Git podem ser movidas para outro commit, de propósito ou por um ataque à conta de quem mantém a action; um SHA não pode. Assim, o código que roda no CI é exatamente o que foi revisado, e uma atualização de versão é sempre uma mudança explícita no workflow. As versões e os SHAs foram conferidos nas tags publicadas de cada repositório. Isso também evita um problema real: nem toda action publica uma tag de versão major (o `astral-sh/setup-uv` só publica tags completas, como `v10.2.0`). Para que os SHAs não fiquem velhos, o Dependabot (`.github/dependabot.yml`) verifica as actions toda semana e abre um PR que atualiza o SHA e o comentário de versão juntos, passando pelo CI antes do merge.

Todo job dos três workflows (`ci.yml`, `docs.yml` e `site.yml`) tem `timeout-minutes`, porque o padrão do GitHub é 360 minutos e um passo travado só apareceria horas depois. O teto de cada job fica em cerca de três vezes a sua execução mais lenta recente, com mínimo de 5 minutos, e os passos que dependem de rede (`uv sync`, `npm ci`, `dbt deps`, os downloads e as actions do Pages) têm limites menores. A restauração dos caches desiste de um segmento travado em 2 minutos (`SEGMENT_DOWNLOAD_TIMEOUT_MINS`, em vez dos 10 do padrão) e segue sem cache. O deploy do Pages usa o timeout da própria action, de 6 minutos, abaixo do teto do job: assim a publicação é cancelada de forma limpa, em vez de o job ser morto no meio da consulta ao status.
**CI com a amostra.** Com clima de 2023 a 2025 para 7 municípios, só as colheitas de 2024 e 2025 têm janelas completas; a de 2023 fica com cobertura parcial e indicadores nulos, o que exercita a regra de completude. A normal de 1991–2020 não existe na amostra, então os z-scores ficam nulos e `is_normal_available` é falso; a tendência de rendimento existe, porque a PAM da amostra é completa. Todos os testes são invariantes condicionados a essas flags, e os de eventos conhecidos passam vazios. Nenhum modelo ou teste fica fora do CI.
Alternativas descartadas. Baixar os dados reais das APIs a cada execução do CI deixaria o build lento (cerca de 25 minutos só para a PAM) e dependente da disponibilidade do IBGE e do BCB. Criar dados sintéticos à mão testaria só os casos imaginados, enquanto a amostra real traz as esquisitices da fonte. Pular os testes que "precisam de dados completos" não foi necessário, porque nenhum precisa.

## Estratégia de testes

Um teste existe para pegar um erro que ninguém veria a tempo. O critério vale para o pipeline e para o site, e é o mesmo desde a primeira fase.

O que vira teste:

1. **Correção dos dados:** tudo que, se quebrar, mostra um número ou uma informação errada sem que ninguém perceba. Exemplos: somas que fecham, a quebra do café em 2002, "sem dado" nunca como zero, a procedência de cada número do site, o ranking na ordem dos valores.
2. **Contratos entre partes do sistema:** o formato dos arquivos (JSON Schema), a versão do pacote e o sha256 do ponteiro, os cabeçalhos de segurança e de cache, e as cores e fontes que o site lê da identidade visual.
3. **Limites de qualidade:** acessibilidade (axe, WCAG 2.x A e AA), desempenho (Lighthouse) e o orçamento de tamanho de cada página.
4. **Regressão:** todo erro corrigido ganha um teste que falha se ele voltar.

O que não vira teste: escolhas de design e de texto, e a posição exata dos elementos, a não ser quando a posição tem propósito de produto (o rótulo de uma barra junto da própria barra, o lado do zero de uma barra divergente). Isso é garantido por revisão visual, com prints antes e depois de cada mudança. Um teste de design congelaria escolhas que devem poder mudar e falharia por motivos que não são erros. Pelo mesmo motivo, a comparação de prints pixel a pixel foi descartada: ela quebra com qualquer mudança de fonte ou de suavização e não diz se a diferença é um erro.

## Clima: BR-DWGD agregado por município

Os dados climáticos vêm do **BR-DWGD** (Brazilian Daily Weather Gridded Data), **versão v3.2.4** (grafada `v_3.2.4` nos nomes dos arquivos da fonte, e assim registrada na coluna `_source_version` dos Parquet), uma grade diária de 0,1° × 0,1° (cerca de 11 km) interpolada a partir de estações meteorológicas e pluviômetros de todo o país. São usadas quatro variáveis: chuva, temperatura máxima, temperatura mínima e evapotranspiração de referência (ETo), de 1980 a 2025. A página e o repositório do autor pedem a citação abaixo e não declaram uma licença; o catálogo comunitário do Google Earth Engine lista os dados sob CC BY 4.0.

> Xavier, A. C., Scanlon, B. R., King, C. W., & Alves, A. I. (2022). New improved Brazilian daily weather gridded data (1961–2020). *International Journal of Climatology*, 42(16), 8390–8404. https://doi.org/10.1002/joc.7731

Cada município recebe a média das células cujo centro cai dentro do seu polígono, pela malha municipal do IBGE (qualidade máxima). Quando nenhum centro cai dentro, o que acontece com municípios pequenos, usa-se a célula que contém o ponto representativo do polígono (um ponto que sempre fica dentro dele). Se essa célula não tem dado, porque cai no mar, usa-se a célula com dado mais próxima, até 0,2°; mais longe que isso, o município fica sem dado. Na malha atual, 5.304 municípios usam células internas, 259 o ponto representativo, 7 municípios litorâneos a célula vizinha e 1 fica sem dado (Fernando de Noronha, fora da grade). O método de cada município fica registrado em `raw.brdwgd_municipality_cells`. Os arquivos NetCDF não são baixados inteiros: o índice dos zips no Google Drive é lido com requisições HTTP Range, e só as quatro variáveis usadas são extraídas (8,5 GB baixados em vez de 9,9 GB).

Para a ingestão ser reprodutível, o SHA-256 de cada um dos 12 arquivos NetCDF usados fica versionado em `checksums/brdwgd_v3.2.4.sha256`, no formato do `sha256sum`. Cada arquivo é conferido contra esse manifesto ao ser baixado (antes de receber o nome final) e antes de ser lido pela agregação; se algum hash não bater, ou se aparecer um arquivo que não está no manifesto, a ingestão falha. Assim, uma republicação silenciosa da grade pelo autor não entra nos dados sem ser notada, e adotar uma versão nova é uma mudança explícita: novo manifesto e nova versão.

**Download manual, se a leitura parcial do zip parar de funcionar.** O download automático depende de o Google Drive aceitar requisições HTTP Range no link direto dos zips. Se isso mudar:

1. Baixe pelo navegador, na [pasta oficial do BR-DWGD no Google Drive](https://drive.google.com/drive/folders/11-qnvwojirAtaQxSE03N0_SUrbcsz44N), os arquivos `pr_Tmax_Tmin_NetCDF_Files.zip` (7,7 GB) e `ETo_u2_RH_Rs_NetCDF_Files.zip` (2,2 GB). A [página do autor](https://sites.google.com/site/alexandrecandidoxavierufes/brazilian-daily-weather-gridded-data) também aponta uma cópia dos NetCDF sem compressão no Dropbox e no Google Earth Engine.
2. Extraia só os 12 arquivos listados em `checksums/brdwgd_v3.2.4.sha256` (variáveis `pr`, `Tmax`, `Tmin` e `ETo`, três períodos cada) para `data/external/brdwgd/`. Por exemplo: `unzip -j pr_Tmax_Tmin_NetCDF_Files.zip 'pr_*' 'Tmax_*' 'Tmin_*' -d data/external/brdwgd/` e `unzip -j ETo_u2_RH_Rs_NetCDF_Files.zip 'ETo_*' -d data/external/brdwgd/`.
3. Confira os hashes: `(cd data/external/brdwgd && sha256sum -c ../../../checksums/brdwgd_v3.2.4.sha256)`.
4. Rode a agregação sem baixar: `uv run ingest-brdwgd --skip-download`. Os hashes são conferidos de novo antes da leitura.

A tabela município × dia (93,6 milhões de linhas) é uma exceção à regra de manter a camada raw em texto: suas colunas são tipadas (inteiro, data e real) no Parquet e no Postgres. Ela não é uma cópia do que a fonte entregou, e sim o resultado de uma agregação espacial feita pelo projeto, então não há um "texto original" a preservar, e guardar números como texto multiplicaria o tamanho sem ganho de auditoria. No Postgres, a tabela usa particionamento nativo por ano (uma partição por arquivo anual). Recarregar um ano é um `TRUNCATE` da partição seguido de `COPY`, numa transação, e leva cerca de 4 segundos, contra minutos de um `DELETE` numa tabela desse tamanho. Os metadados de carga (`_ingested_at`, arquivo de origem, horário da carga) ficam uma vez por arquivo na tabela de controle `raw._load_manifest`, em vez de repetidos em cada linha, o que economizaria vários gigabytes.

Alternativas descartadas. As estações do INMET dão o dado medido, sem interpolação, mas são esparsas justamente onde a produção se concentra (51 estações automáticas operantes para o Mato Grosso, com 29% da soja), começam em 2000 e mudam de formato em 2019. O ERA5-Land tem a mesma resolução, mas é uma reanálise de modelo, com viés conhecido de chuva nos trópicos, e exige conta no Copernicus. O NASA POWER tem uma API simples, mas uma célula de 0,5° × 0,625° (cerca de 55 × 70 km) é grossa demais para municípios. A média ponderada pela área de interseção de cada célula com o polígono seria um pouco mais precisa que "centro dentro do polígono", mas exigiria bibliotecas geoespaciais pesadas (GDAL), com ganho pequeno numa grade de 0,1°.

As limitações da grade interpolada para a análise (suavização de extremos, densidade variável de estações, média por município) estão em [METODOLOGIA.md](METODOLOGIA.md#limitações-dos-dados-climáticos-em-grade).

## SQL portável no dbt: um código para Postgres e BigQuery

A partir da fase 10 o projeto roda em dois warehouses: o PostgreSQL local continua como ambiente de desenvolvimento e de CI, e o BigQuery passa a ser a produção. Os modelos do dbt são um só código para os dois, escrito no SQL que os dois dialetos compartilham mais as macros cross-database do próprio dbt (`type_int`, `type_string`, `bool_or`, `except`, `datediff`, `last_day`, `date_trunc`; `generate_series` do dbt_utils) e quatro macros próprias em `dbt/macros/cross_database.sql`, que escolhem a forma certa pelo adapter (`adapter.dispatch`): `source_column` (nome de coluna da raw: entre aspas no Postgres, onde os nomes das APIs são case-sensitive e têm hífen; no BigQuery, que não aceita hífen, o hífen vira `_`, o mesmo rename que o carregador fará), `regex_match` (`~` ou `REGEXP_CONTAINS`), `parse_date` (`to_date` ou `PARSE_DATE`, com formato em notação `%d/%m/%Y`) e `date_from_parts` (`make_date` ou `DATE(ano, mês, dia)`; a macro `dbt.date()` só aceita literais).

As trocas foram mecânicas, mas algumas merecem registro. `filter (where ...)` virou `case when` dentro das agregações, que é equivalente e universal. A inclinação da tendência de rendimento deixou de usar `regr_slope`/`regr_intercept` (que o BigQuery não tem) e passou a `covar_pop(ln y, ano) ÷ var_pop(ano)`, com a reta avaliada em torno das médias; é a mesma reta, com diferença apenas no último dígito de ponto flutuante. `generate_series(a, b)` com limites vindos de uma consulta virou o `generate_series(n)` do dbt_utils (uma série fixa de números, montada por `union all` e `cross join`) recortada pelos limites, com cast de volta para inteiro, porque a série do dbt_utils sai como ponto flutuante. Os dias de cada mês, antes `make_date(...) + interval '1 month - 1 day'`, agora são `extract(day from last_day(...))`. A técnica de gaps-and-islands, que subtraía um número de uma data, passou a subtrair de um número de dias desde 1970-01-01, para não depender de aritmética de datas. `unnest(array[...])` virou `union all` de literais gerado pelo Jinja. `%` virou `mod()` e a divisão inteira `ano / 10 * 10` virou `div(ano, 10) * 10`, porque no BigQuery `/` entre inteiros devolve ponto flutuante. O `pre_hook` que aumenta o `work_mem` do Postgres só é emitido quando `target.type` é `postgres`. Os casts para numérico usam `numeric` literal, e não `dbt.type_numeric()`, porque no Postgres essa macro vira `numeric(28,6)`, o que mudaria a escala das divisões e, com ela, os últimos dígitos de rendimentos e participações; `numeric` sem precisão existe nos dois dialetos. Os `+column_types` dos seeds (`integer`, `numeric`) também são aceitos pelos dois.

**Validação do porte.** Antes de mudar qualquer modelo, as 18 tabelas dos schemas `marts`, `intermediate` e `staging` foram copiadas para um schema de referência; depois do `dbt build` completo com o SQL portável, cada tabela foi comparada com a cópia linha a linha, nos dois sentidos (`except all`), pelo script `scripts/compare_dbt_baseline.sql`. Treze tabelas são idênticas byte a byte, entre elas o fato de produção (925.986 linhas), o pivô da PAM (1.023.776), os indicadores de janela (350.280) e todos os agregados de produção. As outras cinco (`int_climate__window_normals`, `fct_crop_climate`, `int_yield__territory_trend`, `agg_climate_yield_association` e o seu `_summary`) têm as mesmas linhas no mesmo grão, nenhuma diferença em colunas inteiras, de texto ou booleanas (as classes de estresse não mudam), e diferenças só no último dígito de ponto flutuante: no máximo 1e-14 relativo nas normais e nos z-scores, e 1e-9 na anomalia de rendimento, que é uma razão próxima de zero. Duas causas, ambas esperadas: médias e desvios de `double precision` dependem da ordem física das linhas, que mudou com o plano de execução, e a inclinação da tendência passou de `regr_slope` para `covar_pop ÷ var_pop`. O projeto também foi compilado para o BigQuery sem conta nenhuma, com o adapter instalado de forma temporária e uma chave de service account falsa gerada localmente: isso confere que as macros renderizam SQL do dialeto certo, não que o BigQuery o aceita. A execução real no BigQuery veio na fase 10b (ver [BigQuery em produção](#bigquery-em-produção-sandbox-e-arquitetura-enxuta)), e achou um erro de dialeto e uma diferença de precisão que a compilação não pega.

Alternativas descartadas. Manter dois conjuntos de SQL (um por warehouse, com `{% if target.type == ... %}` em cada modelo) duplicaria regras e testes e deixaria os dois divergirem com o tempo. Ficar só no Postgres e levar o próprio Postgres para a cloud (Cloud SQL, AlloyDB) evitaria o porte, mas esses serviços não têm camada gratuita permanente e o objetivo da fase é justamente operar um warehouse colunar. Transpilar o SQL no build com uma ferramenta como o sqlglot esconderia as diferenças de dialeto de quem lê o código e acrescentaria uma dependência no caminho crítico do build.

## Nested loop desligado no modelo de janelas climáticas

O modelo `int_climate__window_indicators` tem, no Postgres, um segundo `pre_hook` além do `work_mem`: `set enable_nestloop = off`, válido só para a sessão daquele `CREATE TABLE`. A causa raiz é uma estimativa de cardinalidade errada: o planejador não tem estatísticas sobre a CTE `assigned` (cada dia de cada município produtor atribuído às janelas que contêm o seu mês) e estima o cruzamento `producing × calendar` em 87 linhas, quando são 40.320; a CTE inteira é estimada em 22 mil linhas, contra 55 milhões reais, e o resultado final em 1 linha, contra 350 mil. Com estimativas assim, o último join do modelo (as duas agregações da CTE, a dos indicadores e a do maior veranico) parece caber num nested loop, que varre uma tabela hash de 350 mil entradas uma vez por linha externa: mais de uma hora, contra cerca de 4 minutos com o hash join. O plano com hash join era o escolhido até o porte da fase 10a; a troca de `generate_series` pela série do dbt_utils mudou a estimativa de uma CTE pequena em 0,07% do custo total e bastou para o planejador mudar de ideia.

O ajuste de sessão contorna o sintoma: com nested loops desligados, o planejador volta aos hash joins em todos os joins do modelo, e os nested loops só ficam onde são a única opção (a série de números e o `cross join` com a CTE de uma linha). Ele não corrige a estimativa, que continua errada, e por isso é restrito a este modelo e a este banco, com o motivo em comentário no próprio modelo. Não é uma prática geral: desligar o nested loop num banco inteiro, ou por hábito, troca um plano ruim aqui por planos ruins em consultas pequenas, onde o nested loop é o certo. As alternativas seriam reescrever o modelo sem o join (união das duas agregações e `group by`), que não protegeria o join seguinte, ou criar estatísticas estendidas, que o Postgres não tem para junções entre tabelas.

## Identidade visual

**Base.** As cores dos dados seguem o guia visual do IPCC para o AR6 ([IPCC AR6 WGI Visual Style Guide, 2022](https://www.ipcc.ch/site/assets/uploads/2022/09/IPCC_AR6_WGI_VisualStyleGuide_2022.pdf)) e as escalas oficiais publicadas pelo próprio grupo de trabalho no repositório [IPCC-WG1/colormaps](https://github.com/IPCC-WG1/colormaps). O guia associa tons marrom-amarelados à seca, o azul à água e ao frio e o vermelho ao calor (página 10 do PDF). Ele também pede escalas divergentes de dois matizes com o centro claro e desaconselha usar azul com roxo ou verde com vermelho quando um gráfico tem mais de uma escala (página 12). Para chuva e balanço hídrico, indica a escala divergente `prec_div`, do marrom ao verde-azulado; para temperatura, a `temp_div`, do azul ao vermelho, as duas do ColorBrewer (página 13). A seca é a cor principal do projeto. O repositório do IPCC não declara licença; as duas escalas são de Brewer, Harrower e Penn State (2002), creditados no guia, e o projeto usa os valores de cor com essa atribuição.

**Paleta.** Cada papel tem uma variante para o fundo claro do GitHub (#ffffff) e outra para o escuro (#0d1117), sempre tiradas da mesma escala oficial: um dos 11 passos discretos ou uma posição da escala contínua de 256 tons (índice 0 a 255 nos arquivos `prec_div.txt` e `temp_div.txt`).

| Papel | Claro | Contraste | Escuro | Contraste | Origem |
|---|---|---|---|---|---|
| Seco (cor principal) | `#895819` | 6,05:1 | `#a36c22` | 4,26:1 | `prec_div`, passo 2 de 11 (contínua 26) e contínua 38 |
| Úmido | `#1a695f` | 6,50:1 | `#7cbab5` | 8,60:1 | `prec_div`, passo 10 de 11 (contínua 229) e contínua 176 |
| Quente | `#67001f` | 13,15:1 | `#de8475` | 6,91:1 | `temp_div`, passo 11 de 11 (contínua 255) e contínua 186 |
| Frio (geada) | `#4393c3` | 3,39:1 | `#3379aa` | 4,02:1 | `temp_div`, passo 3 de 11 (contínua 51) e contínua 38 |
| Neutro (anos normais) | `#9a9184` | 3,11:1 | `#6e675d` | 3,39:1 | cinza quente do projeto |
| Texto | `#1f1b16` | 17,12:1 | `#f2eee8` | 16,37:1 | quase preto e quase branco quentes |
| Texto secundário | `#4d473f` | 9,18:1 | `#cec7bc` | 11,28:1 | eixos e legendas |
| Texto discreto | `#6b6359` | 5,91:1 | `#a39b8f` | 6,89:1 | rodapé, fontes e linha do zero |

![Amostra da paleta nos dois temas, com o nome, o hex, o contraste e a aparência de cada cor na deuteranopia, na protanopia e na tritanopia](img/identity_palette.png)

**Como as variantes foram escolhidas.** A primeira tentativa, com os passos mais saturados das escalas de 11 tons nos dois temas, passava nos pares exigidos, mas falhava em três outros: úmido e frio ficavam quase iguais na tritanopia (distância 2,0), úmido e neutro na protanopia (4,3), e seco e quente na deuteranopia do tema escuro (6,8). Seca e calor são classes do mesmo mart e podem aparecer juntas num gráfico do dashboard, então a escolha final saiu de uma busca exaustiva ao longo das escalas oficiais. Entre as combinações com pelo menos 3:1 de contraste no fundo, ficou a que maximiza a menor distância entre todos os pares de cores de dados, com e sem simulação; no escuro, entre as que passam em todos os pares, a que mais separa seco de neutro, o par do gráfico principal. O seco e o quente se diferenciam pelo eixo vermelho-verde, justamente o que a protanopia e a deuteranopia perdem, então só a claridade os separa. Por isso o quente do tema claro é o extremo da escala (#67001f, bem mais escuro que o seco) e o do escuro é um salmão claro (#de8475). O neutro é um cinza quente próprio, porque o centro das escalas do IPCC é quase branco: é o tom mais discreto que ainda tem 3:1 de contraste.

**Sem cor de destaque.** Uma versão anterior tinha um roxo para os títulos, escolhido por ficar longe das cores de dados. Ele foi descartado: era a única cor sem função no contexto do projeto e destoava da paleta terrosa. A paleta fica restrita a cores com função, as que codificam uma classe climática e as de texto. O título usa a cor principal do texto de cada tema, e o destaque visual fica só com os dados (o marrom da seca) e com o peso da fonte (o 73% em negrito no subtítulo).

**Validação.** O contraste segue a fórmula de luminância relativa do WCAG 2.x: 4,5:1 para texto, 3:1 para as cores de dados (critério 1.4.11, objetos gráficos). A grade é decorativa e fica de fora. O daltonismo é simulado com a biblioteca daltonlens (0.1.5), usando o modelo de Viénot (1999) para protanopia e deuteranopia e o de Brettel (1997) para tritanopia, com severidade total, como a própria biblioteca recomenda. A distância entre duas cores é medida em CAM02-UCS com a colorspacious (1.1.2), um espaço feito para que distâncias iguais pareçam diferenças iguais. O limiar do projeto é de 15 unidades, com visão normal e em cada simulação, para todos os pares de cores de dados. Diferenças de poucas unidades já se percebem lado a lado em áreas grandes, e a folga é para marcas pequenas, como os pontos de 2 a 3 px do gráfico do README. Os pares exigidos ficaram assim: seco contra neutro com 23,0 no tema claro e 16,9 no escuro; quente contra frio com 48,2 e 30,3. O pior par de todos é seco contra quente no tema escuro, com 15,8 na tritanopia. O script `scripts/check_visual_identity.py` refaz todas as medidas, falha se algum limite for violado e gera a amostra acima e a simulação do gráfico do README (`docs/img/identity_cvd_chart.png`); um teste do pytest roda a mesma verificação no CI. A simulação é um modelo de dicromacia completa, e cada pessoa tem um grau próprio, por isso a regra de uso abaixo de nunca depender só da cor.

**Tipografia.** A fonte é a [IBM Plex Sans](https://github.com/IBM/plex) (IBM, versão 3.005, licença SIL Open Font License 1.1), nos arquivos estáticos regular e negrito publicados pela própria IBM no repositório oficial. A escolha saiu da comparação de três fontes abertas, todas em versões estáticas (um arquivo por peso) obtidas nos repositórios dos autores: Source Sans 3 (Adobe, `adobe-fonts/source-sans`), IBM Plex Sans (`IBM/plex`) e Inter (`rsms/inter`). As três têm todos os caracteres usados nos gráficos (acentos do português, sinal de menos, ≤, ×, ° e travessão), o zero sem traço, e o matplotlib seleciona corretamente o arquivo negrito de cada uma quando os dois pesos são registrados. A Plex é a que melhor separa os caracteres que se confundem em tamanho pequeno: o I maiúsculo tem barras em cima e embaixo e o l minúsculo tem cauda, enquanto na Inter o I e o l são idênticos. Ela também tem altura do x de 0,516 em, contra 0,486 na Source Sans 3, então o texto pequeno fica maior na mesma medida em pontos. A Inter tem a maior altura do x (0,546 em), mas é a mais larga e repete a ambiguidade do I e do l. Os arquivos ficam versionados em `src/atlas_da_lavoura/viz/fonts/`, com a licença, e são registrados no matplotlib quando o gráfico é gerado, então ele sai igual em qualquer máquina e no CI, sem instalar fonte no sistema. Alternativas descartadas: a Atkinson Hyperlegible (Braille Institute), usada numa primeira versão, distingue bem os caracteres, mas o zero com traço interno deixava anos e percentuais com aparência de defeito ("2ØØ5", "−2Ø"); Arial e Frutiger, recomendadas pelo IPCC, são proprietárias; as versões variáveis das três candidatas, as únicas no Google Fonts, não servem porque o matplotlib usa só a instância padrão e não seleciona o negrito; a DejaVu Sans, padrão do matplotlib, é larga e não distingue I de l.

**Fundos do site (fase 12).** Os gráficos do README continuam sobre os fundos do GitHub (#ffffff e #0d1117). O site usa um branco quente, `#fcfbf9`, tirado do rascunho aprovado, e uma faixa de destaque com fundo próprio, `#efebe2`, para a busca de município. No tema escuro, o fundo é um quase preto quente, `#13110e`, com luminância próxima da do `#0d1117`, para as variantes escuras das cores manterem o contraste já validado; a faixa escura é `#1f1b16`. Os dois fundos entram em `identity.py` (`SITE_BACKGROUND` e `BAND`) e no checker: o texto precisa de 4,5:1 sobre os dois, e os dados e o extremo forte da rampa do mapa, de 3:1 sobre o fundo da página. No claro, o par mais justo é o cinza neutro das barras sobre o branco quente, com 3,01:1, e no texto o "texto discreto" sobre a faixa, com 4,97:1. No escuro, o mais justo é o marrom da seca sobre o fundo, com 4,24:1; esse marrom só aparece em marcas gráficas e no número grande, nunca em texto pequeno. Um teste confirma que o checker acusa uma faixa sem contraste. Alternativa descartada: manter o branco puro, que era a referência do GitHub, não a do produto.

**Três vozes da mesma família (fase 12).** O site usa três famílias da IBM Plex, cada uma com uma função:
- a Plex Serif, no peso Regular, nos títulos e no parágrafo de abertura, que faz parte da manchete;
- a Plex Sans no texto corrido e na interface;
- a Plex Mono nos números, rótulos e metadados (faixa superior, eixos, números de apoio, tabelas e números no meio das frases).

A única exceção é o número de destaque da página (o 73% da Análise), em Plex Sans Bold, mais pesado que qualquer peso da Mono, como no rascunho aprovado. A identidade declara essa exceção em `DISPLAY_NUMBER`. No Explorar, o número do painel usa um recorte da Sans Bold só com os caracteres dos números (ver "Produto web: página Explorar, parte B"). As três famílias são da mesma superfamília e foram desenhadas juntas, então combinam sem disputar atenção, e a separação deixa claro o que é manchete, o que é texto e o que é dado. Os arquivos vêm dos releases oficiais da IBM (`@ibm/plex-serif@2.0.0`, fonte 3.006, e `@ibm/plex-mono@2.5.0`, fonte 2.005, com a mesma licença OFL da Sans) e entram só nos pesos usados: Serif Regular, Mono Regular e Mono SemiBold, além da Sans Regular e Bold. No repositório ficam os TTF, para o matplotlib, e no site os subsets Latin1 em woff2 (23, 18 e 18 KB). A Serif começou em SemiBold e passou para a Regular na comparação com o rascunho aprovado, em que os títulos são leves e grandes; continua sendo um peso só. A validação da Plex Sans virou automática para as cinco fontes, em `scripts/check_visual_identity.py`: nome da família, licença, todos os caracteres usados pelo projeto, zero sem traço nem ponto, I, l e 1 com contornos diferentes, altura do x de pelo menos 0,5 em (Sans 0,516, Serif 0,516, Mono 0,516) e o matplotlib escolhendo o arquivo certo para cada peso; o checker também exige que o peso do número de destaque exista entre os arquivos da Sans. Ela achou o único problema: o zero padrão da Plex Mono tem um ponto no meio. Isso deixaria anos e percentuais com a mesma aparência de defeito que eliminou a Atkinson Hyperlegible. O conjunto estilístico `ss04` da própria fonte troca esse zero pelo zero liso da Sans e da Serif (o recurso `zero` faria o oposto, cortando o zero) e não altera nenhum outro caractere. Por isso a identidade declara `ss04` como recurso sempre ligado na Mono, e o CSS gerado o aplica. Um teste confirma que o checker acusa o zero com ponto quando o `ss04` é retirado. Os `@font-face`, as pilhas de fontes e a escala de tamanhos do site (com `clamp()` entre 360 e 1.240 px de largura) são gerados de `identity.py` por `scripts/make_web_tokens.py`, com teste de drift. Alternativas descartadas: usar só a Sans com pesos diferentes, que não distingue o dado do texto; e uma serifa ou monoespaçada de outra família, que exigiria nova validação de legibilidade e criaria contraste de desenho sem função.

**Uma fonte única para a identidade.** Cores (com papel, variantes e origem), tipografia, escala de tamanhos e o estilo do matplotlib ficam em `src/atlas_da_lavoura/viz/identity.py`. O estilo é gerado a partir das cores (`rc_params`, `apply_style`), e `as_dict()` exporta tudo num dicionário serializável em JSON, base para gerar o tema do Power BI. Alternativa descartada: arquivos `.mplstyle` com as cores escritas à mão, que repetiriam a paleta e deixariam o tema do Power BI sem uma origem comum. A fonte do dashboard será revista na fase do Power BI, porque o serviço tem a sua própria lista de fontes.

**Desvios deliberados do guia do IPCC.** O título do gráfico do README é em negrito, embora o guia peça para evitar negrito: ali o gráfico funciona como manchete, não como figura de relatório. Os eixos não são pretos no tema escuro, onde preto não teria contraste. O neutro não vem das escalas do IPCC.

**Regras de uso.** O seco é a cor da seca e de nada mais, e os anos normais são sempre o neutro. Cada gráfico destaca uma classe de cada vez contra o neutro; quando duas classes aparecem juntas, a diferença também vem da legenda, de rótulos diretos ou da posição, nunca só da cor.

## BigQuery em produção: sandbox e arquitetura enxuta

**O que roda onde.** O PostgreSQL local continua sendo o ambiente de desenvolvimento e o banco do CI, e é o único que guarda o clima diário (93,6 milhões de linhas). O BigQuery é o warehouse de produção: projeto `atlas-da-lavoura`, região `southamerica-east1`, no modo sandbox. Ele recebe a PAM, as Localidades, o IPCA, o mapa de células e os indicadores climáticos por janela já calculados no Postgres, e o dbt constrói ali todos os modelos a partir deles. O produto não lê o warehouse: o site vai ler arquivos pequenos e pré-agregados, gerados pela camada de servir dados e publicados numa CDN. Por isso o warehouse pode ficar vazio ou expirar sem que nada saia do ar, e ele só precisa existir no momento de publicar dados novos.

**Por que o clima diário não sobe.** O clima diário tem cerca de 4,5 GB lógicos, e a única etapa que o lê é o cálculo dos indicadores por janela (`int_climate__window_indicators`). Esse cálculo roda uma vez no Postgres, e só o resultado, com 350 mil linhas e 67 MiB, sobe para o BigQuery como uma fonte derivada. Os outros modelos do clima (normais, fato de clima, associação com o rendimento) são construídos no BigQuery a partir dela.

**Limites do sandbox.** Conforme a [documentação oficial](https://docs.cloud.google.com/bigquery/docs/sandbox), consultada em 2026-11-06:
- **Armazenamento:** limite vitalício de 10 GiB, e a cota não é devolvida quando os dados são apagados. Cada carga e cada reconstrução de tabela consomem cota de forma cumulativa, por isso o desenvolvimento e os testes ficam no Postgres, e o BigQuery recebe carga e build só quando há dados novos a publicar.
- **Consultas:** 1 TiB processado por mês. Um build completo lê poucos GB.
- **Expiração:** tabelas, views e partições expiram em 60 dias.
- **Proibido:** DML (INSERT, UPDATE, DELETE, MERGE), streaming e Data Transfer Service.

O que o projeto precisa foi testado na prática, num dataset descartável: load job de Parquet com substituição da tabela, `create or replace table … as select`, `create or replace view` e `alter table … set options` funcionam; INSERT e DELETE são recusados. O dbt-bigquery cria tabelas, views e seeds exatamente com essas operações, e o projeto só usa materializações `table` e `view`, sem `incremental` nem `snapshot`.

**O dbt igual nos dois bancos.** A macro `use_derived_climate_source()` (em `dbt/macros/warehouse_layout.sql`) é verdadeira no BigQuery e falsa no Postgres. Quando verdadeira, `int_climate__window_indicators` vira uma view sobre a fonte `raw.climate_window_indicators`, com as mesmas colunas e tipos, e o modelo e a fonte do clima diário e o teste de virada de ano, que leem o dado diário, ficam desligados. Todo o resto do projeto continua fazendo `ref` do mesmo modelo e não muda. A macro também lê uma variável, para que o mesmo caminho rode no Postgres: o CI exporta os indicadores, carrega a fonte derivada e reconstrói o projeto nesse modo, com todos os testes. Alternativas descartadas: manter modelos separados para produção duplicaria regras e testes; fazer cada modelo seguinte escolher entre `ref` e `source` espalharia a condição; materializar a fonte derivada como tabela no BigQuery gastaria 67 MiB de cota a cada build sem ganho, porque a view só repassa a tabela raw.

**A raw no BigQuery.** Sem DML, cada fonte vira uma tabela substituída inteira por um único load job (`WRITE_TRUNCATE`), o que é atômico: uma falha no meio deixa a versão anterior. Os nomes de coluna com hífen recebem `_`, a mesma troca que a macro `source_column` faz no SQL. A coluna `_source_url` é a mesma URL em todas as linhas de um arquivo e respondia por 39% do tamanho da PAM, então no BigQuery ela fica uma vez por arquivo na tabela de controle `raw._load_manifest`, junto com a data de ingestão e o número de linhas. Ficam em cada linha só os metadados que o staging lê (`_ingested_at` e `_loaded_at`), e com isso o dbt é o mesmo nos dois bancos. A carga compara a data de ingestão de cada arquivo com o manifesto e só recarrega uma tabela quando algum arquivo mudou ou quando a tabela não existe mais (expirou). O Postgres mantém o desenho atual de propósito: lá a carga substitui um arquivo de cada vez e usa `_source_file` em cada linha para apagar e recarregar só aquela partição da PAM e para detectar dados de arquivos removidos; o Postgres não tem cota vitalícia, e os 470 MB a mais no disco local não pesam. A diferença fica restrita aos metadados de carga, que nenhum modelo lê.

**Razões, logaritmos e exponenciais em ponto flutuante.** O primeiro build real no BigQuery falhou em dois testes que passam no Postgres: as participações por território não somavam 1 e a decomposição área × rendimento não fechava, ambas com tolerância de 1e-9. No BigQuery, a divisão entre dois NUMERIC devolve um NUMERIC arredondado a 9 casas decimais, e `LN` e `EXP` de um NUMERIC também; no Postgres o `numeric` guarda cerca de 20 dígitos. Somadas sobre centenas de regiões, as participações arredondadas chegavam a 3e-7 de erro. A regra adotada vale para os dois bancos: razões, logaritmos e exponenciais são calculados em ponto flutuante (macro `as_float()`), e o NUMERIC fica para as quantidades medidas (toneladas, hectares, valor nominal). Isso alcançou os rendimentos, as participações, o HHI, a decomposição, a bienalidade do café, a tendência log-linear, o índice encadeado do IPCA e as taxas de acerto. No Postgres, a comparação de todas as tabelas antes e depois da mudança mostrou só diferenças no último dígito, e nenhuma coluna de texto, inteira ou booleana mudou, então as classes e os resultados publicados são os mesmos. Alternativa descartada: afrouxar a tolerância dos testes só no BigQuery esconderia a perda de precisão em vez de removê-la.

**Trava de segurança.** Toda escrita no BigQuery passa por uma confirmação explícita. O `load-raw --target bigquery` e o `bq-dbt build` mostram antes a estimativa do que vão gravar, em bytes lógicos pelas regras do BigQuery, ao lado do que o registro de cota diz que já foi usado. Só escrevem depois de um "yes" digitado ou da flag `--yes`. No dbt, um hook `on-run-start` recusa `run`, `build`, `seed` e `snapshot` num target BigQuery que não venha do `bq-dbt`; o dbt cria os datasets vazios antes do hook, o que não ocupa armazenamento. Depois de cada escrita, o tamanho lógico do que foi gravado é medido e acrescentado a `docs/bigquery_quota_log.csv`. Essa é a melhor medida disponível, porque o consumo da cota em si não é exposto.

**Validação.** O primeiro ciclo foi feito com tabelas vazias: `load-raw --empty` e `bq-dbt build --empty` rodaram todo o SQL do projeto no BigQuery sem consumir cota de armazenamento e acharam um erro de dialeto (um teste com `WHERE` sem `FROM`, que o Postgres aceita e o BigQuery não), corrigido com uma subconsulta de uma linha. Antes disso, o desenho do BigQuery foi montado num Postgres descartável com os dados completos, sem clima diário e com a fonte derivada: todos os testes passaram, e as tabelas ficaram idênticas às do banco de desenvolvimento, com diferenças só no último dígito de ponto flutuante. Depois do ciclo real, o script `scripts/compare_postgres_bigquery.py` comparou os dois bancos tabela a tabela, pela chave de cada uma: as 18 tabelas e views de modelos e os 7 seeds têm as mesmas contagens; produção e área são idênticas, inclusive nos totais do Brasil dos 184 pares de cultura e ano; texto, inteiros e booleanos, incluindo todas as classes de seca, calor e geada, são idênticos; os números de ponto flutuante diferem no máximo 7e-10 relativo, nas anomalias de rendimento perto de zero (rendimento ÷ tendência − 1), onde a diferença absoluta é da ordem de 1e-15. Todos os testes do dbt passam no BigQuery, com os mesmos três avisos esperados do Postgres.

## Operação do BigQuery: recarga e consumo de cota

**Quando operar.** Só quando há dados novos a publicar: o ano novo da PAM (setembro), uma atualização do IPCA que se queira publicar, uma versão nova do BR-DWGD ou uma mudança de modelo que altere resultados. Fora disso, o BigQuery fica como está e as tabelas expiram em 60 dias sem afetar o produto.

**Procedimento de recarga.** Do diretório raiz do repositório, com o Postgres local atualizado:
1. Atualizar e validar no Postgres: as ingestões necessárias, `uv run load-raw` e `dbt build`, com todos os testes passando.
2. Exportar os indicadores de janela: `uv run export-window-indicators`.
3. Carregar a raw: `uv run load-raw --target bigquery`. Ele recarrega só as tabelas com arquivo novo ou que expiraram, e mostra a estimativa antes de pedir a confirmação.
4. Se o SQL mudou desde o último ciclo, validar antes sem gastar cota: `uv run bq-dbt build --empty --resource-type model seed`, seguido de `uv run bq-dbt test`. O `--empty` substitui as tabelas por versões vazias, então ele só vale quando o build real vem logo a seguir.
5. Construir os modelos: `uv run bq-dbt build`, ou só os modelos afetados com `--select`, para economizar cota.
6. Validar contra o Postgres: `uv run python scripts/compare_postgres_bigquery.py`.
7. Rodar todos os testes no BigQuery: `uv run bq-dbt test`. O resumo desta execução vai para o `method.json` do site, então ela precisa ser completa e a última antes da exportação.
8. Exportar os arquivos do site: `uv run export-serving --target bigquery --dry-run` mostra os bytes que cada consulta vai processar (cota mensal de consulta, não de armazenamento), e `uv run export-serving --target bigquery` grava `dist/site-data/<versão>/`. Para conferir, exportar também do Postgres (`--target postgres --out dist/site-data-postgres`) e comparar com `uv run python scripts/compare_serving_bundles.py`.
9. Empacotar: `uv run package-serving dist/site-data/<versão>` gera o pacote, as notas do release e o ponteiro `data-release.json`. O release `data-v<versão>` é criado à mão com o comando que ele imprime, depois de revisar, e o ponteiro vai para a `main` num PR.
10. Atualizar a tabela abaixo a partir de `docs/bigquery_quota_log.csv`.

Num Postgres, reconstruir uma tabela sozinha (`dbt build --select <tabela>`) apaga as views que dependem dela, porque o dbt-postgres troca a tabela e remove a anterior com `drop ... cascade`. Reconstruir junto os dependentes (`--select <tabela>+` ou o build completo). O BigQuery não tem esse problema: `create or replace table` mantém as views.

Quando as tabelas expiram, o manifesto expira junto, e a próxima carga recarrega tudo: o procedimento é o mesmo, e custa um ciclo completo.

**Consumo da cota vitalícia** (10.240 MiB por projeto GCP). A cota é do projeto: quando o projeto foi recriado com o nome Atlas da Lavoura, em 2026-11-09, o registro (`docs/bigquery_quota_log.csv`) recomeçou do zero.

| Data | Operação | Gravado | Acumulado | Restante |
|---|---|---|---|---|
| 2026-11-09 | Validação com tabelas vazias: carga e build | 0 MiB | 0 MiB | 10.240 MiB |
| 2026-11-09 | Carga completa da raw | 816,8 MiB | 816,8 MiB | 9.423,2 MiB |
| 2026-11-09 | `dbt build` completo | 360,6 MiB | 1.177,4 MiB | 9.062,6 MiB |

Os ciclos do projeto GCP anterior, de 2026-11-06 a 2026-11-08, gravaram 1.350,8 MiB:
- a validação com tabelas vazias, sem consumo de cota;
- a carga completa da raw, 816,8 MiB;
- o `dbt build` completo, 369,3 MiB;
- o rebuild de 10 modelos com as razões em ponto flutuante, 163,8 MiB;
- a camada de servir, 1,0 MiB.

O projeto anterior é encerrado depois da migração, e o consumo dele não conta para a cota do atual.

Um ciclo completo (carga e build) grava cerca de 1.180 MiB, então a cota restante comporta cerca de 7 ciclos completos, ou cerca de 25 builds sem recarga da raw. As views da camada de servir não gravam nada; cada exportação só usa cota de consulta (cerca de 440 MiB processados, 0,04% da cota mensal de 1 TiB, que se renova). A carga da PAM, com 749 MiB, é a maior parte de cada ciclo, e só se repete quando a PAM muda ou quando as tabelas expiram.

## Camada de servir dados: arquivos estáticos para o site

**O que é.** O site não consulta o warehouse: ele lê arquivos JSON pequenos e pré-agregados e uma malha em TopoJSON, publicados numa CDN. Os arquivos saem de views `serve_*` (schema `serve`), que leem só marts, dimensões e, na validação, os seeds de referência externa. O comando `export-serving` lê cada view uma única vez, monta os arquivos, simplifica a malha, valida tudo contra os JSON Schemas e as regras de validade, concilia os arquivos com os marts por consultas independentes e só então grava a pasta da versão, com um manifesto. O contrato dos arquivos está em [CONTRATO_DE_DADOS.md](CONTRATO_DE_DADOS.md).

**Views, não tabelas.** No BigQuery, uma view não ocupa a cota vitalícia de armazenamento; o custo passa para a consulta, no momento da exportação. O dry run das consultas da exportação, com a dimensão de municípios recalculada (um limite superior), deu cerca de 510 MiB processados, 0,05% da cota mensal de 1 TiB. Por isso o exportador lê cada view uma vez e reparte os arquivos em Python: uma consulta por município varreria as mesmas tabelas 5.571 vezes. As views expiram com o resto do sandbox, mas a exportação acontece logo depois do build, e o retrato que vale fica nos arquivos. Alternativa descartada: materializar como tabelas, o que gastaria cota a cada build sem ganho.

**Arredondamento nas views.** Cada valor publicado é arredondado no dbt, com casas fixas por tipo: inteiros para toneladas, hectares, kg/ha e mil reais; 4 casas nas frações (participações, anomalias, taxas); 2 nos z-scores; 1 nos percentuais. A macro `round_to` passa o valor por NUMERIC antes de arredondar, para que os dois bancos arredondem o mesmo decimal (o Postgres não tem `round` de ponto flutuante com casas, e o `ROUND` do BigQuery arredondaria o valor binário). O exportador recusa qualquer número de ponto flutuante que chegue sem arredondar. Com isso, os arquivos gerados do Postgres e do BigQuery são iguais, e menores.

**JSON em colunas, comprimido pela CDN.** As tabelas são objetos de arrays de mesmo tamanho, e as matrizes do mapa têm uma linha por município, na ordem do índice. Medido na matriz de produção da soja (5.571 municípios × 52 anos): 188 KiB com gzip em JSON por município, 221 KiB em JSON por ano e 345 KiB em Parquet com zstd, que ainda exigiria uma biblioteca de leitura no navegador. Arredondar a 3 algarismos significativos reduziria só 10% e perderia a exatidão. Alternativas descartadas: Parquet e Arrow (maiores aqui e com dependência no site), arredondamento para o mapa.

**Divisão dos arquivos.**
- **Base:** `catalog.json` (versão, séries, parâmetros, atribuição das fontes), o índice de municípios, `analysis.json` e `method.json`.
- **Explorar:** 24 matrizes, uma por série e medida.
- **Fichas territoriais:** Brasil, 5 macrorregiões, 27 UFs e 510 regiões imediatas. Cada arquivo de região imediata traz todos os seus municípios, com séries e rankings, o agregado da região e o risco de seca.

Por que o pacote por região imediata:
- comparado com um arquivo por município, são 510 arquivos em vez de 5.571, e os vizinhos da comparação chegam na mesma requisição;
- um pacote por UF seria grande demais: o de Minas Gerais teria cerca de 500 KiB.

Tamanhos medidos com gzip:
- **Na abertura de cada página:** Análise 36 KiB, Explorar 481 KiB (malha nacional mais a produção da soja), Município 82 KiB na mediana e Método 10 KiB.
- **Orçamento da página Município:** 100 KB. Ele é estourado nas regiões com mais de 40 municípios, com até 124 KiB. Se isso pesar na prática, a alavanca é separar um arquivo por município.
- **Pacote inteiro:** 601 arquivos, 63 MiB sem compressão e 10 MiB com gzip.

**A malha.** A malha municipal do IBGE em qualidade máxima tem 3 milhões de vértices e uma única inconsistência entre vizinhos: uma sobreposição de cerca de 1.200 m² entre Fortaleza e Caucaia. Ela fica com o município de menor código, e qualquer outro problema de cobertura interrompe a exportação.

Os passos da simplificação:
1. **Simplificação da cobertura:** `shapely.coverage_simplify`, Visvalingam–Whyatt aplicado uma vez a cada fronteira compartilhada, então os dois vizinhos recebem a mesma fronteira.
2. **Snap rounding:** a cobertura inteira é arredondada para a grade inteira do TopoJSON de uma vez, com as faces reconstruídas e cada face atribuída ao município com que mais se sobrepõe. Arredondar vértice a vértice deixava 25 municípios inválidos na malha nacional, onde duas partes da mesma fronteira ficam a menos de uma célula. Consertar cada polígono com `make_valid` quebrava a fronteira com o vizinho.
3. **Codificação:** um encoder de TopoJSON próprio guarda cada arco compartilhado uma vez e grava os anéis externos no sentido horário, como o d3-geo espera. Os testes decodificam a saída e conferem a cobertura, a contagem e os ids.

Os níveis da malha:

| Nível | Tolerância | Grade | gzip | Erro de área por município |
|---|---|---|---|---|
| Nacional | 0,025° | 10.000 | 290 KiB | mediana 1,4% |
| Contorno das UFs | 0,04° | 10.000 | 13 KiB | — |
| Uma malha por UF, para o zoom | 0,005° | 100.000 | 1,1 MiB no total, a maior de 151 KiB (MG) | mediana 0,1% |

O erro de área da malha nacional chega a 18% no 1% de municípios mais distorcidos; são os minúsculos, que ocupam poucos pixels no mapa do Brasil. A tolerância de 0,02° custaria 19 KiB a mais e passaria do orçamento da página Explorar.

Alternativas descartadas:
- mapshaper, que traria o Node para o pipeline;
- tiles vetoriais com MapLibre, exagero para 5.571 polígonos sem mapa de fundo;
- GeoJSON, que tem o dobro do tamanho.

**Café cortado em 2002 também nas participações e no HHI.** O corte das séries do café na quebra de unidade da PAM vale para toda a camada de servir, inclusive para medidas sem unidade, como participações e concentração. O motivo de substância: a relação entre o café em coco e o beneficiado varia entre regiões, conforme o tipo de café e o preparo, então até a participação de cada território mudaria artificialmente na quebra. Uma regra só, aplicada pela série publicada (`coffee_in_husk` até 2001, `coffee_processed` desde 2002), é também uma regra fácil de testar em todos os modelos e arquivos.

**Uma lógica para os testes e para o site.** Os testes de validação externa contra o IBGE e a Conab passaram a ler as views `serve_validation_*`, as mesmas que alimentam a página Método. O que o site mostra como "validado" é exatamente o que os testes conferem. O gráfico do README também passou a ler `serve_analysis_headline`, e os números do achado têm uma fonte só.

**Publicação: release do GitHub e um ponteiro no repositório.** O CI não tem acesso ao BigQuery, então os arquivos de produção saem do BigQuery no evento de publicação. O mesmo código exporta do Postgres, no desenvolvimento, no CI com a amostra e na comparação com o BigQuery.

Como a versão chega ao site:
1. O pacote de uma versão vai como asset de um release `data-vAAAA.MM.DD`: um `.tar.gz` reprodutível de cerca de 10 MiB, mais o manifesto.
2. O repositório versiona só o ponteiro `data-release.json`, com a tag, a URL, o sha256 e as versões dos esquemas.
3. O build do site baixa o pacote dessa versão, confere o sha256 e o publica em `/data/<versão>/`. Assim, cada commit do site reproduz exatamente os dados que usou.

Alternativas descartadas:
- **Versionar os arquivos no Git:** cerca de 63 MB sem compressão por versão, quase tudo reescrito a cada atualização da PAM, com diffs ilegíveis.
- **Git LFS:** a cota de banda, de 1 GiB por mês, acabaria com os downloads do CI.
- **Gerar no deploy:** o CI não acessa o BigQuery, e no Postgres do CI só existe a amostra.


## Produto web: fundação (fase 12)

**Framework: Astro com ilhas React.** As páginas editoriais (Análise, Método) saem como
HTML puro, com zero JavaScript, e a interatividade pesada (mapa do Explorar, ficha do
município) entra como ilhas React que compartilham um único runtime (~69 KB gzip,
medido). Alternativas descartadas: Next.js com exportação estática (174 KB gzip de
JavaScript de base medidos num "hello world", e rotas dinâmicas exigem
`generateStaticParams` com os 5.571 municípios) e React + Vite puro (69 KB de runtime
também nas páginas de texto, que chegariam vazias antes da hidratação). O
`@astrojs/react` fica fixado numa versão exata, hoje a 7.1.9 (com o astro 7.4.12,
desde 2026-11-18): a 7.1.6 importava um módulo que não existe no astro 7.4, então cada
atualização dele só entra depois de passar no build e nos testes.

**Mapa: canvas 2D com d3-geo (decidido; implementação na próxima etapa).** O stack
d3-geo + topojson-client + d3-zoom + d3-selection + d3-delaunay mede ~42 KB gzip, contra
~312 KB do MapLibre e ~224–263 KB do deck.gl, e é o único com projeção cônica de
primeira classe, o padrão editorial para o Brasil. SVG puro (5.571 nós) foi descartado
para o scrub de 52 anos por risco de travamento no celular; uma camada DOM fina sobre o
canvas cuida de tooltip, foco e acessibilidade, e um botão "ver como tabela" oferece os
mesmos dados em tabela ordenável e navegável por teclado.

**Identidade no site: tokens gerados, não copiados.** `web/src/styles/tokens.css` e
`web/src/lib/tokens.ts` são gerados de `identity.as_dict()` por
`scripts/make_web_tokens.py` e commitados, para o build do site não depender de Python;
um teste no pytest falha quando eles divergem da identidade. A escala do tipo vira rem
preservando as razões (12 pt = 1 rem). A identidade ganhou uma escala sequencial para o
coropleto, na família do cinza quente neutro (marrom significa seco e verde-azulado
significa úmido, então nenhum dos dois pode codificar intensidade): 6 passos uniformes
em CAM02-UCS, do bege claro ao quase preto no tema claro e o inverso no escuro,
validados no checker (luminância monotônica, extremos ≥ 4,5:1, extremo forte ≥ 3:1
contra o fundo e ΔE ≥ 15 entre vizinhos em cada deficiência simulada).

**Dados no build: ponteiro + sha256.** O build baixa o tarball do release fixado em
`data-release.json`, confere o sha256 e o tamanho e extrai para `public/data/<versão>/`;
o tarball verificado fica num cache com chave pelo próprio sha256. Os tipos TypeScript
são gerados dos JSON Schemas do contrato (json-schema-to-typescript) e uma validação de
fumaça com ajv (draft 2020-12) confere um arquivo de cada esquema e as versões contra o
ponteiro. Nada disso é commitado: os tipos não podem divergir dos schemas.

**CI do site:** workflow próprio (`site.yml`) que roda em todo pull request, com o filtro
de caminho dentro do workflow: um job `changes` detecta se `web/**`, o ponteiro de dados
ou o próprio workflow mudaram, o job pesado `site` só roda nesse caso, e um agregador
`site-status` sempre reporta — passa quando o `site` passou ou foi pulado pelo filtro e
falha quando ele falhou. É o `site-status` que entra como required check na regra da
`main`; um required check com filtro de caminho no gatilho ficaria "Pending" num PR que
não toca o site e travaria o merge. Gates do job `site`: astro check, Vitest, build,
Playwright + axe (zero violações WCAG 2.x A/AA, temas claro e escuro) e Lighthouse CI com
orçamento por página: desktop com erro abaixo de 0,90 em todas; no celular, erro abaixo
de 0,90 (Análise, Municípios e Método) e aviso abaixo de 0,80 no Explorar. O
`astro preview` do Astro 7 vira daemon e não serve para o `webServer` do Playwright; os
testes usam um servidor estático comum.

**CI do site: navegador sem `--with-deps` e timeouts explícitos.** O job instala só o
Chromium headless shell (`playwright install --only-shell chromium`), sem o
`--with-deps` do exemplo da documentação do Playwright. O `--with-deps` roda `apt-get`
contra os espelhos do Ubuntu: na primeira execução do PR, uma falha de DNS desses
espelhos deixou o job 10 minutos parado tentando instalar fontes de fallback (chinês,
japonês, tailandês) que o site não usa, enquanto todas as bibliotecas do Chromium já
vinham na imagem `ubuntu-24.04`. Se uma imagem futura não tiver alguma, o navegador
falha ao abrir, em segundos, dizendo qual falta. O Lighthouse CI usa o Google Chrome da
própria imagem. O cache dos navegadores foi descartado porque a documentação do
Playwright não o recomenda: restaurar leva quase o mesmo tempo que baixar. Quanto aos
limites de tempo: o padrão do GitHub é 360 minutos por job, então cada passo de rede ou
de navegador ganhou o seu próprio `timeout-minutes` (de 3 a 10 minutos), e o job tem um
teto de 24. A restauração dos caches desiste de um segmento travado em 2 minutos, em vez
de 10, e segue como cache miss. O download do pacote de dados aborta em 2 minutos. No
CI, o Playwright roda com um worker e tem `globalTimeout` de 8 minutos, abaixo do limite
do passo (10), para parar sozinho e ainda imprimir o relatório.

Os limites do Playwright foram revistos em 2026-11-18, porque a suíte cresce a cada etapa.
O passo levava 90 s no começo da parte A do Explorar e chegou a 135 s com 196 testes,
deixando ao `globalTimeout` de 4 minutos uma folga de 44%. Localmente, com a máquina
carregada, ele já tinha estourado duas vezes. O critério é manter folga de pelo menos 50%
sobre a execução mais lenta no CI. O `globalTimeout` passou a 8 minutos (folga de 72%) e
o passo a 10, para o Playwright ainda parar antes do GitHub. O job seguiu a regra dos
outros workflows: cerca de 3 vezes a execução mais lenta, que foi de 477 s, e acima da
soma dos piores casos dos passos. Por isso passou de 15 a 24 minutos. Os passos do
Lighthouse (no máximo 164 s contra 6 minutos, folga de 54%) não mudaram.

**Dependências do site: Dependabot e vulnerabilidades atuais.** O Dependabot também
acompanha o ecossistema npm de `web/`, semanalmente, com o mesmo prefixo de commit das
actions. As vulnerabilidades que o `npm audit` acusa hoje (9 "high") estão todas na
cadeia `basic-ftp`/`proxy-agent` dentro do Lighthouse/puppeteer — ferramentas que só
rodam no CI e na máquina de desenvolvimento. Nada disso entra no site publicado, que é
HTML estático sem dependência de runtime além das ilhas React empacotadas no build;
`npm audit fix --force` rebaixaria o Lighthouse CI e foi descartado.

**TypeScript fica na versão 6 (decisão de 2026-11-11).** O TypeScript 7 é o port nativo
do compilador para Go e saiu sem a API programática que as ferramentas de checagem de
tipos de frameworks usam; o próprio anúncio da versão diz que projetos com Vue, MDX,
Astro e Svelte precisam continuar no TypeScript 6 por enquanto, e que a API nova deve
chegar na 7.1. No projeto, o `@astrojs/check` (que roda o `astro check` do CI) aceita só
`typescript` 5 ou 6, e o `@volar/kit`, base do servidor de linguagem do Astro, declara
`typescript <7`; com o TypeScript 7, o `npm ci` nem resolve as dependências. Forçar a
instalação com `--legacy-peer-deps` foi testado e descartado: o próprio `astro check`
recusa o 7.0 ("does not currently support TypeScript 7.0") e manda instalar o 6. O PR
do Dependabot que subia para a 7 (#15) foi fechado sem merge, e o Dependabot passou a
ignorar as versões principais do `typescript` em `web/`; as correções e versões menores
do 6 continuam chegando. O caminho do Astro para o TypeScript 7 é o
`@astrojs/ts-content-mapper`, que faz o `tsc` checar os arquivos `.astro` direto, mas ele
está na versão 0.2.0, é experimental e exige o TypeScript 7.1, que hoje só existe em
beta; o Astro avisa que o `astro check` será descontinuado numa versão futura. Reavaliar
quando o TypeScript 7.1 for estável e o `@astrojs/ts-content-mapper` deixar de ser
experimental: aí a checagem migra para ele e a regra sai do `.github/dependabot.yml`.

**Hospedagem (decidido; configuração na etapa de publicação):** o site vai para a
Cloudflare (Workers static assets), que serve estáticos sem limite de banda e aceita
cabeçalhos de segurança via `_headers`; o GitHub Pages não tem cabeçalhos customizados
e só permite um site por repositório, então o dbt docs permanece nele e passará a
`docs.atlasdalavoura.com.br` quando o DNS do domínio estiver na Cloudflare (o registro.br
não tem ALIAS/ANAME no apex, então os nameservers serão delegados ao DNS da Cloudflare).

## Produto web: página Análise (fase 12, etapa 3)

**Nenhum número escrito à mão.** Todo número que o site imprime, inclusive no meio do
texto, nos rótulos dos gráficos, nas tabelas e nos nomes acessíveis das barras, vem de um
arquivo do pacote de dados e leva a sua origem na marcação: uma referência
`arquivo#/ponteiro-json|formato` (por exemplo
`analysis.json#/headline/below_trend_share_all_years|pct`), com operações explícitas
quando o número não está pronto no arquivo (`max` do último ano das séries, `count` das
diferenças documentadas, o ano entre parênteses de uma citação). As linhas de tabela
citam o número da linha e as colunas, e os ticks dos eixos são conferidos contra a faixa
da coluna desenhada (`within`) ou contra os anos que existem nela (`member`). O teste de
ponta a ponta (`web/e2e/provenance.ts`) percorre o texto visível e os atributos lidos por
leitores de tela, baixa os arquivos citados do próprio servidor, como o navegador faz, e
falha se algum número não tiver origem ou não for exatamente o que o arquivo diz. Dois
testes negativos provam que ele pega um número digitado e um número que diverge do
arquivo. A página usa o mesmo código de referência (`web/src/lib/provenance.ts`) para
gerar o texto, então o número e a origem não podem divergir. Alternativas descartadas: um
lint que proíba literais numéricos no código, que não pega um número copiado errado num
texto, e um teste de snapshot da página, que congela o valor sem provar de onde ele veio.

**Números estruturais, à parte e marcados.** A regra vale para os números de dado e não
retira elementos editoriais. A numeração de figuras, tabelas e notas ("Figura 1") e os
marcadores das listas numeradas são números estruturais: não vêm dos dados, então não
citam o pacote, mas são marcados explicitamente (`data-structural`) e seguem regras
rígidas (`web/src/lib/structural.ts`). Uma marca contém só "Figura N", "Tabela N" ou
"Nota N", com N igual à sua posição na página entre as marcas do mesmo tipo, sem elementos
dentro e sem citar dados. Uma lista numerada é um `<ol data-structural="list">` que conta a
partir de 1. Fora disso, o número é tratado como dado e precisa de referência, e número em
conteúdo gerado por CSS é sempre recusado. Um teste negativo injeta disfarces na página e
confere que todos são recusados: "Figura 88" fora da sequência, "73%" numa marca de nota,
uma frase com dados numa marca de tabela, uma lista começando em 537, uma lista numerada
sem marca e um "−9%" gerado por `::before`. A alternativa, uma lista de exceções por
seletor CSS, deixaria passar qualquer número que caísse num elemento isento.

**Gráficos em JSX, renderizados no build.** Os gráficos são componentes React com
`d3-scale` e `d3-array` (4.0.3 e 3.2.5, publicados com procedência SLSA pelo GitHub
Actions dos repositórios oficiais; conferido antes de instalar), mas são renderizados na
geração do site, sem diretiva de cliente, e a página não carrega o runtime do React. A
interatividade é pequena e vai em JavaScript próprio, embutido no HTML: o tooltip com
foco itinerante (as setas, Home e End percorrem os anos; Esc fecha; WCAG 1.4.13), a busca
de município e um script de poucas linhas que faz as barras crescerem quando entram na
tela. Com movimento reduzido, ou sem JavaScript, as barras já aparecem prontas. O SVG
desenha só barras e linhas e estica com a largura (`preserveAspectRatio="none"`, traços
que não escalam); os ticks, as anotações dos piores anos e o tooltip são HTML posicionado
em porcentagem, e por isso o texto mantém o tamanho no celular e na tela larga.
Alternativas descartadas: uma ilha React hidratada (cerca de 69 KB de runtime para um
tooltip e uma busca) e duas versões do SVG trocadas por media query, que duplicariam o
DOM e os elementos focáveis. A figura traz ainda as tabelas com todos os valores, num
`<details>`, como alternativa ao gráfico.

**Grade e rodapé.** O conteúdo usa um contêiner de 1.240 px com grade de 12 colunas. O
texto corrido fica limitado a cerca de 70 caracteres (38 rem, nas colunas centrais), e
figuras, números de destaque e, nas próximas etapas, mapas ocupam a largura toda; a faixa
superior e o cabeçalho acompanham a largura maior. O rodapé ficou enxuto: a nota de
associação, a linha curta das fontes, com o ano da citação do BR-DWGD lido do catálogo,
o link para as citações completas e a nota de projeto independente com a versão dos
dados. As citações completas, lidas do catálogo, foram para a página Método, todas com a
mesma estrutura (nome, citação, publicação, período, uso no projeto, condições de uso e
endereço). A regra 8 do contrato de dados foi atualizada para esse arranjo.

**Ajustes da revisão visual.** Todos os blocos (abertura, número de destaque, figura,
números de apoio, busca) começam na primeira linha da grade, a mesma margem do nome do
site no cabeçalho; o texto corrido continua limitado à largura de leitura. A monoespaçada
ficou só para números e rótulos curtos (rótulo da seção, faixa superior, eixos, anotações,
siglas). Legendas, subtítulos dos painéis, a linha de fonte, os links da figura, o tooltip
e os textos de apoio voltaram para a sem serifa, com os números dentro deles ainda em
monoespaçada. Os títulos usam `text-wrap: balance` (com uma largura máxima onde não há
suporte) e prendem as palavras de uma ou duas letras à seguinte com espaço inseparável
(`web/src/lib/typography.ts`), como pede a tipografia em português; um teste mede as
linhas de cada título em quatro larguras de tela, e um caso negativo confirma que ele
acusa uma palavra curta no fim da linha. O painel das UFs mostra as seis primeiras e
recolhe as demais num `details` ("Mostrar as 16 UFs", com o 16 contado no pacote), que
abre pelo teclado e funciona sem JavaScript; a tabela completa continua na figura. A
definição de célula comparada foi para um "O que é uma célula comparada?" que abre ao
clicar. Alternativa descartada para o painel: um botão com JavaScript, que deixaria as
UFs inacessíveis sem script.

**Comparação com o rascunho aprovado.** Os rascunhos de tela aprovados no planejamento
são a referência visual de cada página. A Análise segue a versão combinada; Explorar,
Município e Método seguirão as versões editoriais, com os mesmos ajustes da combinada.
Os rascunhos ficam fora do repositório, e as marcações provisórias e os números deles não
são reproduzidos. O que mudou na Análise:
- **Abertura:** no computador, o título e o parágrafo de abertura ocupam as oito colunas
  da esquerda e o número de destaque as quatro da direita, na altura do título e na
  primeira tela, sob um filete na cor da seca; no celular, a ordem continua título,
  parágrafo, número. O parágrafo encurtou para uma frase, já que o achado passou para o
  bloco do 73%, com o 43% em negrito na frase. O título vai até 3,25 rem: é o maior tamanho
  em que ele cabe em duas linhas nas oito colunas, com as palavras curtas presas.
- **Figura:** o cabeçalho ficou compacto, com "Figura 1." e o título numa linha em sem
  serifa negrito e a legenda ao lado, mais uma frase de leitura para o leitor não técnico
  ("Abaixo de zero, a safra rendeu menos que a tendência"). As barras ficaram mais largas.
  O rodapé da figura tem a fonte de um lado (a palavra "Fonte" leva às citações completas,
  como pede a regra 8 do contrato) e "Dados · Método · Link" do outro; o "Link" aponta
  para a âncora da própria figura (`#figura-1`), sem copiar nada para a área de
  transferência. Os eixos, os rótulos dos piores anos e o painel das UFs continuam, embora
  o rascunho não os tenha: sem eles o gráfico não se lê, e o painel foi pedido na etapa.
  O cinza neutro da identidade fica, porque o cinza mais claro do rascunho não tem 3:1 de
  contraste.
- **Números de apoio:** vêm logo após a figura, com o título só para leitores de tela,
  filete fino e frases curtas. A cor só aparece onde significa algo: o −9% na cor da
  seca e o 197 de 217 no verde-azulado da água. O rótulo da seção e o menu ficam na cor
  do texto, já que o marrom é só da seca.
- **Busca:** fica numa faixa de largura total com fundo próprio, em duas colunas, com
  campo sublinhado e o botão "Abrir ficha", que abre a melhor correspondência mesmo antes
  de o índice terminar de carregar. Para a faixa ocupar a largura toda sem `100vw` (que
  cria rolagem horizontal quando a barra de rolagem aparece), o `main` deixou de ser um
  contêiner: cada página envolve o próprio conteúdo.
- **Cabeçalho e rodapé:** a faixa superior separa os dados das fontes, o nome do site
  cresceu em serifa e o menu ficou em caixa alta, com sublinhado na página atual. O
  rodapé manteve o conteúdo aprovado, em duas colunas: o texto de um lado, Método e GitHub
  do outro.

**Busca e páginas de município.** A busca usa o padrão combobox da ARIA 1.2, ignora
acentos e maiúsculas e ordena primeiro os nomes que começam com o texto digitado. O
índice é o próprio `municipalities.json` do pacote, baixado só no primeiro foco do campo
(61 KiB com gzip), para a página não pagar por ele na abertura. A alternativa, gerar no
build um índice menor, criaria um segundo arquivo de dados fora do pacote versionado. A
busca leva a `/municipio/<código IBGE>/`, uma das 5.571 páginas estáticas geradas no build
a partir do índice, como a descoberta técnica previu. Elas ainda são esqueletos, com
cerca de 2,6 KB cada, e o build completo leva cerca de 10 s.

## Produto web: página Explorar, parte A (fase 12, etapa 4)

**Totais em círculos proporcionais, rendimento em coroplético.** Um coroplético pinta o
município inteiro, e o olho lê a área pintada, não o valor. Com valores absolutos, os
municípios enormes com produção média dominam o mapa, e as regiões de municípios pequenos e
muito produtivos somem: é o erro clássico do coroplético de totais. Por isso as medidas
extensivas (produção, área colhida, área plantada ou em produção e valor real) são círculos
proporcionais no ponto representativo de cada município, com a área do círculo
proporcional ao valor (o raio vai pela raiz quadrada), sobre um mapa base neutro: os
municípios com dado num tom claro, os sem dado hachurados e o contorno das UFs. Os
círculos maiores são desenhados primeiro e os menores ficam por cima, e o ponteiro pega o
círculo de cima. "Não produziu" é a ausência de círculo, e a legenda diz isso. A área
plantada entrou nos círculos, embora o pedido citasse só produção, área colhida e valor,
porque também é um total. O rendimento, uma razão (medida intensiva), continua no
coroplético: a cor de cada município é o próprio valor por hectare e não depende do
tamanho dele. Alternativas descartadas: a densidade (produção por km²), que é intensiva e
caberia num coroplético, mas responde a outra pergunta (o quanto a cultura ocupa o
território) e esconde os totais; o cartograma, que deforma a geografia que o leitor do agro
usa para se achar; e o raio proporcional ao valor, que exagera as diferenças (o dobro do
valor pareceria quatro vezes maior).

**Escala fixa dos círculos.** Há uma escala por série e medida para toda a série
temporal, como nas classes de cor: o maior valor de qualquer ano recebe o raio máximo (24
unidades do mapa nacional, que tem 1.000 de largura), e os tamanhos se comparam de um ano
para outro. A escala é em unidades do mapa, então o mesmo valor tem o mesmo tamanho no mapa
e na legenda em qualquer largura de tela (a legenda é medida em unidades do contêiner,
`cqi`, cuja largura é a do mapa), e uma UF em foco mantém o tamanho nacional. A legenda
mostra três círculos de referência em valores redondos da sequência 1-2-5, próximos do
máximo, de um quinto e de um vigésimo quinto dele (na soja, 2.000.000, 200.000 e
50.000 t). Eles são citados no pacote pela operação `circle:k`, que o teste de procedência
recalcula (`web/src/lib/symbols.ts`). Abaixo de 0,75 px, o raio fica nesse mínimo, para que
todo município que produziu apareça; aí a área deixa de ser proporcional, o que só afeta
círculos pequenos demais para comparar a olho (no celular, valores abaixo de cerca de 1% do
máximo). Alternativa descartada: uma escala por ano, que impediria comparar anos. Abaixo da
legenda, uma frase diz que a área de cada círculo é proporcional ao valor, na mesma escala
em todos os anos.

**Ponto representativo calculado na malha publicada.** O pacote de dados não traz o ponto
representativo dos municípios: o do warehouse, calculado sobre a malha completa, não sai
na camada de servir. O navegador o calcula sobre a malha publicada com o algoritmo do
`representative_point` do shapely (o InteriorPointArea do GEOS): uma linha horizontal na
altura do centro do polígono, desviada dos vértices, e o meio do trecho interno mais
largo. O ponto fica sempre dentro do polígono desenhado, ao contrário do centroide de um
município em forma de meia-lua, e também ancora o tooltip e a navegação pelo teclado.
Alternativa descartada: publicar o ponto no pacote, o que exigiria um novo ciclo de dados
no BigQuery para uma informação que a malha publicada já permite derivar.

**Classes fixas do rendimento, por quantis de todos os anos.** O rendimento tem cinco
classes, as mesmas em todos os anos, para que uma cor signifique o mesmo rendimento em
1980 e em 2025. Os limites são os quintis de todos os valores positivos da série, com
todos os anos juntos (cada classe reúne a mesma quantidade de pares município × ano),
arredondados para a sequência 1-2-5 ou, se o arredondamento juntar dois limites, para dois
ou três algarismos significativos. É o que acontece no rendimento, que varia pouco: na
soja, os limites são 1.700, 2.200, 2.700 e 3.200 kg/ha. Os zeros, os nulos e os
rendimentos de área colhida pequena demais (parágrafo seguinte) não entram no cálculo,
porque têm estados próprios. O mesmo código (`web/src/lib/classify.ts`) calcula os
limites no build, para a legenda, e no teste de procedência, que os recalcula a partir das
matrizes publicadas (`explore/soybean/production_t.json#/values!ybreak:0|int`).
Alternativas descartadas: intervalos iguais (os rendimentos extremos de municípios com
área colhida mínima esticariam a escala), quebras naturais de Jenks (instáveis a cada
versão dos dados) e quantis por ano (a cor deixaria de ser comparável entre anos). O custo
das classes fixas é que, na soja, 69% dos municípios ficam na classe mais baixa em 1974 e
61% na mais alta em 2025. É a tendência tecnológica, que o mapa deve mostrar; o contraste
dentro de um mesmo ano diminui nos extremos, e a tabela traz os valores exatos. Por isso,
junto à legenda, uma frase diz que as classes são as mesmas em todos os anos e que as
cores podem ser comparadas de um ano para outro.

**Área colhida mínima no rendimento: 100 ha.** No coroplético do rendimento, um município
com poucos hectares colhidos entrava nas classes como qualquer outro e, se o município é
grande, pintava um polígono enorme com um número frágil. Em 2025, São Gabriel da
Cachoeira (AM), com 108.687 km², aparecia na classe de 3.200 kg/ha do milho com 5 ha
colhidos. Abaixo de 100 ha, o município ganha um estado próprio, "área colhida pequena
demais para comparar", com um pontilhado distinto da hachura de sem dado e dos tons da
rampa, e fica fora das classes e do cálculo dos limites. O valor exato continua no tooltip
e na tabela, com a indicação, e na tabela esses municípios vêm depois dos comparáveis
quando ela é ordenada pelo valor. A regra vale para todas as séries. O limite saiu dos
dados:
- **Valores repetidos:** a parcela de anos em que o município repete exatamente o
  rendimento do ano anterior (sinal de valor estimado, não medido) fica entre 25% e 47%
  abaixo de 100 ha e cai pela metade acima dele (soja de 30% para 15%, milho de 29% para
  17%, café beneficiado de 31% para 19%, comparando as faixas de 50 a 100 ha e de 100 ha ou
  mais). Abaixo de 5 ha, na soja e no café, a variação mediana de um ano para outro é zero,
  e quando muda, o rendimento costuma dobrar ou cair pela metade.
- **Extremos:** na soja, a parcela na classe mais baixa é de 52% a 68% abaixo de 20 ha,
  27% entre 50 e 100 ha e se estabiliza entre 17% e 24% a partir de 100 ha.
- **Peso no mapa e nos totais:** na soja, no milho e no café beneficiado e arábica, os
  municípios abaixo de 100 ha somam no máximo 1,2% da área colhida nos anos examinados,
  mas pintam até 22% do território no milho (1990) e até 57% no café beneficiado (2025).

Quantos municípios caem no estado próprio:

| Série | Municípios abaixo de 100 ha (de quantos têm rendimento) |
|---|---|
| Soja | 1980: 151 de 1.020; 1990: 129 de 1.234; 2000: 148 de 1.446; 2010: 121 de 1.800; 2025: 101 de 2.641 |
| Milho | 1980: 367 de 3.712; 1990: 447 de 4.242; 2000: 581 de 5.329; 2010: 712 de 5.176; 2025: 1.117 de 4.993 |
| Café em coco | 1980: 630 de 1.753; 1990: 721 de 1.940; 2001: 944 de 2.007 |
| Café beneficiado | 2010: 872 de 1.822; 2025: 666 de 1.361 |
| Café arábica | 2025: 529 de 1.100 |
| Café canéfora | 2025: 199 de 357 |

Os limites das classes mudam pouco na soja (1.700, 2.200, 2.700 e 3.200 kg/ha, iguais) e
mais no café, em que muitos municípios produzem pouco: no beneficiado, de 670, 960, 1.200 e
1.600 para 750, 1.100, 1.300 e 1.700 kg/ha. Alternativas descartadas: um limite por série
(mais difícil de explicar, e as medidas de estabilidade apontam para o mesmo valor em todas)
e um limite relativo, como a área colhida sobre a área do município, que trataria o
problema visual mas não a fragilidade do número. O valor de 100 ha não aparece na página,
porque todo número impresso vem do pacote de dados e ele ainda não está lá; entra no
catálogo no próximo ciclo de dados.

**Três estados que nunca se confundem.** Sem dado é hachura nos dois modos: uma textura,
que não se lê como um tom claro. No coroplético, o zero publicado é o primeiro passo da
rampa, com o rótulo "não produziu", os valores ocupam os outros cinco passos e o
rendimento de área colhida pequena tem o pontilhado; nos círculos, o zero é a ausência de
círculo sobre o tom claro do mapa base. A rampa e os
círculos usam os tons neutros da identidade, sem o marrom e o verde-azulado, que são da
seca e da água. A linha de fonte diz "Municípios sem dado aparecem hachurados, e não como
zero". Um município criado depois do ano mostrado não é "sem dado": tem um estado
próprio, o fundo da página com um contorno tracejado (ver "Produto web: revisão de
experiência"). O valor real da produção começa no primeiro ano deflacionado (1995 na soja e
no milho), e a área plantada em 1988, quando a PAM passou a publicá-la: a linha do tempo de
cada medida começa no seu primeiro ano com dado, e um ano anterior passa para ele com um
aviso (antes, esses anos apareciam hachurados, como se faltasse dado na fonte). O café segue o
contrato: cada série tem os seus anos (em coco até 2001, beneficiado desde 2002, arábica e
canéfora desde 2012), a troca de série traz o ano para dentro da série e a linha do tempo
só percorre os anos dela, então nenhuma visão atravessa 2002. O rendimento é calculado no
navegador, como permite a regra 1 do contrato: produção ÷ área colhida do mesmo município e
ano, em kg/ha. Ele é sem dado se faltar uma das duas, e zero só quando a produção e a área
são zero. No tooltip e na tabela, o número cita a produção com a operação `yield`, e o
teste refaz a conta com a matriz de área.

**Projeção e geometria próprias.** O mapa usa a SIRGAS 2000 / Brazil Albers (EPSG:10857),
a cônica de áreas iguais do IBGE para o país (paralelos −2° e −22°, meridiano −54°): a
área de cada município na tela é proporcional à real, o que importa num mapa em que a cor
cobre a superfície. A malha é decodificada por um leitor próprio do TopoJSON
(`web/src/components/explore/geometry.ts`): cada arco é projetado uma vez, em unidades
fixas do mapa, e redimensionar a tela vira uma transformação afim, sem projetar de novo. A
fórmula é a do d3 (`geoConicEqualAreaRaw`), conferida num teste contra o
`geoConicEqualArea` com os mesmos parâmetros. O motivo é o tempo: com o `geoPath` do d3 e o
`topojson-client`, montar os caminhos levava 337 ms na máquina de desenvolvimento (1,6 s
com a CPU 4× mais lenta), porque cada polígono era projetado três vezes (enquadramento,
desenho e centroide), com reamostragem adaptativa, e tudo se repetia a cada
redimensionamento. Agora a decodificação leva cerca de 50 ms e o preparo dos caminhos
30 ms, fatiados em pedaços de até 12 ms, sem nenhuma tarefa longa na abertura. O
`topojson-client` saiu das dependências. Alternativas descartadas: SVG com 5.571 caminhos
(DOM pesado, e trocar o ano repintaria milhares de elementos) e WebGL (mais código e mais
JavaScript, sem ganho nesse tamanho de malha).

**Desenho em canvas, uma cor por vez, e o próximo ano adiantado.** Cada quadro tem uma
base (o coroplético, ou o mapa neutro sob os círculos) que pinta os municípios agrupados
por cor, num único caminho por cor, o que também elimina as frestas de antisserrilhado
entre vizinhos da mesma classe. As divisas das UFs ganham um halo na cor do fundo, para
aparecerem sobre o escuro e sobre o claro. Um canvas oculto, pintado na primeira passagem
do ponteiro, identifica o município sob o cursor, confirmado por um teste de ponto no
polígono, e os círculos são testados antes dele, do de cima para o de baixo. O município
em destaque é um caminho SVG fino, também com halo, com o contorno do círculo quando há
um, e a triangulação de Delaunay dos pontos representativos dá os vizinhos para as setas
do teclado. O custo de uma base está na rasterização dos preenchimentos, não no desenho em
si. Por isso, durante o play, a base do ano seguinte é desenhada e rasterizada no
intervalo em que o mapa está parado, e um ano com a mesma base do anterior reaproveita o
quadro. Cada passo dura 450 ms: as bases se misturam, e os círculos vão do raio antigo ao
novo, redesenhados a cada quadro. O que pesa num quadro de círculos é a rasterização, que
o navegador faz ao entregar o canvas (no celular simulado, até 45 ms por quadro com os
2.600 círculos da soja). Os círculos de até 1,5 px, que são a maioria, não têm contorno e
são os últimos da ordem, vão todos num único preenchimento. Durante o passo, eles entram
de uma vez, no tamanho novo, numa camada pronta sobreposta aos demais, e só os maiores
mudam de tamanho quadro a quadro. Abaixo de 1,5 px a mudança não se vê, e o último quadro
desenha todos. Com movimento reduzido, o passo é um salto. A linha do tempo nunca começa sozinha.

**Contorno primeiro, no próprio HTML.** No celular, a malha municipal (290 KiB) e a matriz
da soja (189 KiB) levam alguns segundos para chegar. Para a página não ficar vazia nesse
tempo, o contorno das UFs vai no HTML, gerado no build a partir de `geo/states.topo.json`,
no mesmo enquadramento da malha municipal e em unidades inteiras do mapa (5,5 KB com
gzip). A legenda já vinha no HTML. Os dois aparecem na primeira pintura, antes do
JavaScript, e também sem ele, com uma nota explicando que o mapa precisa de JavaScript.
Como as duas malhas são decodificadas no mesmo enquadramento e ajustadas à caixa pela
mesma margem, o contorno cai onde os municípios serão desenhados: um teste compara a caixa
do contorno com a dos pixels pintados no canvas, com tolerância de 3 px. Enquanto isso,
uma etiqueta discreta no centro do mapa diz "Carregando os municípios…", numa região
`role="status"`, com o grupo do mapa em `aria-busy`. Ela só aparece se a espera passar de
300 ms, para o leitor de tela não anunciar cada passo do play, e a barrinha animada fica
parada com movimento reduzido. Alternativa descartada: baixar o `geo/states.topo.json`
(13 KiB) depois que a ilha inicia, o que faria o contorno esperar o JavaScript e mais uma
ida à rede.

**Pré-cargas de dados com prioridade baixa.** A malha municipal e a matriz da visão
padrão são pré-carregadas no `<head>`, para chegarem junto com o script, mas com
`fetchpriority="low"`: as fontes, o CSS e o JavaScript passam na frente, e a primeira
pintura (título, contorno e legenda) não espera por elas. Com prioridade alta, o tempo
observado era o mesmo (LCP de 62 a 69 ms), mas a simulação de rede lenta do Lighthouse
contava os 529 KB dessas duas requisições como dependências do título, e a nota do celular
oscilava entre 0,78 e 0,96 com a máquina livre. Com prioridade baixa, ela ficou em 0,97 nas
três rodadas, e o mapa completo chegou cerca de 0,15 s depois no celular simulado.

**Desempenho medido.** `web/scripts/measure-explore.mjs` serve o `dist/` com gzip e mede
no perfil de celular do Lighthouse (412 px, DPR 1,75, CPU 4× mais lenta, 150 ms de
latência e 1,6 Mbit/s) e num computador sem limitação. Os momentos em que o contorno e o
mapa completo aparecem são os do primeiro quadro de pintura em que eles estão na tela.
O Chromium dos testes não usa GPU, então a rasterização é por software e os números são
pessimistas. A tabela traz a mediana de duas rodadas com a máquina quase livre (carga
média de 1,4 a 2,3). Numa rodada com carga de 0,7, antes da troca de prioridade, o desenho
da base no celular levou 16 ms e o mapa completo 4,1 s.

| Medida | Celular simulado | Computador |
|---|---|---|
| Contorno das UFs e legenda na tela (primeira pintura) | 0,52 s | 0,04 s |
| Mapa completo, círculos da produção | 4,3 s | 0,38 s |
| Mapa completo, coroplético do rendimento (duas matrizes) | 4,9 s | 0,40 s |
| Desenho da base (comandos) | 23 ms | 13 ms |
| Desenho de todos os círculos (2.600 na soja) | 4,4 ms | 2 ms |
| Desenho dos círculos num quadro de transição (só os maiores) | mediana 0,8 ms, p95 3,4 ms | mediana 0,6 ms, p95 1,5 ms |
| Quadros das transições dos círculos (10 anos) | 277, p95 16,8 ms, no máximo 1 de 33 ms | 280, todos ≤ 16,8 ms |
| Quadros das transições do coroplético (10 anos) | 280, todos ≤ 16,8 ms | 280, todos ≤ 16,8 ms |
| Base do ano seguinte, adiantada e rasterizada | 0,25 s | 0,08 s |
| Zoom em Minas Gerais (a maior malha estadual) | 1,5 s | 0,12 s |

Antes da camada dos círculos pequenos, com a máquina carregada, mais da metade dos quadros
das transições dos círculos no celular passava de 33 ms; com a máquina livre, cerca de 2%.

**Lighthouse e a carga da máquina.** O Explorar ficou com desempenho de 0,97 no celular nas
três rodadas (LCP de 911 ms, bloqueio de 194 a 205 ms) e de 0,99 a 1,00 no computador, com
684 KiB transferidos de 700 KiB do orçamento e 89 KiB de JavaScript de 160 KiB. A queda
para 0,84 numa rodada anterior teve duas causas. A primeira foi a carga da máquina: o
Lighthouse mede a velocidade da CPU a cada rodada (`benchmarkIndex`), que estava em cerca
de 1.000 naquelas rodadas e em cerca de 2.260 com a máquina livre, e o bloqueio da thread
principal caiu de 392–624 ms para 200–266 ms. A segunda foi a estimativa do LCP, explicada
no parágrafo das pré-cargas. Para caber no orçamento, a página não carrega a Sans Bold (a
legenda e o tooltip usam tamanho e cor, não peso), os nomes dos municípios só chegam na
primeira interação com o mapa ou a tabela e as malhas detalhadas só ao entrar numa UF.

**Filtros na frase, visão na URL e tabela.** O título é a frase do rascunho, com cada
filtro num `select` nativo dentro dela ("Cultura", "Medida" e "Ano" como nomes
acessíveis), com um indicador de lista (antes, um sublinhado; ver "Produto web: revisão de
experiência") e com a largura da opção escolhida
(`field-sizing`, com medição em JavaScript onde não houver suporte). Nos totais, a frase
pergunta onde ("Onde se produz soja, em toneladas, em 2025"); no rendimento, quanto rende
("Quanto rende a soja, em quilos por hectare, em 2025"), com o artigo de cada cultura e os
mesmos filtros. Em telas estreitas o título diminui com a largura, até o tamanho de título
da identidade, e um teste percorre todas as culturas e medidas a 360 px e falha se a página
ganhar rolagem horizontal. O `select` nativo
funciona com teclado, leitor de tela e toque sem código extra; um menu próprio teria de
reimplementar tudo isso. A visão vai para a URL (`?serie=soja&medida=producao&ano=2025&uf=MT`)
com `replaceState`, sem encher o histórico, e é lida antes de qualquer download, então um
link permanente baixa só os dados da sua visão. O mapa é um grupo focável: as setas
percorrem os vizinhos, Enter abre a ficha, Esc fecha o tooltip (de qualquer ponto da
página, WCAG 1.4.13), e cada município escolhido é anunciado numa região `aria-live`. No
toque, o primeiro toque mostra o município e o segundo abre a ficha. "Ver como tabela"
(hoje a aba Tabela, ver "Explorar: segunda rodada") mostra os mesmos dados da visão, ordenáveis pelo nome ou pelo valor (`aria-sort`), numa
região rolável que recebe foco, com cada nome levando à ficha. O espaço do painel lateral
(série do Brasil e ranking das UFs) e da decomposição área × produtividade fica reservado
para a parte B.

## Produto web: página Explorar, parte B (fase 12)

**Painel na mesma ilha do mapa, sem estado próprio.** O painel lateral (série do território
em foco, número de destaque e ranking das UFs) é um componente da mesma ilha React do mapa:
recebe a visão (série, medida, ano e UF) e duas funções que a alteram, pôr uma UF em foco e
mudar o ano. A visão continua num único lugar, sincronizada com a URL, então escolher um
estado no ranking (clique ou teclado) dá zoom no mapa e atualiza o link permanente sem
duplicar a lógica dos filtros. Alternativa descartada: uma segunda ilha com um estado
compartilhado entre as duas (uma biblioteca de store), que somaria JavaScript e uma segunda
hidratação para o mesmo dado.

**Agregados só dos níveis publicados.** O Brasil vem do `country_total` das matrizes que o
mapa já baixou, sem download a mais; a UF em foco e o ranking vêm de
`places/state/<UF>.json`. Nada é somado a partir dos municípios (regra 1 do contrato). O
rendimento de um território é a soma da produção dividida pela soma da área colhida, com a
mesma área mínima de 100 ha do mapa; a participação de uma UF é o valor dela sobre o do
Brasil no mesmo ponto de `places/country.json`. A procedência ganhou as operações `share` e
`areayield` para conferir esses números, e os formatos `compact` ("165,3 mi") e `brl`
("R$ 315,2 bi") para o número de destaque e o ranking.

**O ranking e o orçamento.** O ranking precisa do total de cada UF, e o pacote só o traz num
arquivo por UF: 27 arquivos, 83 KB com gzip, contra uma folga de cerca de 16 KiB no
orçamento do Explorar. O ranking da visão padrão (soja, produção, último ano) é calculado
no build a partir desses arquivos e vem no HTML; as outras visões baixam os 27 arquivos uma
vez, quando precisam deles e o painel está na tela (no celular, ao rolar até ele). É o mesmo
que o mapa faz com as matrizes, que só chegam ao trocar o filtro. Alternativas descartadas:
somar os municípios no navegador, que fere a regra 1 do contrato; baixar os 27 arquivos
sempre, que levaria a página a cerca de 774 KiB, acima dos 700. A solução definitiva é
publicar os totais por UF junto de cada matriz do Explorar (alguns KB por arquivo, sem
pedido extra), no próximo ciclo de dados.

**Decomposição renderizada no build.** "Mais terra ou mais produtividade?" usa a
decomposição que o pacote publica (`analysis.json`, `growth_decomposition`, nível Brasil):
como ln(produção) = ln(área) + ln(rendimento), as duas parcelas somam o crescimento todo. A
figura é gerada no build (SVG com d3-scale), como as da Análise, e custa cerca de 4 KB de
HTML, contra os 34 KB do `analysis.json` e o código do gráfico, se fosse baixada ao entrar
na tela; também funciona sem JavaScript. Para não pesar na abertura, o navegador só a
desenha quando ela se aproxima da tela (`content-visibility: auto`). Uma parcela pode ser
negativa (a área do café beneficiado encolheu entre 2005 e 2015 enquanto a produção
cresceu), por isso cada período tem duas barras, área e produtividade, saindo do mesmo zero
(antes, uma barra empilhada; ver "Produto web: revisão de experiência"): o que puxou o
crescimento vai para a direita, o que encolheu vai para a esquerda, numa escala comum a
todas as linhas, com traços em 0% e em 100% (o crescimento todo). Cada cultura mostra o período inteiro e os
períodos internos que o pacote traz; o café começa em 2005, depois da quebra de 2002. Área e
produtividade usam dois tons da rampa neutra, porque o marrom e o verde-azulado são da seca
e da água. A tabela alternativa traz as produções e as áreas colhidas nas pontas e as duas
parcelas de cada período.

**Nota junto ao café.** No café, a área aparece com −96% e a produtividade com 196% entre
2005 e 2015: o cálculo está certo, mas parece erro para quem não conhece o método. Uma frase
logo abaixo das barras do café explica que a área colhida diminuiu, com as áreas das pontas
do período inteiro citadas do `growth_decomposition` (regra dos números), e que por isso a
produtividade respondeu por mais do que todo o crescimento. A frase só aparece enquanto os
dados publicados a sustentam (produção em alta e área em queda no período inteiro), e o "em
todos os períodos" só quando vale para cada um deles. O milho de 1995 a 2005 (área −42%) e a
soja de 1975 a 1985 (produtividade −4%) têm o mesmo padrão, mais brando, e ficam explicados
pela frase de leitura da figura ("À esquerda do zero, o fator que encolheu").

**Ajustes da revisão visual.** Três ajustes pedidos na revisão da parte B:

- **Numeração das figuras.** O mapa é a figura principal da página e virou a "Figura 1",
  marcada na legenda do mapa, antes da fonte; a decomposição passou a "Figura 2"
  (`#figura-2`). Dentro da ilha React, a marca vem de `StructuralMark.tsx`, que usa a mesma
  função (`structuralText`) do componente Astro, e o verificador da regra dos números confere
  a ordem das duas. A tabela do mapa continua sem número: ela só existe quando aberta, e um
  número que dependesse disso mudaria a numeração da tabela da decomposição.
- **Número de destaque do painel em Plex Sans Bold**, como o 73% da Análise; a série, o
  ranking, os eixos, os rótulos e a unidade continuam na Mono. O arquivo Latin1 da Sans Bold
  tem 21 KB, três vezes a folga que restava no Explorar. A solução foi um recorte da mesma
  fonte só com os caracteres que os formatos do número de destaque imprimem (algarismos,
  separadores, sinal de menos, "mil", "mi", "bi" e "R$"), com kerning e sem hinting (o número
  é grande): 2.940 bytes em WOFF. Ele é gerado por `scripts/make_web_tokens.py` a partir do
  TTF da identidade, com teste de drift, e entra no CSS como `--font-display-number-subset`.
  A licença OFL trata um recorte como versão modificada e "Plex" é nome reservado, por isso o
  recorte se chama "Atlas Display Number" e mantém os avisos de copyright, marca e licença; um
  teste confere isso. Outro teste, no Vitest, garante que os formatos `int`, `compact` e `brl`
  nunca imprimem um caractere fora do recorte, porque um caractere de fora faria o navegador
  baixar o arquivo inteiro. Alternativas descartadas: o arquivo inteiro, que estoura o
  orçamento; o negrito sintetizado pelo navegador a partir da Regular, que não é a Plex Sans
  Bold; e o WOFF2, que economizaria algumas centenas de bytes, mas exigiria o `brotli` como
  dependência nova (o WOFF usa o zlib da biblioteca padrão).
- **Rótulos das barras.** Cada rótulo fica logo abaixo da própria barra e começa onde ela
  começa (`margin-left` em % da coluna das barras, na mesma escala delas). No celular, a
  coluna dos períodos encolhe para dar espaço às barras; se um rótulo ainda não couber (só a
  soja de 1975 a 1985, a 360 px), ele quebra entre as duas partes, nunca dentro de uma. As
  posições passaram a ter duas casas decimais, o que compensou os bytes das marcações novas.

**Medições.** No Lighthouse, o Explorar ficou com 712.856 bytes transferidos de 716.800
(696 de 700 KiB) e 92 KiB de JavaScript de 160: a parte B somou cerca de 5,0 KB de HTML (o
ranking da visão padrão, a decomposição e a nota do café), 2,7 KB de JavaScript e 3,2 KB do
recorte da fonte. Sobram cerca de 3,9 KiB, e nada novo entra no Explorar até o ciclo de
dados com os totais por UF. Desempenho de 1,00 no computador; no celular, de 0,98 a 0,99 com
a máquina livre e de 0,96 a 0,97 com ela carregada (`benchmarkIndex` de cerca de 1.600, em
vez de 2.200).

## Publicação do site (fase 12)

**Content-Security-Policy: scripts sem `unsafe-inline`, e a concessão do
`style-src-attr 'unsafe-inline'`.** A política vai num cabeçalho HTTP, gerado no build a
partir do próprio HTML publicado, e vale para todas as páginas. Os scripts continuam
bloqueados sem `unsafe-inline`: `script-src` aceita só os arquivos do próprio site
(`'self'`) e o hash sha256 de cada script embutido que o build produz (6 no build atual, na
Análise e no Explorar). Não há `unsafe-inline` nem `unsafe-eval` para scripts, e, sem
`script-src-attr`, atributos de evento como `onclick` também são recusados. Um `<script>` ou
um atributo de evento injetado na página não roda. Os elementos de estilo seguem a mesma
regra: `style-src-elem` aceita as folhas de estilo do site e o hash do único bloco `<style>`
embutido.

A exceção são os atributos `style`: `style-src-attr 'unsafe-inline'`. O motivo é que os
gráficos posicionam barras, rótulos e marcas com atributos `style` gerados no build e pelo
React (696 atributos na Análise e no Explorar, com posições e larguras em porcentagem que
mudam a cada pacote de dados). A alternativa dentro do CSP seria `'unsafe-hashes'` com um
hash por valor distinto: centenas de hashes, acima do limite de 2.000 caracteres por linha
do arquivo de cabeçalhos da Cloudflare, e mudando a cada atualização dos dados. Um nonce não
serve a um site estático, porque exige um servidor que gere um valor novo a cada resposta.
Reescrever os gráficos para posicionar tudo com atributos de SVG, que o CSP não restringe, é
possível, mas é uma reforma à parte, registrada aqui como evolução futura.

O risco aceito é o de injeção de CSS por atributo: quem conseguisse injetar HTML na página
poderia mudar a aparência de elementos (esconder, sobrepor ou deslocar conteúdo). Ele é
limitado por três fatos. Primeiro, não há vetor conhecido de injeção: o site não tem
entrada de usuário refletida no HTML, nem conteúdo de terceiros, e todos os textos vêm do
build e do pacote de dados próprio. Segundo, um atributo `style` não executa código nem lê
dados da página (a exfiltração por seletores de CSS exigiria um bloco `<style>`, que continua
bloqueado). Terceiro, `img-src`, `font-src` e `connect-src` só aceitam o próprio site, então
um `url(...)` num atributo não consegue levar dados para outro servidor. Para navegadores
antigos, sem suporte às diretivas `-elem` e `-attr` (Safari antes do 15.4 e Firefox antes do
108), `style-src` traz `'self' 'unsafe-inline'` como alternativa; os navegadores atuais usam
as diretivas mais específicas e ignoram essa linha.

**Hospedagem e deploy.** O site é um Worker da Cloudflare só com arquivos estáticos, sem
código próprio (`web/wrangler.jsonc`): cada resposta é um arquivo de `dist/` com os
cabeçalhos de `dist/_headers`, e as requisições a arquivos estáticos não contam no limite
de requisições dos Workers (o limite de 20.000 arquivos por versão está longe: são 6.195).
O deploy é um job do `site.yml` que roda em push na `main`, depois do job `site`, e publica o
artefato que esse job acabou de construir e testar (os mesmos bytes, não um build novo). O CI
de Python e dbt não entra na dependência: a regra da `main` já exige os três checks verdes no
PR, e esperar outro workflow com `workflow_run` complicaria sem ganho. Um deploy por vez
(`concurrency` sem cancelamento), o `wrangler` fixado na versão exata do lockfile e sem
telemetria. Desfazer é `wrangler rollback` ou o botão de rollback do painel, em segundos.
Alternativas descartadas: Cloudflare Pages, que a Cloudflare passou a direcionar para os
Workers com static assets; e o build na própria Cloudflare, que publicaria um build diferente
do que os testes viram.

**Prévias por PR.** Cada PR deste repositório ganha uma versão de prévia
(`wrangler versions upload --preview-alias pr-<número>`), em
`pr-<número>-atlas-da-lavoura.<conta>.workers.dev`, sem tocar na versão de produção. O job
roda no evento `pull_request`, e não `pull_request_target`, que daria o token a código vindo
de forks; nos PRs do Dependabot e de forks, que não recebem o token, ele é pulado pela
condição do job, e não falha. Não é check obrigatório. As prévias são públicas, mas levam
`X-Robots-Tag: noindex` por uma regra do `_headers` que vale só para os hosts do
`workers.dev`, conferida pelo próprio job depois do upload. A prévia só funciona depois que
o Worker existe: a Cloudflare recusa um `versions upload` antes do primeiro `wrangler
deploy`, que acontece no merge do PR da publicação. Por isso a prévia desse primeiro PR
falha, sem bloquear o merge.

A prévia também depende do subdomínio workers.dev da conta estar ativo. O workers.dev
desligado no próprio Worker não atrapalha: com `preview_urls: true` explícito, as prévias
funcionam assim, como diz a documentação. No PR #28, o Worker já existia e o subdomínio já
estava registrado, mas o certificado dele ainda não respondia: qualquer endereço sob ele,
inclusive um nome inventado, falhava no aperto de mão do TLS. Sem isso, a Cloudflare não
informou o endereço da prévia ao `wrangler`, que subiu a versão sem imprimir o "Version
Preview Alias URL", e o passo do workflow falhou sem explicação. Durante a investigação o
certificado passou a responder; a mesma execução, rodada de novo sem nenhuma mudança,
imprimiu os endereços e passou na checagem de 200 e `noindex`. Desde então, quando o
`wrangler` não informa o endereço, o workflow para com uma mensagem que diz o que conferir
no painel (as Preview URLs do Worker e o subdomínio da conta).

**Credenciais.** Um token de API da Cloudflare com o mínimo: editar Workers na conta e
editar as rotas de Workers só na zona atlasdalavoura.com.br (o domínio é declarado no
`wrangler.jsonc`, revisado em PR como o resto). Ele fica em dois ambientes do GitHub:
`production`, liberado só para a `main`, e `preview`; o ID da conta, que não é segredo, é uma
variável do repositório. Se o token vazar, basta revogá-lo no painel da Cloudflare e trocar
o segredo.

**Cache.** Os arquivos com nome que muda quando o conteúdo muda (`/_astro/*`, com hash, e
`/data/<versão>/*`, de versão imutável e conferida por sha256) ficam em cache por um ano,
`immutable`. As fontes, sem hash no nome, por 30 dias. O HTML é sempre revalidado
(`max-age=0, must-revalidate`, com ETag, uma ida e volta de poucos bytes): um HTML antigo
guardado por alguns minutos poderia pedir, depois de um deploy, pacotes e dados que a versão
nova já não tem, e a página quebraria.

**Testes contra o mesmo motor da produção.** `npm run e2e` serve o build com `wrangler
dev`, que aplica o `_headers` como a Cloudflare (inclusive na 404 e no redirecionamento da
barra final). Toda a suíte roda sob a CSP, e `e2e/test.ts` reprova qualquer teste em que o
navegador acuse uma violação. Um teste negativo injeta um `<script>` e um `onclick` e confere
que os dois são bloqueados. O teste da regra dos números que simulava um número em
`::before` passou a injetar o estilo pelo CSSOM, porque a CSP agora recusa um `<style>`
injetado, como deve.

**404, robots, sitemap e prévia de links.** A 404 é uma página do site, servida com status
404 para qualquer endereço inexistente (`not_found_handling`), com os caminhos principais e
a busca de municípios. O `robots.txt` libera tudo e aponta o sitemap, que lista só as páginas
prontas. Cada página tem canonical e as tags Open Graph e Twitter. A imagem de prévia (1200 ×
630) é desenhada pelo próprio componente do gráfico da Análise, numa página interna que só
existe quando `ATLAS_OG=1`, renderizada pelo Playwright (`npm run og-image`), que confere a
procedência dos números antes de salvar o PNG; um teste falha quando a imagem é de uma versão
de dados diferente da do ponteiro.

**Páginas em construção.** `web/src/lib/site-pages.ts` registra o estado de cada página.
As inacabadas (Municípios, as fichas e Método) mostram um aviso que diz o que falta e onde
olhar enquanto isso, levam `noindex` e ficam fora do sitemap; quando uma página fica pronta,
a mesma mudança troca o estado, retira o aviso e a coloca no sitemap.

**Verificação depois do deploy.** `verify-site.yml` roda depois de cada deploy e sob
demanda: http e www redirecionam para https://atlasdalavoura.com.br mantendo caminho e query,
os certificados valem por mais 14 dias, as páginas, o robots, o sitemap e a imagem respondem,
a 404 responde 404, cada página traz os cabeçalhos de segurança e de cache, e cada script
embutido do HTML que a Cloudflare de fato entrega está na CSP. Essa última checagem pega um
script injetado no caminho (ofuscação de e-mail, Rocket Loader, análise automática), que a CSP
bloquearia e quebraria a página. O `robots.txt` servido também é comparado byte a byte com
o que o build gera (`robotsTxt()` em `web/src/lib/site-pages.ts`), o que pega um bloco
acrescentado no caminho, como o `robots.txt` gerenciado da Cloudflare. Por fim, um navegador
abre a Análise e o Explorar e exige zero violações e zero erros.

**HSTS.** Começou com um dia (`max-age=86400; includeSubDomains`), para que um erro de HTTPS
no começo não prendesse os visitantes por muito tempo, e subiria para um ano depois de uma semana
de verificações verdes. O `includeSubDomains` exige HTTPS em todo subdomínio, o que vale para o
www (redirecionado pela Cloudflare) e para o dbt docs (GitHub Pages com HTTPS obrigatório). O
preload fica para uma decisão separada, porque sair da lista dos navegadores leva meses.

O site está no ar desde 2026-11-18, sem problema de HTTPS, e as verificações depois de cada
deploy passaram. Em 2026-11-28, o HSTS subiu para um ano (`max-age=31536000;
includeSubDomains`, sem preload). Antes da troca, foi conferido que os subdomínios que o
`includeSubDomains` alcança respondem em HTTPS: o docs.atlasdalavoura.com.br responde 200 em
HTTPS, com certificado válido por mais 79 dias e renovado pelo GitHub, e o seu HTTP redireciona
(301) para HTTPS; o www tem certificado válido e redireciona para o domínio principal. A
verificação do site no ar passou a exigir o valor exato (`HSTS_VALUE` em
`scripts/make-headers.mjs`), nas páginas e nos arquivos, o que também recusa um preload
acrescentado por engano.

**Domínio, DNS e DNSSEC.** O domínio atlasdalavoura.com.br continua registrado no
registro.br, mas o DNS passou para a Cloudflare (2026-11-17): o domínio próprio de um Worker
só existe numa zona da Cloudflare, e o apex não aceita CNAME para um host de fora. A troca
seguiu a ordem que não quebra a validação: o registro.br retirou o DS antigo antes de
delegar aos servidores da Cloudflare (cerca de duas horas depois); com a delegação ativa, a
Cloudflare passou a assinar a zona (algoritmo 13), o DS foi recalculado a partir da chave
publicada e conferido campo a campo contra o do painel, e só então cadastrado no registro.br.
Manter o DS antigo durante a troca faria os resolvedores que validam DNSSEC recusarem o
domínio, porque a chave nova não bateria com ele. Resultado conferido com `dig` e `delv` nos
resolvedores públicos: respostas com o selo `ad`, "fully validated". O domínio não envia
e-mail, e a zona diz isso: MX nulo, SPF `-all` e DMARC `p=reject`, o que impede o uso do
nome em e-mails forjados.

**Ajustes da zona.** HTTPS obrigatório e TLS 1.2 no mínimo. Ficam desligados os recursos
que alteram o HTML no caminho ou injetam scripts, que a CSP bloquearia: ofuscação de e-mail,
Rocket Loader, Bot Fight Mode (injeta detecções em JavaScript que não podem ser desligadas),
AI Labyrinth e a análise automática do Web Analytics. O Bot Preference Sync também fica
desligado: com qualquer política de robôs de IA em bloqueio, ele acrescenta um bloco ao
nosso `robots.txt`, e o arquivo publicado deixaria de ser o versionado e testado. As
políticas de IA estão em permitir; recusar o uso para treino, se um dia fizer sentido, é uma
decisão de conteúdo e entra no próprio `robots.txt`.

**www.** O `www` é um registro `AAAA` para `100::` (endereço reservado para descarte) com o
proxy da Cloudflare, e uma regra de redirecionamento responde na borda, antes de qualquer
origem: `301` para `https://atlasdalavoura.com.br` com o mesmo caminho e a mesma query, por
`http` e por `https`, num salto só. O modelo pronto de "www para o domínio" foi descartado
por uma regra com expressão própria, que cobre os dois esquemas e não depende de padrão
curinga.

**dbt docs em docs.atlasdalavoura.com.br.** O dbt docs continua no GitHub Pages, publicado
pelo `docs.yml`, agora com o domínio do projeto. O domínio foi verificado na conta do GitHub
(registro TXT de desafio, mantido na zona), o que impede outra conta de publicar um site do
Pages em qualquer subdomínio dele. O `docs` é um CNAME para `alveshenriique.github.io` sem o
proxy da Cloudflare: o GitHub só emite o certificado (Let's Encrypt, renovado por ele) se o
nome apontar direto para os seus servidores, e a verificação depois do deploy confere esse
certificado. HTTPS obrigatório no Pages, e o endereço antigo
(`alveshenriique.github.io/atlas-da-lavoura/`) redireciona para o novo. Como o Pages é
publicado por workflow, o domínio fica nas configurações do repositório, sem arquivo `CNAME`.

## Produto web: revisão de experiência (fase 12)

Seis correções pedidas na revisão do site publicado e, na revisão dos prints, mais três ajustes e uma correção achada ao conferir os dados (a área plantada antes de 1988). Os testes seguem a [estratégia de testes](#estratégia-de-testes): as correções que mostravam uma informação errada ganharam teste de regressão; as de design e de texto ficaram com a revisão visual, com prints antes e depois.

**Ranking numerado pela posição.** No Google Chrome, depois de trocar a visão (por exemplo, da soja para o café arábica de 2012), a numeração do ranking ficava velha: o React move as linhas no lugar, e o navegador não renumerava os itens que mudaram de posição ("6. Minas Gerais", o lugar de Minas na soja). O Chromium dos testes não tinha o erro, então ele só apareceu no navegador de verdade. Cada item agora leva a própria posição (`<li value>`), e a regra dos números estruturais aceita um `value` só quando ele é a posição do item (1, 2, 3…): qualquer outro número continua recusado. O teste troca a visão e confere que cada posição é a do ranking dos arquivos de UF. A alternativa de recriar a lista a cada troca (uma `key` nova) também resolveria, mas dependeria de o navegador numerar certo uma lista nova, sem nada que o teste pudesse conferir.

**Valor da produção a partir de 1995.** Antes, os anos anteriores apareciam hachurados, com "sem dado" no painel e no ranking, o que sugeria uma falha na base quando é uma decisão de método (a hiperinflação e as trocas de moeda impedem uma deflação confiável antes do real). Agora a linha do tempo dessa medida vai do primeiro ano do valor ao último (`yearRange` em `lib/explore-view.ts`); um link ou uma troca de medida para um ano anterior passa para esse primeiro ano e o diz numa linha de status ("o mapa passou de 1975 para 1995"), e uma frase junto à legenda explica por que o valor começa ali. "Sem dado" fica para a ausência real na fonte. Os testes conferem que os municípios sem valor no primeiro ano são exatamente os nulos do arquivo, separados entre os que ainda não existiam e os sem dado (abaixo).

**Área plantada a partir de 1988.** Ao conferir os nulos de todas as matrizes, apareceu o mesmo caso do valor: a PAM só publica a área plantada (e, no café, a área em produção) a partir de 1988; antes, o IBGE informa "..." para todos os municípios, e o mapa mostrava esses anos inteiros como "sem dado". O primeiro ano de cada medida passou a vir dos dados: é o primeiro ano em que algum município da matriz tem valor, calculado no build (`measureFirst` em `pages/explorar.astro`) e citado no aviso pela operação de procedência `firstyear`, que o teste recalcula do arquivo. Assim, o valor começa em 1995 e a área plantada em 1988 pela mesma regra, cada um com a sua frase ("antes disso, a PAM publicava só a área colhida"). O teste, que antes olhava só o valor, agora percorre todas as séries e medidas e exige que a linha do tempo ofereça só anos em que o arquivo tem algum valor: um teste assim teria pegado a área plantada desde o começo.

**Municípios que ainda não existiam.** Grandes áreas do Mato Grosso, do Pará e do Tocantins apareciam hachuradas em 1995 como "sem dado", mas eram municípios criados depois. O pacote já traz o primeiro ano de cada município na PAM (`first_pam_year` em `municipalities.json`), e os dados confirmam a leitura. Antes desse ano, todas as células das culturas são "..." (30.176 por cultura), e o pacote não tem nenhum valor. A contagem de municípios existentes a cada ano bate com a do IBGE: 3.974 em 1980, 4.492 em 1991 contra 4.491, 5.505 em 2000 contra 5.507 e 5.562 em 2007 contra 5.564, pelo Atlas Nacional do Brasil 2010. No valor da soja de 1995, dos 631 municípios sem valor, 598 ainda não existiam, 26 não têm dado na fonte e 7 nunca aparecem na PAM. Esses 7 são municípios urbanos antigos, como Diadema e São Caetano do Sul, e continuam "sem dado".

O mapa ganhou um estado próprio: o fundo da página dentro de um contorno fino e tracejado, mais discreto que a hachura, com o mesmo tom dela e nenhuma cor nova. A legenda diz "município ainda não existia", a tabela diz "ainda não existia" e o tooltip acrescenta que o território fazia parte de outro município. O teste confere que os municípios marcados assim são exatamente os de primeiro ano posterior ao ano mostrado, nas contagens do Brasil em três séries e, município por município, na tabela do Mato Grosso. O limite conhecido é Pinto Bandeira (RS), instalado em 2001, extinto em 2002 e reinstalado em 2013: de 2002 a 2012 ele aparece como "sem dado", porque a regra só olha o primeiro ano.

O `municipalities.json` (64 KB com gzip) é baixado só quando o ano mostrado é anterior ao último primeiro ano do pacote, 2025. A visão padrão, a da última safra, desenha sem ele, como antes. O mesmo arquivo já era baixado para os nomes no tooltip e na tabela. Foram descartadas três alternativas:
- pôr os primeiros anos no HTML, que custaria de 1,5 a 2,1 KB em toda visita, quase toda a folga do orçamento;
- uma hachura mais clara, porque duas texturas parecidas se confundem;
- o fundo da faixa, que não se distingue do "não produziu".

**Números da legenda no formato do painel.** A legenda do valor mostrava "5.000.000" sob "em mil R$ de 2025", e o painel, "R$ 5,4 bi". As referências dos círculos agora usam o formato do painel para números redondos (`short` e `shortbrl` em `lib/format.ts`: a unidade a partir de mil e sem a casa decimal zero, "R$ 5 bi", "R$ 200 mi", "100 mil", "2 mil"). O título da legenda do valor passou a "em reais de 2025". Os valores continuam vindo dos arquivos, pela operação `circle:k` da procedência, agora com esses formatos. O rendimento segue em números inteiros ("2.800"), porque abreviar não ajuda em quilos por hectare. O tooltip e a tabela também ficam com o número exato.

**Filtros na frase do título.** O sublinhado lembrava um link e precisava da frase de instrução ao lado. Cada filtro ganhou um indicador de lista (uma pequena seta, desenhada com bordas, porque a CSP não aceita imagens em `data:`), o fundo da faixa sob o ponteiro e um contorno visível no foco do teclado, só com cores que a identidade já tem. A frase de instrução saiu, e o título passou a ocupar dez colunas, para a frase mais longa continuar em duas linhas. A ponta da seta toca o fim da caixa do filtro, para a vírgula depois dele ficar colada, como depois de uma palavra. (Substituído na segunda rodada do Explorar por uma barra de controles com rótulos.)

**Decomposição com duas barras.** A barra empilhada com uma parte negativa era correta, mas parecia erro. Cada período agora tem duas barras, área e produtividade, saindo do mesmo zero, cada uma com o próprio sinal e o próprio rótulo, logo depois da ponta da barra (ou do zero, numa barra que vai para a esquerda). O teste confere que cada barra vai para o lado do zero que o sinal do dado indica e que o rótulo fica na linha da sua barra. (Substituído na segunda rodada do Explorar pelas variações em porcentagem.)

**Número de destaque do painel.** A unidade "t de café beneficiado" aparecia grande e quebrava o número em duas linhas. Ao lado do número fica só a unidade curta ("t"), pequena e na cor secundária; o que ela mede vai para a linha de baixo ("Produção, em t de café beneficiado") e a série, para a linha de cima ("Brasil · café arábica · 2012").

**Método: a data por extenso.** "Versão dos dados 2026.11.10, gerada em 10/11/2026" repetia a data. A página diz "Dados publicados em 10 de novembro de 2026" (formato `longdate`, lido do `catalog.json`), e a versão técnica fica só no rodapé.

**Verificação pede as páginas como um navegador.** O beacon do Web Analytics que a Cloudflare injeta só aparece para pedidos que aceitam HTML, e a verificação pedia as páginas com o `Accept` padrão do Node: só o navegador do fim da verificação o pegou. Agora as páginas são pedidas com os cabeçalhos de um navegador, qualquer script de outra origem reprova a página, e o HTML precisa ter um ETag que responda 304 (a injeção no caminho tira o ETag, e sem ele o navegador baixa a página inteira a cada visita).

**Orçamento.** As correções acrescentaram 1.078 bytes ao Explorar: 654 na primeira rodada e 424 na segunda. No Lighthouse, ele ficou em 714.090 de 716.800 bytes, com folga de cerca de 2,6 KiB. O JavaScript ficou em 94.819 bytes. O Explorar continua congelado até o ciclo de dados com os totais por UF.

## Produto web: faixa de apresentação da página inicial (fase 12)

Um teste com uma pessoa leiga mostrou que a página inicial não dizia o que é o Atlas nem o que dá para fazer nele: ela começava direto pelo achado. Seguindo o modelo do Our World in Data e as diretrizes de página inicial do Nielsen Norman Group (dizer o que é o site e o que se pode fazer nele), uma faixa curta, com o fundo das faixas de destaque, entra entre o cabeçalho e a abertura da análise. Ela tem duas partes:
- uma frase de apresentação: "O Atlas da Lavoura mostra quanto se produziu de soja, milho e café em cada um dos 5.571 municípios do Brasil, de 1974 a 2025, com dados oficiais do IBGE e, para a soja e o café, o clima de cada dia desde a safra de 1981"; os quatro números vêm do `catalog.json`, pela regra dos números. O clima diz a que culturas se aplica, para não sugerir clima em todo município (regra de validade: só produtores de soja e de café). O ano é o primeiro ano de safra com clima (`parameters.climate_first_harvest_year`), porque o pacote não publica o primeiro dia da série diária (1980, que só serve à janela da safra de 1981);
- uma linha de ações: "Ver o mapa dos municípios", "Ver o seu estado no mapa" e "Ler a análise: seca e soja".

Das três versões propostas, foi escolhida a que diz o que é, o que cobre e de onde vêm os dados. O subtítulo da abertura repetia a faixa ("A produção agrícola municipal do IBGE desde 1974, cruzada com o clima diário de cada município") e passou a falar só da análise: "O rendimento da soja de cada estado, safra a safra, em relação à tendência, nos anos com e sem seca na floração e no enchimento dos grãos". A versão com o resultado do clima repetiria o título logo abaixo e ficaria perto da linha entre associação e causa. A frase de efeito curta perdia a fonte.

Enquanto a ficha do município está em construção, a segunda ação leva ao Explorar no controle que escolhe a UF (`/explorar/#foco`), e não à busca, para não levar a pessoa leiga a uma página inacabada. Ela volta a ser "Procurar o seu município" quando a página Município ficar pronta. No Explorar, o controle marcado pelo link ganha o fundo da faixa e uma borda mais forte (`:target`), sem imitar o contorno de foco do teclado. O Explorar passou a manter o fragmento da URL ao gravar a visão nela: antes, o `replaceState` descartava o `#foco`, e a marcação dependia de o navegador manter o alvo depois disso.

No computador, a faixa usa duas colunas da grade: a frase à esquerda (colunas 1 a 7, com a medida de leitura) e as três ações à direita (colunas 9 a 12), empilhadas. Na primeira versão, com as ações numa linha abaixo da frase, o lado direito ficava vazio, e a faixa era mais alta. Cada ação é uma linha própria, com seta, área clicável de pelo menos 2 rem, o fundo da página sob o ponteiro e contorno visível no foco do teclado, só com cores da identidade. A seta é desenhada com bordas, porque o caractere da seta não está nos subconjuntos das fontes. A faixa tem 126 px a 1.440 px de largura (147 na primeira versão), e o achado termina a 563 px de altura, dentro da primeira tela a 900 px e também a 768 px. No celular, tudo fica empilhado, com as ações uma por linha, mais fáceis de tocar, e o 73% fica perto do fim da primeira tela, o que foi aceito.

Os testes cobrem o que é contrato e propósito de produto. Cada ação leva ao lugar que promete: o achado, o controle de UF do Explorar (ainda marcado depois que a ilha grava a visão na URL) e o mapa. A faixa fica acima do achado, e o achado continua na primeira tela a 1.440 e 1.280 px. Os números da frase entram no teste de procedência da página. A página inicial ganhou 426 bytes (132.906 no Lighthouse), e o Explorar, 72 (714.162 de 716.800).

## Produto web: Explorar, segunda rodada (fase 12)

Três mudanças pedidas depois de ver a página com leitores leigos. Todas seguem a [estratégia de testes](#estratégia-de-testes).

**Barra de controles no lugar dos filtros no título.** A frase com os filtros embutidos não ficou clara, mesmo com as setas: os termos pareciam texto, e não escolhas. O título continua uma frase ("Onde se produz soja, em toneladas, em 2025"), mas só lê a visão escolhida. O ano dela cita o arquivo de dados. Uma barra de seletores nativos (`select`) com rótulos visíveis, Cultura, Medida, Ano e Foco, escolhe a visão (veja o layout logo abaixo). O nome de cada seletor vem do próprio rótulo, então o leitor de tela diz o mesmo que se vê, e o teclado funciona como em qualquer formulário. O Foco, que ficava sozinho acima do mapa, entrou na barra: ele também escolhe a visão, e deixá-lo à parte criaria dois lugares de filtro. O `#foco` continua nele, então o link "Ver o seu estado no mapa" da página inicial segue funcionando. Os filtros são leves: rótulo pequeno acima, o valor em texto maior com uma seta e só um fio embaixo, sem caixa. O fundo da faixa aparece sob o ponteiro, e há contorno visível no foco do teclado, só com cores da identidade. A página do município vai reaproveitar esse padrão.

**Layout: painel ao lado do título e uma barra só sobre a figura.** Na primeira versão, título, filtros e abas formavam três faixas, que empurravam metade do mapa para baixo da primeira tela, e a coluna da direita ficava vazia até cerca de 385 px. Agora:
- o painel sobe até o topo do conteúdo, alinhado com o título, e o número de destaque fica na altura da pergunta;
- abas e filtros dividem uma barra logo acima do mapa, com "Mapa | Tabela" à esquerda e os quatro filtros à direita, e a barra quebra de forma natural em telas menores;
- o mapa ocupa toda a largura da sua coluna, porque é a peça principal da página.

A 1440×900, o mapa ia de 443 a 1.155 px de altura e agora vai de 363 a 1.074 px, com os mesmos 787 px de largura: 537 dos 711 px de altura (75,5%) ficam na primeira tela. Numa primeira versão, a largura acompanhava a altura da tela (`min(100%, (100svh − 23,5 rem) / proporção)`), para o mapa caber inteiro na primeira tela. Ele ficava com 579 px de largura e deixava espaço vazio na coluna, e a regra foi descartada na revisão. A legenda dimensiona os círculos pela largura do contêiner, e o contêiner é a figura, da largura do mapa. Os círculos da legenda continuam do tamanho dos círculos do mapa, e o teste que confere isso continua passando.

No celular, a ordem fica: título, número do painel, filtros dois por linha, abas, mapa, e só depois a série e o ranking. Para isso, o painel é dividido em cabeçalho e corpo e usa `display: contents`, com cada parte posicionada por `order`. Como o painel não tem caixa própria no celular, o observador que carrega os arquivos dos estados passou a observar o corpo dele.

O teste novo confere três posições com propósito de produto: a 1440×900, o mapa ocupa a largura da coluna, começa dentro da primeira tela e mostra pelo menos três quartos da altura sem rolar; o número do painel fica ao lado da pergunta do título; e a ordem no celular. O teste do contorno passou a rodar em 1440×900. Numa tela baixa, o mapa fica estreito, e as ilhas oceânicas do contorno ocupam menos de um pixel no canvas, abaixo da opacidade que o teste conta. O teste confere que o título não tem controles, que cada seletor tem rótulo visível e que uma escolha pelo teclado chega ao título e à URL.

**Abas Mapa e Tabela.** O botão "Ver como tabela" abria a tabela longe dele, depois da linha do tempo, e a pessoa achava que nada tinha acontecido. Agora há duas abas sobre a figura, no padrão do Our World in Data e no padrão de abas da WAI-ARIA: `tablist`, `aria-selected`, painéis com `aria-labelledby`, setas, Home e End trocam de aba. A tabela aparece no mesmo espaço e no mesmo tamanho do mapa, com as linhas rolando numa região própria. A aba ativa fica marcada por uma barra na cor do texto. Com a tabela aberta, a lista de símbolos da legenda some, mas as notas que valem para os dados (por exemplo, "O valor da produção começa em 1995") ficam. O teste confere a troca pelo teclado, a aba marcada e a tabela começando no ponto onde o mapa estava, que era a queixa.

**Decomposição: quanto cada fator mudou.** A parte de cada fator no crescimento era correta, mas abstrata para um leitor leigo, e o café (área −96%, produtividade +196%) achatava a escala de todos os outros. A figura passou a mostrar, para cada período, quanto variaram a produção, a área colhida e a produtividade, em porcentagem: fim ÷ início − 1, sobre as médias de três anos das pontas. Cada número é citado pela nova operação de procedência `change`, que lê o `start_…` e o `end_…` do mesmo período.

A escala linear também tem um caso extremo: de 1975 a 2024, a produção de soja variou +1.493% e a de milho +670%, contra no máximo +108% nos períodos de cerca de dez anos. Por isso só os períodos de cerca de dez anos são barras, numa escala comum às três culturas. O período inteiro de cada cultura fica escrito numa linha acima das suas barras.

Cada período tem três barras a partir do mesmo zero: a produção (o resultado) mais fina, no passo mais escuro da escala, e a área e a produtividade mais grossas, em dois passos mais claros. Toda barra traz o nome e o valor ao lado, então a cor não é a única pista. O texto ao lado diz só a leitura, decidida pelos dados: qual fator cresceu mais na soja e no milho e, no café, que a área encolheu. Os números ficam na figura. A nota do café explica que a produção cresceu porque a produtividade subiu mais do que a área caiu. A decomposição em partes continua na tabela da figura.

O formato `pct` passou a agrupar milhares ("1.493%", e não "1493%"). O teste recalcula cada variação do `analysis.json` e confere que a barra vai para o lado do zero que o sinal do dado indica.

**Orçamento.** O Explorar fecha em 715.778 de 716.800 bytes no Lighthouse local, com folga de cerca de 1 KB. O ajuste de layout não aumentou a transferência: a seta passou para a própria `label`, sem os `<span>` extras, e saíram um CSS sem uso e a regra que limitava a largura do mapa. A medição no ar está na seção seguinte. Desse aumento:
- a decomposição custa cerca de 0,7 KB com gzip;
- a barra de controles e as abas, cerca de 0,2 KB;
- o JavaScript, 87 bytes, porque a medição da largura dos filtros saiu;
- o ícone do site, cerca de 1 KB, uma requisição por página (ver "Ícone do site").

A folga pequena reforça o congelamento do Explorar até o ciclo de dados com a matriz por ano.

## Ícone do site (fase 12)

O ícone é "abaixo da tendência", tirado do gráfico do achado: barras em torno de uma linha de base, e a de seca abaixo dela. O desenho fica numa grade de 64 × 64 com cantos arredondados (raio 14). A versão grande, a partir de 32 px, tem quatro barras e a linha de base, e a terceira barra, na cor da seca, desce abaixo da linha. A versão pequena, de 16 px, tem três barras mais largas e nenhuma linha de base, porque a 16 px uma linha de 1,5 unidade some.

As cores vêm de `identity.ICON`, uma variante por tema do navegador:
- **Tema claro:** fundo na cor do texto do tema claro, barras no passo claro da escala sequencial e linha de base no neutro.
- **Tema escuro:** as cores se invertem, com fundo claro e barras escuras.

A barra de seca usa a variante escura da cor da seca (#a36c22) nas duas versões. A variante clara (#895819) tem contraste de 2,85:1 sobre o fundo escuro do ícone, abaixo do mínimo de 3:1 para elementos gráficos. A regra da identidade é que a variante de uma cor acompanha o fundo em que ela está. O verificador da identidade (`check_icon`) confere cada elemento contra o fundo do ícone nas duas variantes:

| Variante | Barras | Seca | Linha de base | Distância seca × barras |
|---|---|---|---|---|
| Clara | 14,7:1 | 3,85:1 | 5,5:1 | 44 |
| Escura | 14,5:1 | 3,85:1 | 4,8:1 | 41 |

A distância é a menor em CAM02-UCS entre visão normal e as três deficiências simuladas. Um teste negativo põe a seca clara no fundo escuro e espera a falha.

Os arquivos são gerados por `scripts/make_web_icons.py` a partir do `identity.py`, sem cores escritas à mão. O teste `tests/test_web_icons.py` falha se eles divergirem: compara o texto do SVG e os pixels dos bitmaps, e não os bytes, que mudam com a versão do Pillow. São três arquivos:
- **`favicon.svg`:** traz as duas versões e as duas variantes. Um CSS dentro do próprio SVG escolhe a versão pequena até 24 px de largura e a variante escura sob `prefers-color-scheme`. As barras de cada cor são um único `path`, com classes de uma letra, e o arquivo tem 655 bytes.
- **`favicon.ico`:** a versão grande clara em 32 px, de reserva para navegadores sem ícone em SVG.
- **`apple-touch-icon.png`:** a versão grande clara em 180 px, sem cantos arredondados, porque o iOS arredonda sozinho.

O layout comum declara os três arquivos. O estilo dentro do SVG fica sob a CSP do site quando o arquivo é aberto, então o gerador do `_headers` passou a calcular o hash dos blocos `<style>` dos arquivos SVG, como já fazia com os do HTML. O teste abre o SVG sob a política e não aceita nenhuma violação; sem o hash, ele falha. Os ícones ficam em cache por um dia, como a imagem de prévia. Cada página baixa o `favicon.svg`, cerca de 1 KB com os cabeçalhos, e todas seguem dentro do orçamento.

## Orçamento do Explorar medido no ar (fase 12)

O orçamento era conferido só localmente, pelo Lighthouse CI. Ele serve o build com o próprio servidor, com gzip e sem aplicar o `_headers`. Em 2026-11-20, a transferência do Explorar foi medida no site no ar, com o Google Chrome, sem cache e na visão padrão, contando cabeçalhos e corpo de cada resposta. A versão publicada, a da `main` antes desta rodada, transferia 743.531 bytes. A mesma versão medida localmente dava 714.162. O orçamento é de 716.800 bytes, então o site no ar já passava dele em cerca de 27 KB.

A diferença vem de três fontes:
- **Compressão:** a Cloudflare responde ao Chrome com zstd no nível 3, que comprime pior que o gzip local: +5,3 KB na malha, +5,6 KB na matriz e +2,8 KB no React.
- **Cabeçalhos:** cada resposta leva cerca de 1,3 KB, porque a CSP e os outros cabeçalhos de documento vão também nos dados, fontes e JavaScript. Localmente são cerca de 0,3 KB. Em 13 requisições, isso soma cerca de 13 KB.
- **Ícone:** sem ícone declarado, o Chrome pedia `/favicon.ico` e recebia a página 404, quase 5 KB. O ícone do site resolve isso.

A malha nacional (326 KB no ar) e a matriz do ano padrão (213 KB) são três quartos da página. Em seguida vêm o React (69 KB) e as três fontes (65 KB). As decisões, de 2026-11-20:
- **Entrega e medição no ar (aprovada, num PR próprio):** os cabeçalhos de documento (CSP e afins) passam a ir só no HTML e no SVG. A zona passa a preferir brotli, se a regra de compressão valer para as respostas do Worker, o que precisa ser confirmado antes. Medido, o brotli no nível 5 deixaria a malha em 302 KB e a matriz em 201 KB. A verificação depois do deploy passa a medir a transferência real do Explorar e das outras páginas no ar, por enquanto como aviso.
- **Matriz por ano (aprovada, no ciclo de dados):** a visão padrão passa a baixar só o ano que mostra. Só a coluna de 2025 tem 8.084 bytes com gzip, contra 194.806 da matriz inteira, cerca de −200 KB. Os outros anos carregam conforme a linha do tempo pede. Os totais do Brasil por ano (383 bytes) vêm junto. Entram no mesmo ciclo o `collected_at` e os totais por UF. O ponto representativo sai do ciclo: o cálculo no navegador fica, porque publicá-lo acrescentaria bytes e só pouparia o código do cálculo.
- **Preact no lugar do React (descartada):** pouparia cerca de 55 KB, segundo a documentação do Preact, mas com a matriz por ano a folga volta e o React fica.

O Explorar segue congelado, mas o gatilho para descongelar passa a ser a matriz por ano, e não os totais por UF. Os totais por UF só ajudam nas outras visões, que hoje baixam os 27 arquivos dos estados.

**Ordem (corrigida pelo usuário no mesmo dia):** num primeiro momento, o ciclo de dados com a matriz por ano subiu para antes da página do município. Ele voltou para depois das páginas. O excesso de cerca de 4% sobre o orçamento é uma melhoria de desempenho a fazer, e não um erro que bloqueia o trabalho. A ordem fica: (1) a branch do Explorar, segunda rodada, e do ícone; (2) o PR da entrega e do orçamento medido no ar; (3) as páginas Município e Método e a parte B da Análise, cada uma com uma rodada de revisão; (4) o ciclo de dados com a matriz por ano, o `collected_at` e os totais por UF; (5) a lista de acabamento, a revisão da paleta e o fechamento. O Explorar segue congelado até o item 4, que continua sendo o gatilho.

## Entrega e orçamento medido no ar (fase 12)

Esta seção põe em prática a opção C da seção anterior.

**Cabeçalhos de documento só nas páginas e no SVG.** A CSP, a Referrer-Policy, a Permissions-Policy, o X-Frame-Options e o Cross-Origin-Opener-Policy só valem para um documento: são regras que o navegador aplica ao que a página carrega, incorpora ou abre. Antes, iam em todas as respostas. Agora o `_headers` os retira (`! Nome`) dos dados, das fontes, dos pacotes de JavaScript e CSS e das imagens (`/_astro/*`, `/data/*`, `/fonts/*`, `/og/*`, `/favicon.ico`, `/apple-touch-icon.png`). O `favicon.svg` continua com todos, porque um SVG aberto sozinho é um documento (o estilo dele está na CSP). O HSTS, o `nosniff` e o `Cache-Control` continuam em todas as respostas: o HSTS vale para o domínio em qualquer resposta HTTPS, e o `nosniff` é justamente o que protege os arquivos que não são documentos. Os testes sob o `wrangler dev` conferem as duas metades, e a verificação depois do deploy também. Uma consequência aceita: um endereço inexistente dentro desses caminhos (por exemplo, `/data/x`) recebe a página 404 sem a CSP. Ela é uma página estática do próprio site, que não reflete nada do endereço.

A economia depende do protocolo. Em HTTP/2, a Cloudflare comprime os cabeçalhos repetidos na mesma conexão (HPACK), e cada resposta de arquivo custava cerca de 350 bytes além do corpo. Em HTTP/3, cada uma custava cerca de 1,3 KB, porque os cabeçalhos não se repetiam de forma compacta.

**Orçamento medido no ar.** A verificação depois de cada deploy (`scripts/verify-site.mjs`) passou a medir a transferência real das quatro páginas principais. Ela usa um navegador sem cache, com os cabeçalhos e a compressão que a Cloudflare escolhe, até a rede ficar parada; no Explorar, depois de o mapa ser desenhado. O resultado é comparado com os orçamentos de `scripts/budgets.mjs`, a fonte única (desde 2026-11-29, o `lighthouserc.desktop.json` tem os limites locais calibrados por eles; veja "Limites locais calibrados pelo ar"). No começo, uma página acima do orçamento gerava só um aviso, porque o Explorar estava cerca de 2 a 4% acima no ar, e o plano era passar a reprovar depois do ciclo de dados com a matriz por ano. A regra de compressão (abaixo) trouxe o Explorar para 95,6% do orçamento. Desde 2026-11-21, uma regra cumprida passa a ser exigida: `BUDGET_WARNS_ONLY` é `false`, e uma página acima do orçamento reprova a verificação. A folga do Explorar continua pequena até a matriz por ano.

**Orçamento local e no ar: a diferença fica documentada.** O Lighthouse local serve o build com o próprio servidor, com gzip e sem o `_headers`. O visitante recebe outra compressão, escolhida pela Cloudflare conforme o navegador, e cabeçalhos maiores. Reproduzir isso localmente exigiria imitar a compressão da Cloudflare, que não é documentada (nem os níveis, nem a ordem dos algoritmos para respostas de um Worker), e o número local pareceria mais exato do que é. Por isso o Lighthouse local continua como uma aproximação rápida, que reprova o PR antes do merge, e a medição no ar é a referência. Em 2026-11-20, antes desta mudança, o Explorar transferia 715.778 bytes no Lighthouse local e 734.355 no ar (+2,6%); as outras páginas, de 0,8% a 3,1% a mais no ar.

**Compressão: gzip preferido na zona.** A documentação da Cloudflare não diz se uma Compression Rule da zona vale para as respostas de um Worker com static assets: a página das regras fala só em "responses from Cloudflare's global network", e as páginas dos Workers não tratam de compressão. No plano Free, o padrão é o zstd, que o Chrome aceita e recebia. Medidos no ar, os oito recursos comprimidos do Explorar somavam 659.110 bytes em zstd, 642.706 em brotli e 610.248 em gzip: a Cloudflare comprime o zstd e o brotli em níveis baixos, e o gzip dela sai menor (malha 324.731, 317.918 e 298.398; matriz 211.795, 205.883 e 194.406). Por isso a regra prefere gzip, e não brotli, como estava planejado. Brotli pouparia cerca de 16 KB, e gzip, cerca de 49 KB.

A regra "Preferir gzip" foi criada no painel em 2026-11-21: tipos de conteúdo padrão (Default Content Types), compressão Custom só com gzip. Ela vale só para os tipos padrão para não recomprimir fontes e imagens, que já vêm comprimidas. O teste no ar confirmou que a regra vale para o Worker. Com cabeçalhos de navegador, o HTML, o JavaScript, o CSS e os dados (todos os 601 arquivos do pacote são JSON, um tipo padrão) passaram de zstd para gzip, e as fontes WOFF/WOFF2 e o PNG continuaram sem compressão. Só com gzip na lista, um navegador que não aceite gzip receberia a resposta sem compressão, o que nenhum navegador atual faz.

Medido pela verificação (navegador sem cache), a regra levou o Explorar de 734.355 para 685.529 bytes (−48.826, 95,6% do orçamento) e a Análise de 138.176 para 136.828. O Municípios foi de 68.908 para 68.564, e o Método de 70.852 para 70.499. A economia dos cabeçalhos de documento só é medida depois do deploy desta mudança.


## Limites locais calibrados pelo ar (fase 12)

Pedido do usuário (2026-11-29). O orçamento de cada página vale para o site no ar, medido pela verificação depois do deploy, que é a referência e o erro que conta. Até aqui, o Lighthouse local, que roda no CI de cada PR, comparava a sua própria medida com o mesmo número. Só que o servidor estático do Lighthouse comprime e responde de outro jeito que a Cloudflare, e o mesmo build transfere quantidades diferentes nos dois. O Explorar estava 874 bytes abaixo do limite local, e no ar estava 35 KB abaixo do mesmo orçamento: um PR que no ar caberia com folga podia ser reprovado no CI.

**A conta.** Medido em 2026-11-29 sobre o mesmo conteúdo, a `main` em `baf14a9`: no ar, pela verificação (navegador sem cache, gzip da Cloudflare); no local, pelo `lhci collect` (perfil de computador, mediana de 3 execuções, `resource-summary:total`).

| Página | Local (bytes) | No ar (bytes) | No ar ÷ local | Orçamento no ar | Limite local |
|---|---:|---:|---:|---:|---:|
| `/` | 133.073 | 134.644 | 1,0118 | 358.400 | 354.220 |
| `/explorar/` | 715.744 | 681.279 | 0,9518 | 716.800 | 753.099 |
| `/municipios/` | 98.650 | 99.103 | 1,0046 | 327.680 | 326.179 |
| `/metodo/` | 114.887 | 115.532 | 1,0056 | 122.880 | 122.195 |
| `/municipio/3155504/` | 139.429 | 141.016 | 1,0114 | 327.680 | 323.986 |

O limite local é o orçamento dividido pela razão (arredondado para baixo): é a medida local que corresponde ao orçamento no ar. A razão não é a mesma em todas as páginas, por isso a calibração é por página, e não um fator único. O Explorar é feito quase todo de JSON e TopoJSON, que o gzip da Cloudflare comprime cerca de 5% melhor; nele o limite local sobe 36 KB. Nas outras páginas, feitas de HTML e fontes (enviadas como estão), a resposta no ar é um pouco mais pesada, de 90 a 160 bytes por resposta; nelas o limite local fica um pouco abaixo do orçamento. Um fator único, o do Explorar, deixaria passar no CI páginas que no ar estourariam.

**Onde está.** `scripts/budgets.mjs` guarda o orçamento e a razão de cada página (`budgetFor` para a verificação no ar, `localLimitFor` para o local). O `lighthouserc.desktop.json` continua um JSON estático, com os limites locais. Um teste (`tests/budgets.test.ts`) reprova se os dois divergirem. A verificação no ar segue comparando com o orçamento, sem razão nenhuma.

**Limites.** A razão depende da mistura de cada página. Quando ela mudar, como na matriz por ano do Explorar, a razão precisa ser medida de novo. Se ela mudar sem nova medida, o CI pode aprovar algo que a verificação depois do deploy reprova, e é para isso que essa verificação continua sendo o erro que vale. Os limites de JavaScript (`resource-summary:script:size`) não mudaram.

## Produto web: página Município (fase 12)

Plano aprovado pelo usuário em 2026-11-21, com as dez recomendações e quatro acréscimos. A ficha segue o rascunho editorial (página 8 do PDF), com os ajustes da direção combinada, e os padrões já construídos: a barra de controles leves e as abas do Explorar, o número de destaque, a regra dos números, os números estruturais e os estados "sem dado", "não produziu", "ainda não existia" e "área colhida pequena demais para comparar".

**Ficha gerada no build.** Cada uma das 5.571 fichas sai pronta no HTML: números, figuras em SVG e minimapa. O navegador não baixa nenhum arquivo de dados. A alternativa era uma ilha que baixasse o pacote da região (até 53 KB com gzip), o da UF e o do Brasil, mais o React (cerca de 90 KB de JavaScript), num total estimado de 220 a 375 KB no pior caso. Gerada no build, a ficha mais pesada (3155504, em MG) transfere 139.275 bytes no Lighthouse, contra o orçamento de 327.680, com 2.436 bytes de JavaScript: as abas, a troca de cultura, o CSV e o "Copiar link". O build lê `places/region/<id>.json` (o bloco do município, a série da região e o clima da região), `places/state/<UF>.json`, `places/country.json`, `municipalities.json`, `catalog.json` e as malhas, e não calcula nenhum agregado territorial. Os únicos cálculos são o rendimento (produção ÷ área colhida do mesmo lugar) e a participação.

**Participação.** A participação divide a produção do município pelo total publicado da região, da UF ou do Brasil, da mesma série e do mesmo ano, lido do arquivo do território. Ela nunca soma culturas. A operação `share` da procedência passou a aceitar o território (`share:region`, `share:state-<UF>`, `share:country`) e recusa valores de anos diferentes. Um teste de contrato confere, em todas as fichas, que cada participação é a produção do município sobre a sua região, a sua própria UF ou o Brasil.

**Café.** As figuras mostram o café beneficiado (de 2002 a 2025) e, quando o município produziu, o arábica e o canéfora (desde 2012). O café em coco (1974–2001) aparece só na aba Tabela, nunca numa linha junto com o beneficiado. Um teste confere, em todas as fichas, que cada cultura da Figura 1 cita só a sua própria série.

**Risco de seca, sempre da região.** O rascunho trazia um quadro com o clima do município ("Safra 2024 · Sorriso"), o que a regra 2 do contrato proíbe. No lugar dele, entra a última safra da região: a chuva na janela, o balanço hídrico e os dias de calor em relação à normal. As faixas de seca que o rascunho marcava sobre a linha do município na Figura 1 também saíram. A seca aparece só na figura do rendimento da região em relação à tendência, o mesmo gráfico da Análise, de modo que a associação fica sempre no nível regional. A página explica por que o risco é da região, diz que é associação e não causa, e trata cada caso: o milho não tem análise; o café só tem para o arábica em Minas Gerais; uma região de soja sem calendário da Conab (17 regiões, por exemplo no Ceará) não tem análise; uma série curta (122 regiões) não tem resumo. Um teste confere, em todas as fichas, que todo número de clima vem do bloco `climate` de um arquivo de região, dentro da seção do risco da região, e que essa seção não cita nenhum valor do município.

**Leitura do risco de seca.** O resumo compara, como o achado principal: a anomalia média do rendimento nas safras com seca contra a das demais, e quantas das safras com seca ficaram abaixo da tendência, contra a fração de todas as safras. Tudo vem do bloco `climate` da região. A quantidade de safras abaixo da tendência é a taxa de acerto vezes as safras com seca (nova operação `hits`).

**A região lida dentro do conjunto.** O achado da Análise e o resultado de uma região medem coisas diferentes:
- **O "197 de 217":** é o sinal da correlação entre o balanço hídrico e o rendimento em cada região imediata, contado no conjunto: em 197 das 217 regiões com resumo, ela é positiva. Junto com os 73% contra 43% das safras estaduais, é a evidência do conjunto, e ela é forte: se não houvesse associação, o sinal seria positivo em cerca de metade das regiões.
- **O resultado por região:** é se a série da própria região confirma a associação sozinha. Cada região tem cerca de 35 safras, e poucas com seca (de 3 a 9 na maioria), e um teste sobre tão poucas safras tem poder baixo. Com a correlação mediana do conjunto (0,32) e 35 safras, o teste unilateral da correlação a 5% confirma em só 59% das vezes. O teste t de Welch, com 6 safras com seca contra 29 e a diferença do achado (−9% contra +3%, desvio de 13 pontos), confirma em 57%: mesmo que todas as regiões seguissem o padrão do conjunto, só pouco mais da metade confirmaria a diferença sozinha, e exigindo também a correlação, como fazia a primeira versão, só um terço a metade.

Não confirmar é falta de evidência, e não evidência de ausência. A ficha foi corrigida duas vezes na revisão:
- A primeira versão dizia "os dados da região não mostram associação" em 74 regiões, inclusive Sorriso, e contradizia o achado.
- A segunda decidia a categoria pela correlação e mostrava a comparação das safras com seca. Em Sorriso, os números de cima seguiam o padrão do conjunto (−4% contra +1%; 67% abaixo da tendência contra 49%), e a frase de baixo dizia que o padrão não aparecia, por causa de uma correlação de −0,01.

**A regra.** A categoria é decidida pela mesma medida que a ficha mostra, a do achado principal: a comparação das safras com seca com as demais. São duas comparações, a anomalia média nas safras com seca contra a das demais e a fração delas abaixo da tendência contra a de todas as safras:
- **A associação aparece:** as duas comparações vão na direção do conjunto (média menor e fração maior), e o teste t de Welch, unilateral a 5%, confirma a média menor.
- **Vai na direção do conjunto, mas a série é curta para confirmar sozinha:** as duas comparações vão na direção do conjunto, sem a confirmação do teste. A ficha mostra em seguida o resultado do conjunto: os 73% contra 43% e o "197 de 217".
- **O padrão do conjunto não aparece nesta região:** as duas comparações não vão, juntas, na direção do conjunto. A ficha acrescenta que isso não descarta o risco, com a contagem das safras com seca da região, e mostra o conjunto.
- **Poucas safras com seca para comparar:** menos de 3. A ficha mostra o conjunto como referência.

A correlação entre o balanço hídrico e o rendimento, ao longo de todas as safras, entra como informação complementar, em texto menor. Quando ela discorda da comparação, a ficha diz isso. Ela discorda de dois jeitos: negativa ou praticamente nula (abaixo de 0,1, o limite de um efeito "pequeno" na convenção de Cohen) onde a comparação vai na direção do conjunto, como em Sorriso; ou positiva onde a comparação não vai.

Não há correção para as várias comparações: cada ficha lê uma região só, e uma correção baixaria ainda mais o poder. Nenhuma frase sugere que não há risco, e um teste procura nas fichas da amostra as frases que o fariam. Os números do conjunto vêm do `analysis.json` (`headline`), pela regra dos números. O conjunto publicado é o da soja. No café arábica, a ficha diz que a série começa em 2012 e ainda é curta para um resultado de conjunto.

**Contagem.**
- Soja, das 217 regiões com resumo: a associação aparece em 102; vai na direção do conjunto sem confirmar sozinha em 75; o padrão não aparece em 23; poucas safras em 17.
- A correlação discorda da comparação em 26: em 16, a comparação vai na direção do conjunto e a correlação é praticamente nula ou negativa (Sorriso é uma delas); em 10, a correlação é positiva e a comparação não vai.
- Café arábica, das 44: 4, 23, 6 e 11, com 5 discordâncias.

**Termos.** A página inicial passou a nomear o "197 de 217" com o mesmo termo da ficha, "correlação positiva entre o balanço hídrico e o rendimento". O README e a METODOLOGIA usam a forma técnica da mesma medida ("e a anomalia de rendimento"). A página Método usa os mesmos termos, na seção "O conjunto e cada região".

**Outros dois ajustes da revisão.** A anomalia de dias de calor da última safra é escrita em palavras ("4 dias acima de 32 °C a menos que o normal"), porque "−4 em relação à normal" se lia como temperatura negativa. O número vem sem sinal, pelo novo formato `absint`, e o sentido fica no texto. As notas sobre o milho e o café aparecem só quando se aplicam ao município (nada sobre café onde ele não produz café) e antes das figuras do risco.

As safras dos testes são exatamente as do resumo publicado: o código recusa a leitura se a contagem divergir, e um teste confere isso em todas as regiões. A distribuição t é calculada pela função beta incompleta (`lib/stats.ts`) e conferida contra o scipy. O limite de 5%, o mínimo de 3 safras e o 0,1 da correlação complementar ficam no código do site (`lib/drought.ts`). Se a leitura passar a ser publicada no pacote, eles vão para `catalog.parameters`, como a área colhida mínima.

**Minimapa em SVG no HTML.** O minimapa é desenhado no build: o contorno da UF (da malha `states.topo.json`), os municípios da região em tom claro e o município na cor do texto, com um anel quando ele é pequeno demais para ser visto. As linhas são simplificadas (Douglas–Peucker, meia unidade de um quadro de 1.000) e arredondadas: no pior caso, a região de 36 municípios, ele fica perto de 2,5 KB com gzip. Carregar a malha da UF sob demanda custaria até 155 KB (MG), mais o código para decodificá-la. Um teste de regressão confere que um anel fechado não vira um ponto, erro que a primeira versão da simplificação tinha.

**Municípios.** `/municipios/` traz a busca e a lista das 27 UFs, e cada UF tem a sua página (`/municipios/<uf>/`) com todos os municípios agrupados por região imediata. A navegação funciona sem JavaScript, e é por essas páginas que os buscadores chegam às fichas. A imagem de prévia é a comum do site, com título e descrição próprios em cada ficha, sem números na descrição.

**CSV.** O botão "Baixar CSV" monta o arquivo a partir da própria tabela da página (a Tabela 1 e os dados de cada cultura da Figura 1), com ";" e a marca de ordem de bytes, para planilhas em português abrirem os acentos.

**Procedência por coluna.** A tabela de dados de cada cultura tem colunas de arquivos diferentes: a produção e o rendimento do município, da região, da UF e do Brasil. Citar cada célula com o seu `data-src` deixaria cada ficha com até 200 KB de HTML. A procedência ganhou um modelo por coluna (`data-src-columns`, com `{row}` no lugar da linha): cada célula cita só a sua coluna, e o verificador resolve a referência pela coluna e pela linha.

**Testes.**
- Uma varredura sem navegador (`e2e/municipality-pages.spec.ts`) lê as 5.571 fichas do build com o parse5 e confere, contra o pacote em disco, a regra dos números e os três contratos acima: clima só da região, participação sobre o território certo e cada cultura com a sua própria série. Tem casos negativos. O jsdom foi descartado porque vazava cerca de 3 MB por página e estourava a memória; com o parse5, a varredura usa cerca de 600 MB.
- No navegador (`e2e/municipality.spec.ts`), uma amostra cobre os casos: Sorriso, Presidente Prudente, Londrina, Açailândia, Fortaleza, Perdizes, Diadema, Boa Esperança do Norte, Amaturá e Mogi Guaçu. Ela confere a procedência (com as regras de CSS), que nenhum arquivo de dados é baixado, a leitura do risco de seca de cada caso, os estados sem produção, a troca de cultura e de aba pelo teclado, o CSV, a página sem JavaScript, o minimapa, os 360 px sem rolagem horizontal e o axe nos dois temas.
- No Vitest: a distribuição t, a leitura da seca, as operações `share` e `hits`, o minimapa e os orçamentos.
- O Lighthouse ganhou a ficha mais pesada, com erro abaixo de 0,90 também no celular, e a verificação no ar passou a medir a transferência dela.

**Acessibilidade.** Dois ajustes vieram dos testes. O número em marrom sobre a faixa do risco de seca dava 3,85:1 no tema escuro (o texto pede 4,5:1): ele fica na cor do texto, em negrito, e o marrom fica nas barras. Os links das listas de municípios tinham 17 px de altura, abaixo dos 24 px de um alvo de toque, e passaram a ter pelo menos 24 px.

**Build e entrega.**
- O build passou de 8 s para cerca de 35 a 50 s. A primeira versão levava 3 minutos: o perfil de CPU mostrou que 78% do tempo ia para um `Intl.NumberFormat` criado a cada célula da tabela.
- O `dist` passou de 132 para 482 MB (as fichas têm mediana de 71 KB de HTML, 12,4 KB com gzip). O artefato comprimido entre o build e o deploy passou de 11,9 para 87,5 MB.
- O wrangler envia só os arquivos novos ou alterados. A documentação diz que os arquivos já enviados são reaproveitados pelo hash do conteúdo, e os logs confirmam: no deploy do PR #31, "No updated asset files to upload"; no do PR #30, a prévia do PR já tinha enviado os arquivos. O primeiro envio completo do site (6.194 arquivos, 109 MB, no PR #27) levou cerca de 15 s; o das fichas, cerca de 5.600 arquivos alterados e 375 MB, deve levar perto de 1 minuto, dentro do limite de 5 minutos do passo. O tempo real é medido na prévia deste PR.
- Limites de tempo, pelo mesmo critério dos outros (teto ≈ 3× a execução mais lenta). O Playwright levava 136 s no CI e passou a 314 s locais: com a varredura das 5.571 fichas e os testes da ficha, são cerca de 275 s no CI, e o limite global de 8 min ficaria com 43% de folga. Ele passou a 14 min (o passo, a 16). O Lighthouse ganhou uma página com três execuções em cada perfil, e os passos foram de 6 para 9 min. O job inteiro, estimado em cerca de 12 min, foi de 24 para 36.

## Ficha do município sem deslocamento de layout (fase 12)

O Lighthouse mediu, numa de três execuções no computador, um CLS de 0,117 na ficha mais pesada (3155504). Sem JavaScript, a Figura 1 mostra todas as culturas, cada uma com a sua tabela, e o script escondia as outras depois de rodar. O conteúdo abaixo subia. Com o aviso de "em construção" retirado no lançamento, a figura entrou na primeira tela, e o deslocamento passou a contar.

A correção é um script inline no `<head>`, antes da primeira pintura, que põe a classe `js` no `<html>`. Com ela, o CSS já mostra só a cultura padrão (marcada no build com `data-default`), a barra de controles e as abas, no mesmo lugar em que o script as deixa. Sem JavaScript, nada muda: todas as culturas aparecem. O script inline entra no hash da CSP como os outros. A alternativa, reservar a altura de todas as culturas, deixaria um espaço vazio grande nas fichas com café.

Depois dessa correção, o Lighthouse no celular ainda mediu 0,042 na mesma ficha. Era a Tabela 1: o botão "Baixar CSV" só aparecia quando o script rodava e, no celular, quebrava a linha do título e empurrava a tabela. Com a classe `js`, os botões que o script liga ("Baixar CSV" e "Copiar link") já ocupam o seu lugar na primeira pintura. O "Copiar link" depende da área de transferência, que só existe em página segura, então o script inline marca também `clipboard` quando ela existe, e o botão só é reservado nesse caso.

O teste de regressão (`e2e/municipality.spec.ts`) mede o CLS da ficha 3155504 com um `PerformanceObserver`, no tamanho de computador e no de celular do Lighthouse, atrasando os scripts em 800 ms para o caso ruim aparecer sempre. O CLS fica abaixo de 0,005 nos dois. No caso negativo, a mesma página sem a linha do script inline, ele passa de 0,05. Sem a regra dos botões, o teste do celular reprova (0,011).

**As fontes da primeira tela pré-carregadas (2026-11-29).** Depois do merge do PR #41, o teste do computador reprovou na `main` com 0,005004, nas duas tentativas de cada execução e na execução repetida, enquanto o mesmo código tinha passado no PR. O deslocamento não vinha do script, e sim das fontes. A ficha pré-carregava a Sans, a Serif e a Mono, mas não a Sans Bold, usada nos nomes das culturas da Tabela 1, nem o recorte do número de destaque. O navegador só descobria essas duas ao ler o CSS, e elas chegavam logo depois da primeira pintura. Quando a Sans Bold entrava no lugar da fonte de reserva, a primeira coluna da tabela mudava de largura e as colunas de números andavam alguns pixels. O tamanho do deslocamento depende das fontes de reserva da máquina: 0,0004 com as do Ubuntu de desenvolvimento (Noto) e 0,005004 com as do runner do GitHub (DejaVu), o mesmo valor reproduzido localmente com o fontconfig limitado à DejaVu e à Liberation. Se a Sans Bold chegava antes ou depois da pintura dependia da velocidade da máquina, o que explica o teste ter passado no PR e reprovado no merge. Bloqueando as duas fontes, o deslocamento ia a zero; com as duas pré-carregadas, também, com as duas famílias de fontes de reserva. A ficha passou a pré-carregar toda fonte da primeira tela, e um teste confere que toda fonte que a página baixa está pré-carregada, o que não depende das fontes da máquina; sem os dois pré-carregamentos, ele aponta exatamente as duas. O limite do CLS continua em 0,005. O caso negativo, que exigia mais de 0,05, passou a medir 0,0498: antes, a troca das fontes somava ao deslocamento do script. Ele passou a exigir mais de 0,025, cinco vezes o limite, o que ainda mostra que o teste vê o deslocamento do script. Alternativas descartadas: subir o limite, que esconderia um deslocamento real; e medir só o que acontece depois de as fontes carregarem, que deixaria a troca de fontes sem nenhum teste. O pré-carregamento não muda o que a página transfere: as duas fontes já eram baixadas.

## Produto web: as 537 safras na Análise (fase 12)

Pedido do usuário (2026-11-20): o gráfico de pontos das safras estaduais, até então só no README, entra na Análise logo depois do gráfico do Rio Grande do Sul. Ele mostra que o padrão vale para o conjunto, e não só para o estado com a associação mais forte. Os painéis das 16 UFs continuam depois, atrás do botão.

**Duas faixas no mesmo eixo.** A de cima tem as 88 safras com seca na janela crítica, e a de baixo todas as 537, com e sem seca. Cada faixa traz escrito o número do achado que a descreve: 73% junto das safras com seca, 43% junto de todas. A faixa de baixo inclui as safras com seca porque o 43% do achado é sobre todas as safras, e não sobre as sem seca. Separar as sem seca mostraria uma fração que o pacote não publica. As safras com seca ficam na cor da seca nas duas faixas. Os números das faixas ficam na cor do texto, maiores e em negrito: em marrom, o 73% dava 4,24:1 no tema escuro, abaixo dos 4,5:1 do texto (o axe acusou), o mesmo caso da faixa do risco de seca na ficha do município.

**Pontos sem sobreposição.** Os pontos são posicionados no build (beeswarm guloso: cada ponto, em ordem de anomalia, vai para a linha livre mais perto do meio), com raio de 3,2 unidades num quadro de 1.200 (cerca de um pixel por unidade na largura da figura) e leve transparência. O gráfico ocupa a largura inteira da figura, como o do Rio Grande do Sul acima dele (gramática de layout, abaixo); a primeira versão parava em 56 rem, a cerca de dois terços da largura, e destoava. Não há JavaScript.

**Números.** O eixo é a anomalia do rendimento em relação à tendência, com a linha do zero rotulada "tendência" e as pontas "abaixo da tendência" e "acima da tendência". Os rótulos do eixo citam a coluna `climate_yield_by_state/yield_anomaly` (operação `within`). O 73%, o 43%, o 88 e o 537 citam o `headline` do `analysis.json`. O build recusa o gráfico se as safras desenhadas não forem exatamente as do `headline` (contagens e frações abaixo da tendência).

**Teste.** Cada faixa tem tantos pontos quanto o `headline` conta, a fração dos marcados abaixo da tendência é a do rótulo, cada ponto está do seu lado da linha e nenhum se sobrepõe. O teste pegou um ponto quase sobre a linha que caía do lado errado: os pontos eram arredondados a 0,1 unidade, e a linha do zero não. A linha passou a ser arredondada do mesmo jeito.

O 73% continua na primeira tela no computador, ao lado do título: o gráfico novo fica abaixo da figura do Rio Grande do Sul.

## Produto web: página Método (fase 12)

A página segue o rascunho editorial do Método (página 9 do PDF), com os ajustes da direção combinada e a gramática de layout (abaixo): título e abertura em serifa, os links para conferir o trabalho logo abaixo da abertura, na margem esquerda (código, dbt docs, pacote de dados desta versão, relatório de validação e metodologia), e as seções:
- **O caminho do dado:** seis etapas numeradas, das fontes ao site, cada uma com o seu volume.
- **As escolhas que mudam os números:** rendimento como soma da produção ÷ soma da área, valor real só a partir de 1995, quebra do café em 2002, arábica e canéfora só desde 2012, janela crítica, normal climatológica, tendência, classes de seca e de calor e a região no lugar do município.
- **A validação:** IBGE (células comparadas, com a definição ao lado), Conab, testes do dbt e sensibilidade.
- **O conjunto e cada região:** o "197 de 217" contra o resultado de cada região, com o poder baixo de uma série curta explicado e as quatro leituras da ficha, nos mesmos termos dela.
- **Registro de correções:** as seis correções que mudaram números ou leituras.
- **Fontes e citações.**

**Só números do pacote.** Pela regra dos números, todo número impresso cita um arquivo do pacote: `catalog.json` (municípios, anos, parâmetros), `method.json` (validação e testes), `analysis.json` (o achado do conjunto) e `manifest.json` (fontes, arquivos e vértices da malha). Dois conjuntos de números não estão no pacote: os volumes do pipeline (linhas da PAM, do clima diário) e os resultados da análise de sensibilidade. A página os descreve em palavras: os volumes ficam no README, e a sensibilidade na VALIDACAO, com link na própria seção. Publicá-los no pacote fica como possibilidade para o ciclo de dados. Pelo mesmo motivo, "SHA-256" virou "um hash de integridade".

**Fontes.** Cada fonte repetia o nome no título e na citação logo abaixo: ficou só a citação, como título da fonte. Os rótulos da lista de detalhes (Publicação, Período, Uso no projeto, Condições de uso, Endereço) saíram da monoespaçada, porque são texto.

**Etapas numeradas.** Os números das etapas são os marcadores da própria lista (`<ol data-structural="list">`, números estruturais). A grade de cada etapa fica num elemento interno: com a grade no `<li>`, ele deixava de ser item de lista e o marcador sumia.

**Lançamento.** O Método perdeu o aviso de "em construção" e o `noindex` e entrou no sitemap. Todas as páginas do site estão no ar.

## Gramática de layout (fase 12)

Pedido do usuário na revisão do Método (2026-11-28): as páginas não seguiam uma regra única, e cada seção resolvia o alinhamento do seu jeito. No Método, duas seções tinham o título em cima e o conteúdo na largura toda, e outras duas o título à esquerda e o texto à direita; os links do topo ficavam sozinhos numa coluna à direita. Na Análise, o gráfico das 537 safras parava em dois terços da largura, embaixo de um gráfico que ocupa tudo. A gramática abaixo vale para todas as páginas, na grade de 12 colunas do `.container` (1.240 px):

1. **Uma margem esquerda só.** Todo título de seção começa na coluna 1. Nunca título à esquerda com conteúdo à direita.
2. **Texto corrido nas colunas 1 a 7.**
3. **Figuras e tabelas nas colunas 1 a 12.**
4. **A coluna da direita só para a resposta ao que está à esquerda:** o número de destaque da Análise, o painel do Explorar, o número de destaque da ficha do município e as ações da faixa da página inicial. Nenhum título de seção nem lista de links na coluna da direita.
5. **Faixas com fundo ocupam a largura toda** e seguem as mesmas regras por dentro.
6. **Linhas-guia horizontais entre colunas** (pedido do usuário, 2026-11-29). Onde duas colunas ficam lado a lado (o conteúdo à esquerda e a resposta à direita), elas compartilham linhas horizontais: o topo do primeiro texto das duas na mesma altura, medido pelo topo das maiúsculas, e não pela caixa do texto; cada fio ou eixo de uma coluna na altura de um fio ou eixo da outra, ou sem fio nenhum, nunca dois fios paralelos com um vão entre eles nem um fio sem par; e o início do bloco seguinte das duas na mesma altura, ou o mais perto disso sem criar espaço vazio. Uma linha que só bateria com espaço vazio fica como está, com o desvio medido e registrado. Vale para o Explorar, a Análise e a ficha do município.
7. **Um fio marca o início de um bloco, e nunca o fim** (pedido do usuário, 2026-11-29). Dois fios nunca ficam empilhados sem conteúdo entre eles. Entre itens repetidos (linhas de tabela, etapas, estados), o fio fica em cima de cada item ou entre as linhas, nunca sob o último.

**Como está no código.** A largura do texto é um token só, `--text-width` em `global.css`: abaixo de 64 rem, a medida de leitura (38 rem), porque sete colunas de uma tela estreita dariam linhas curtas demais; a partir de 64 rem, exatamente as colunas 1 a 7, calculadas da largura do contêiner (`7 × min(100vw, 1.240 px)/12 − 19 × gutter/12`). Assim o texto acaba no mesmo lugar em qualquer página, esteja ele numa grade ou não, e as larguras soltas (40, 44, 46 e 48 rem) saíram. Onde a página tem barra de rolagem clássica e é mais estreita que 1.240 px, o `100vw` conta a barra, e o texto passa até 10 px da coluna 7, dentro do espaço entre colunas, nunca na coluna 8. A alternativa sem esse erro, uma consulta de contêiner no `.container`, foi descartada: o `container-type` torna o contêiner bloco de contenção dos elementos fixos e absolutos (dicas, listas da busca) e mudaria o comportamento deles. Títulos ao lado de uma resposta (a abertura da Análise, o nome na ficha) vão até a coluna 8, porque a regra 1 só pede que comecem na coluna 1, e o título da Análise precisa caber em duas linhas; o parágrafo abaixo deles fica nas colunas 1 a 7. A grade abaixo de 64 rem continua uma coluna só.

**O que mudou em cada página.**
- **Todas:** o rodapé tinha os links (Método, dbt, GitHub) numa coluna à direita; eles foram para baixo das notas, na margem esquerda. Os cabeçalhos das figuras tinham a legenda à direita do título, e os rodapés das figuras os links "Dados · Método · Link" à direita da fonte: legenda e links passaram para baixo do título e da fonte. A busca de municípios virou um componente só (`SearchBand.astro`, com o estilo em `search.css`), com o título e o texto na margem e o campo embaixo, nas colunas 1 a 7; antes, o título ficava à esquerda e o campo à direita.
- **Análise:** o parágrafo de abertura acompanha as colunas 1 a 7; o gráfico das 537 safras ocupa a largura toda da figura.
- **Explorar:** a seção "Mais terra ou mais produtividade?" tinha o título e o texto nas colunas 1 a 4 e a Figura 2 nas colunas 5 a 12; agora o título fica na coluna 1, o texto nas colunas 1 a 7 e a figura nas colunas 1 a 12.
- **Ficha do município:** o "Baixar CSV" da Tabela 1 foi para baixo do título; as notas e os textos do risco de seca, que iam até a coluna 8, acabam na 7; em "Onde fica", o minimapa ficava à esquerda e o texto e a lista de municípios à direita: agora o minimapa vem primeiro, na margem, e o texto e a lista embaixo.
- **Municípios e páginas por UF:** o texto de abertura acaba na coluna 7; a busca segue a faixa nova.
- **Método:** os links do topo foram da coluna da direita para baixo do parágrafo de abertura, numa linha na margem esquerda; "O conjunto e cada região" e "Registro de correções" deixaram de ter o título à esquerda e o texto à direita; as escolhas e a validação deixaram de ser duas colunas de texto e ficaram nas colunas 1 a 7, como o resto do texto; o filete abaixo da abertura saiu (somava-se ao da primeira seção).
- **404:** a busca aparecia fora do contêiner e sem estilo (o estilo dela estava no CSS da Análise, que o 404 não carrega); agora ela vem na mesma faixa das outras páginas.

**Linhas-guia no Explorar.** O primeiro caso foi o Explorar no computador. A revisão apontou três problemas: cada filtro tinha um fio próprio cerca de 8 px acima do fio da barra das abas (dois fios paralelos com um vão); o painel da direita tinha um fio no topo sem par na coluna da esquerda; e nenhuma altura batia entre as colunas (medido a 1.440 px: o rótulo "BRASIL · SOJA · 2025" 10 px abaixo do topo do título, o eixo da série 35 px abaixo do fio da barra, "ESTADOS EM 2025" 85 px abaixo do topo do mapa). Agora:
- **Um fio só.** Os filtros perderam o fio próprio: os valores e as abas pousam no fio da barra, e a marca da aba escolhida fica sobre ele. A seta, o foco visível e a área clicável continuam. No celular, os filtros ficam numa grade própria acima das abas, longe do fio da barra, e mantêm o fio sob o valor; o celular ficou idêntico, pixel a pixel, ao site no ar.
- **Sem o fio do topo do painel.**
- **Três faixas compartilhadas.** A partir de 64 rem, as duas colunas dividem as linhas da grade (`subgrid`): o título e o número do painel na primeira; a barra e a série na segunda; o mapa e os estados na terceira. O título e o rótulo do painel começam no topo das maiúsculas (`text-box: trim-start cap alphabetic`), então a tinta dos dois fica na mesma altura (0 a 1 px, a sobra do "O"). A barra fica no fim da segunda faixa, e a série termina no próprio eixo (os anos 1974 e 2025 ficam pendurados abaixo dele), então o fio da barra e o eixo da série são a mesma linha. O número e a série se espalham pelas duas faixas: a coluna da esquerda define a altura delas, e a da direita se acomoda.
- **O gráfico da série ficou mais baixo no computador** (4,75 rem, antes 6,5 rem; no celular, igual). Somando o rótulo, o número, a linha da medida e o gráfico, a coluna da direita tinha uns 218 px até o eixo, contra 202 px entre o topo do título e o fio da barra. A grade resolvia crescendo, e isso abria um vão entre o título e a barra. Com o gráfico mais baixo e a distância mínima de 1,5 rem (o rótulo do pico fica 1,4 rem acima do gráfico), não abre vão. A alternativa, manter o gráfico e aceitar uns 10 px a mais entre o título e a barra, foi descartada por ser o espaço vazio que a regra proíbe.
- **A terceira linha não bate: "ESTADOS EM 2025" começa 28 px abaixo do topo do mapa.** Abaixo do eixo da série ficam os anos (1974 e 2025), que ocupam cerca de 1,7 rem; o título dos estados vem depois deles, com respiro para não se ler como uma segunda linha de anos. Bater exatamente exigiria descer o mapa uns 28 px, um vão entre a barra e o mapa que tiraria o mapa do teste da primeira tela (pelo menos 3/4 visível a 1.440 × 900: com o título aparado e sem o vão, o mapa mostra 78% da altura na primeira tela, antes 75,5%; 28 px abaixo, seriam 74%).
- **Conferido em todas as visões.** Nas 6 séries × 5 medidas, com o Brasil e com Mato Grosso do Sul em foco, a 1.280 e a 1.440 px (120 visões): nenhum vão entre o título e a barra, a primeira linha com até 1 px de diferença e a segunda exata. Entre 1.024 e 1.152 px, o título fica menor, e sobra um vão de 1 a 3 px entre o título e a barra; as duas linhas continuam batendo.
- **Navegador sem `text-box`.** Os dois textos começam no topo da caixa, e a tinta fica 3 px desalinhada (medido desligando o `text-box`); nada se sobrepõe.

**Linhas-guia na Análise e na ficha do município (2026-11-29).** As duas páginas têm um cabeçalho em duas colunas (o título e a resposta à direita), e a regra 6 vale para elas do mesmo jeito. Nos dois casos, o título é aparado no topo das maiúsculas (`text-box`) e recebe de volta, como margem, o que o aparo tira, de modo que a coluna da esquerda fica exatamente onde estava (diferença medida de 0,4 px) e só a da direita se move. A conta da margem: metade da entrelinha (a altura de linha do título contra os 1,3 em da fonte) mais o espaço acima das maiúsculas (0,327 em; nas três famílias IBM Plex, as maiúsculas têm 0,698 do corpo e a ascendente 1,025): 0,252 em na Análise (altura de linha 1,15) e 0,202 em na ficha (1,05). Medido a 1.280 e a 1.440 px:
- **Análise.** O fio marrom acima do 73% saiu no computador: não tinha par na coluna da esquerda, e um fio do outro lado seria um elemento novo só para fazer par (e o marrom é reservado à seca). O número continua em marrom, que é o que diz "seca". No celular, onde o achado vem abaixo do parágrafo e não há colunas lado a lado, o fio fica, separando os blocos. O topo das maiúsculas do 73% está agora na altura do topo das maiúsculas do título (0 px; antes, 44 px abaixo). O 73% subiu e continua na primeira tela. **A terceira linha não bate:** a frase do achado começa 48 px acima do parágrafo de abertura (antes, 5 px). Bater exigiria 48 px de vão entre o 73% e a frase que o explica.
- **Ficha.** O topo da coluna da direita (o número de destaque) está na altura do topo do nome (1 a 2 px: o "S" de Sorriso passa 1 px da altura das maiúsculas, como toda letra redonda, e os algarismos do recorte de fonte ficam 1 px abaixo; antes, 57 px abaixo). **A base antiga não se manteve:** a linha sob o número ("de soja em 2025 · 1º no MT · 2º no Brasil") ficava na altura dos links ("Copiar link · Dados · Método"). Manter as duas linhas, topo e base, exigiria uns 60 px de vão entre o número e a linha de baixo, porque o nome, a 96 px de corpo, é bem mais alto que o número e a linha sob ele. No lugar, a linha sob o número pousa na linha de base da primeira linha do nome (0 px): a coluna da direita tem a altura das maiúsculas do nome. Com nomes de duas ou três linhas (conferido em Vila Bela da Santíssima Trindade e São Francisco de Assis do Piauí), ela continua na base da primeira linha. Uma linha sob o número longa demais faz a caixa crescer, nunca encolher. Num município sem produção (o texto sozinho, sem número), o texto começa no topo do nome. O nome e os links passaram a ser linhas da grade do cabeçalho (`display: contents` no bloco do nome), para o número poder começar na linha do nome.

**Fios: auditoria da regra 7 (2026-11-29).** Um script listou todos os fios horizontais (bordas visíveis e `<hr>`) da Análise, do Explorar, de /municipios/, de uma página por UF, de três fichas (Sorriso, Rio Paranaíba e um município sem produção), do Método e da 404, a 1.440 e a 390 px. Ele apontou os fios que fecham um bloco e os pares empilhados sem nada visível entre eles; o conteúdo de um `<details>` fechado não conta, porque não é desenhado. O que mudou:
- **Ficha do município:** o fio que fechava o cabeçalho, embaixo de "Copiar link · Dados · Método", saiu; ficava 37 px acima do fio que abre a Tabela 1, sem nada entre eles. Fica o da Tabela 1. Num município sem produção, o cabeçalho também termina sem fio.
- **Ficha, Figura 1:** o seletor de cultura tinha um fio próprio 9 px acima do fio da barra das abas, no computador e no celular, o mesmo caso do Explorar. Agora o valor pousa no fio da barra, como no Explorar.
- **Tabelas** (a Tabela 1 da ficha, a tabela da Figura 1 da ficha, a tabela do Explorar e as tabelas de "Ver os dados da figura em tabela"): a última linha deixou de ter fio embaixo. O fio sob a linha dos títulos das colunas fica, porque abre o corpo da tabela. A regra é uma só, em `global.css`.
- **/municipios/:** cada estado tinha um fio embaixo, e o do último encostava no fio do rodapé, sem nada entre eles. Agora o fio fica em cima de cada estado.
- **Método:** cada etapa do caminho do dado tinha um fio embaixo, e o da última ficava 41 px acima do fio da seção seguinte. Agora o fio fica em cima de cada etapa.

Não são fios de bloco, e ficam: o contorno do botão "Mostrar as 16 UFs" (uma caixa); o sublinhado dos campos (a busca de municípios e, no celular, os filtros do Explorar, que ali ficam acima das abas e longe do fio da barra); o fio da barra das abas (no Explorar e na Figura 1 da ficha), em que as abas e os valores pousam; o eixo da série no painel do Explorar; e a linha de cada estado no ranking do Explorar, que é a base da sua barra. O fio sob a faixa superior e o fio sob o cabeçalho do site são a navegação, iguais em todas as páginas, e funcionam como o início do conteúdo da página.

**Exceções mantidas.**
- **O mapa do Explorar nas colunas 1 a 8.** O painel ao lado responde ao mapa (regra 4), e o mapa usa todo o lado esquerdo. Os testes de posição do mapa (largura da coluna, três quartos visíveis na primeira tela) continuam valendo.
- **O caminho do dado, no Método, nas colunas 1 a 12.** São seis linhas com três colunas (etapa, o que faz, volume): é uma tabela, não texto corrido.
- **Os números de apoio da Análise** (−9% contra +3%, 197 de 217, 19.237) ficam lado a lado nas colunas 1 a 12: são três números para comparar, lidos como uma linha de tabela, cada um com uma frase curta.
- **As listas de municípios e de UFs** (Municípios, páginas por UF, "Onde fica") ocupam a largura toda em colunas: são índices de links, não texto corrido, e a regra 4 só proíbe listas de links na coluna da direita.
- **O minimapa da ficha** fica no tamanho próprio (18 rem), começando na coluna 1: é um localizador, não uma figura para ler na largura toda.
- **As barras de ferramentas das figuras** (abas Gráfico/Tabela à esquerda e o filtro de cultura à direita, no Explorar e na ficha) são controles, não título com conteúdo; ficam como foram aprovadas na segunda rodada do Explorar.
- **Os rótulos no fim das linhas** da Figura 1 da ficha (Brasil, região, UF e município) ficam à direita do gráfico, dentro da figura: são rotulagem direta das linhas.
- **O cabeçalho do site** (nome à esquerda, menu à direita, faixa superior com as fontes à direita) é navegação, igual em todas as páginas, e não conteúdo da página.

**Teste.** Pela estratégia de testes, a gramática é escolha de design e fica garantida por revisão visual, com prints. Os testes de posição com propósito de produto continuam: o 73% na primeira tela no computador, o mapa do Explorar e os números ao lado dos títulos. A auditoria desta rodada mediu, a 1.440 px, a coluna de início e de fim de cada bloco de cada página.

## Google Search Console (fase 12)

O site foi cadastrado no Google Search Console em 2026-11-29, para que o Google o encontre e para acompanhar a indexação.

**Propriedade de domínio, verificada por um registro TXT criado à mão.** A propriedade é do domínio inteiro (`atlasdalavoura.com.br`, com os subdomínios e os dois protocolos), e não de um endereço só. O Google oferece a verificação automática pela Cloudflare, que pede para o Google acessar a conta da Cloudflare e criar o registro sozinho. Ela foi descartada: daria a um terceiro acesso à conta que publica o site e guarda o DNS. No lugar, o registro TXT que o Google indica foi criado à mão na zona da Cloudflare, e o Google o conferiu. O registro precisa ficar na zona: sem ele, a propriedade deixa de estar verificada.

**Sitemap.** O `sitemap.xml` (gerado no build a partir de `src/lib/site-pages.ts` e do índice dos municípios) foi enviado e processado em 2026-11-29, com 5.602 páginas: as quatro páginas principais (Análise, Explorar, Municípios e Método), as 27 listas por estado e as 5.571 fichas de município. O `robots.txt` aponta para ele, e a verificação depois de cada deploy confere o `robots.txt` byte a byte (veja "Publicação do site").
