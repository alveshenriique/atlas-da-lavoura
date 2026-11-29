# Atlas da Lavoura

A produção de soja, milho e café de cada um dos 5.571 municípios do Brasil, de 1974 a 2025, cruzada com o clima de cada dia: um pipeline de dados de ponta a ponta, das APIs públicas a um site aberto.

**[atlasdalavoura.com.br](https://atlasdalavoura.com.br)** · [Documentação dos modelos (dbt docs)](https://docs.atlasdalavoura.com.br/)

[![CI](https://github.com/alveshenriique/atlas-da-lavoura/actions/workflows/ci.yml/badge.svg)](https://github.com/alveshenriique/atlas-da-lavoura/actions/workflows/ci.yml)
[![Site](https://github.com/alveshenriique/atlas-da-lavoura/actions/workflows/site.yml/badge.svg)](https://github.com/alveshenriique/atlas-da-lavoura/actions/workflows/site.yml)

<a href="https://atlasdalavoura.com.br/explorar/">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/img/site_explorar_dark.png">
  <img alt="A página Explorar do Atlas da Lavoura: o mapa dos municípios com círculos proporcionais à produção de soja em 2025, concentrados no Centro-Oeste, e ao lado o total do Brasil (165,3 milhões de toneladas), a série desde 1974 e o ranking dos estados, com Mato Grosso em primeiro." src="docs/img/site_explorar_light.png">
</picture>
</a>

## O achado

<!-- finding:start -->
Nas **88 safras estaduais** de soja (a soja de uma UF num ano) com seca na floração e no enchimento dos grãos, de 1991 a 2025, **73%** ficaram abaixo da tendência de rendimento, contra **43%** de todas as 537. Em **197 das 217** regiões imediatas produtoras, a correlação entre o balanço hídrico e o rendimento é positiva: mais água na floração, rendimento maior.

É uma associação, não uma causa: preço, pragas e tecnologia também entram no rendimento.
<!-- finding:end -->

## O que o projeto tem

**Pipeline de dados**
- **Fontes públicas:** a Produção Agrícola Municipal do IBGE (API SIDRA), a divisão territorial e a malha dos municípios do IBGE, o IPCA do Banco Central, o clima diário em grade do BR-DWGD e o calendário e a série de safras da Conab.
- **Volumes:** 5,1 milhões de linhas da PAM e 93,6 milhões de linhas de clima (município × dia, de 1980 a 2025), agregadas a partir de 24 GB de NetCDF.
- **Ingestão e carga** em Python, idempotentes, para Parquet e para o PostgreSQL (com `COPY` e uma tabela particionada por ano).
- **dbt:** staging, intermediate e um modelo dimensional com marts analíticos (decomposição área × produtividade, concentração, fronteira da soja, bienalidade do café, associação clima × rendimento), com 188 testes de dados.
- **BigQuery em produção**, no modo sandbox (custo zero, sem conta de faturamento), com o mesmo SQL do Postgres.
- **Validação externa:** 19.237 células conferidas com os totais oficiais do IBGE (todas batem, exceto 53 diferenças documentadas uma a uma, em que o próprio IBGE publica um total diferente da soma dos seus municípios), a série da Conab como segunda fonte e uma análise de sensibilidade das escolhas de método.
- **Camada de servir dados:** arquivos pequenos e pré-agregados (JSON e malha em TopoJSON), validados por JSON Schema, conciliados com os marts e publicados como um pacote versionado e conferido por hash.

**Site**
- **Páginas:** a Análise (a história e o achado), o Explorar (o mapa dos municípios, com linha do tempo, filtros de cultura, medida e ano, e a mesma visão em tabela), uma ficha para cada um dos 5.571 municípios, as listas por estado e o Método.
- **Mapa** desenhado em canvas a partir de uma malha simplificada e validada (sem frestas nem sobreposições entre vizinhos), com círculos proporcionais para os totais e classes para o rendimento.
- **Números com procedência:** cada número impresso cita o arquivo do pacote de onde veio, e um teste confere que a página mostra exatamente o que o arquivo diz.
- **Desempenho:** orçamento de transferência por página, medido também no site no ar depois de cada deploy; nota 1,00 no Lighthouse no computador.
- **Acessibilidade:** zero violações WCAG 2.1 A/AA (axe) nos temas claro e escuro, navegação por teclado, a tabela como alternativa ao mapa e respeito ao movimento reduzido.
- **Segurança:** Content-Security-Policy sem `unsafe-inline` para scripts, HSTS de um ano e DNSSEC no domínio.
- **Deploy:** a cada merge na `main`, na Cloudflare, com prévia por pull request e verificação automática do site publicado (cabeçalhos, certificados, scripts, orçamentos).

## Resultados

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/img/soybean_yield_anomaly_rs_dark.png">
  <img alt="Anos de seca na floração coincidem com quedas no rendimento da soja: 73% dos anos de seca ficaram abaixo da tendência, contra 43% dos anos em geral. À esquerda, o rendimento da soja no Rio Grande do Sul em relação à tendência, por ano, de 1991 a 2025, com os anos de seca em marrom (1991: −53%, 2005: −66%, 2022: −42%). À direita, todas as UFs: média de −9% nos anos de seca e de +3% nos demais." src="docs/img/soybean_yield_anomaly_rs_light.png">
</picture>

<sub>[Paleta baseada no guia visual do IPCC e testada para daltonismo](docs/DECISOES.md#identidade-visual)</sub>

O gráfico e o achado acima são gerados por `scripts/make_readme_chart.py` a partir da mesma view que alimenta o site. A análise de sensibilidade e as limitações estão em [docs/VALIDACAO.md](docs/VALIDACAO.md). Os demais resultados (área × produtividade, fronteira agrícola, concentração e bienalidade do café) estão em [docs/METODOLOGIA.md](docs/METODOLOGIA.md#resultados-área-fronteira-concentração-e-café).

## Arquitetura

```mermaid
flowchart TB
    subgraph fontes [Fontes públicas]
        direction LR
        sidra[IBGE SIDRA 5457<br>Produção Agrícola Municipal]
        loc[IBGE Localidades<br>e malha municipal]
        sgs[Banco Central SGS 433<br>IPCA]
        dwgd[BR-DWGD v3.2.4<br>clima diário em grade]
        conab[Conab<br>calendário e safras]
    end
    ing[Ingestão em Python] --> raw[(Parquet<br>camada raw)]
    sidra & loc & sgs & dwgd & conab --> ing
    subgraph local [Desenvolvimento e CI]
        pg[(PostgreSQL<br>com o clima diário)] --> dbtpg[dbt<br>staging, intermediate, marts]
    end
    subgraph producao [Produção]
        bq[(BigQuery sandbox<br>sem o clima diário)] --> dbtbq[dbt<br>os mesmos modelos]
    end
    raw -->|COPY| pg
    dbtpg -->|indicadores climáticos por janela| raw
    raw -->|load jobs| bq
    dbtpg --> docs[dbt docs<br>docs.atlasdalavoura.com.br]
    subgraph web [Site]
        serve[camada de servir<br>JSON e TopoJSON] --> rel[(pacote de dados<br>release do GitHub)]
        rel -->|sha256 conferido| build[build do site<br>Astro e React]
        build --> cf[Cloudflare<br>atlasdalavoura.com.br]
        cf --> verify[verificação<br>do site no ar]
    end
    dbtbq --> serve
```

O CI roda o pipeline inteiro, da carga ao último teste do dbt, sobre uma amostra real de 7 municípios versionada no repositório. Em produção, o BigQuery recebe tudo menos o clima diário: os indicadores climáticos por janela, calculados no Postgres, sobem como uma fonte derivada. O site nunca consulta o warehouse: ele lê arquivos estáticos, gerados a partir dele, servidos pela CDN. Os detalhes estão em [BigQuery em produção](docs/DECISOES.md#bigquery-em-produção-sandbox-e-arquitetura-enxuta), [Camada de servir dados](docs/DECISOES.md#camada-de-servir-dados-arquivos-estáticos-para-o-site) e [Publicação do site](docs/DECISOES.md#publicação-do-site-fase-12).

## Stack

| Parte | Ferramentas |
|---|---|
| Ingestão e carga | Python 3.12, uv, httpx, pyarrow, xarray e netCDF4, shapely, psycopg 3 |
| Banco local e CI | PostgreSQL 18 em Docker |
| Transformação e testes | dbt-core, dbt-postgres, dbt-bigquery, dbt_utils |
| Warehouse de produção | Google BigQuery (sandbox) |
| Camada de servir dados | Python, JSON Schema, TopoJSON próprio |
| Site | Astro 7, React 19, TypeScript, d3 (escalas e projeção), canvas 2D |
| Qualidade | ruff, pytest, Vitest, Playwright, axe, Lighthouse CI |
| CI e deploy | GitHub Actions, Cloudflare Workers (static assets), GitHub Pages (dbt docs) |
| Identidade visual | paletas do IPCC AR6 testadas para daltonismo, IBM Plex Sans, Serif e Mono |

## Status

**Concluído.** O pipeline está em produção, e o site está no ar com as quatro páginas: Análise, Explorar, fichas dos municípios e Método.

Melhorias futuras:
- a segunda parte da Análise;
- o próximo ciclo de dados: a matriz do Explorar por ano (a visão padrão baixaria só o ano que mostra), a data de coleta de cada fonte, os totais por estado junto das matrizes e a área mínima do rendimento no catálogo;
- a lista de acabamento do site, com a revisão da paleta;
- fora do escopo atual: uma atualização agendada no GitHub Actions, com Workload Identity Federation; o milho por safra (1ª e 2ª safra, tabela SIDRA 839), para cruzá-lo com o clima; um painel no Power BI.

## Como rodar

Pré-requisitos: Git, Docker com Compose e [uv](https://docs.astral.sh/uv/). Testado em Ubuntu 24.04.

### Pipeline, com a amostra de 7 municípios (alguns minutos)

Usa os mesmos arquivos que o CI. Não acessa nenhuma API.

```bash
git clone https://github.com/alveshenriique/atlas-da-lavoura.git
cd atlas-da-lavoura
cp .env.example .env
docker compose up -d --wait
uv sync
uv run load-raw --data-dir tests/fixtures/raw
cd dbt
uv run --env-file ../.env dbt deps
uv run --env-file ../.env dbt build
```

O `dbt build` termina com todos os testes passando e 1 aviso esperado (um rendimento de 1998 publicado como zero pelo IBGE em Areias-SP). Com a amostra, os números não têm significado analítico. Para navegar a documentação dos modelos localmente: `uv run --env-file ../.env dbt docs generate` e `uv run --env-file ../.env dbt docs serve`. Para parar o banco: `docker compose down`.

### Pipeline, com os dados reais

Os mesmos passos iniciais e depois as ingestões reais. Reserve cerca de 35 GB de disco e de 1 a 2 horas:

```bash
uv run ingest-pam          # 184 requisições à API SIDRA, de 30 a 60 min
uv run ingest-localities   # segundos
uv run ingest-ipca         # segundos
uv run ingest-brdwgd       # baixa 8,5 GB do BR-DWGD (cerca de 20 min) e agrega por município (cerca de 5 min)
uv run load-raw            # cerca de 6 min
cd dbt
uv run --env-file ../.env dbt deps
uv run --env-file ../.env dbt build   # cerca de 6 min; 3 avisos esperados
```

Os 3 avisos são conhecidos e documentados em [docs/VALIDACAO.md](docs/VALIDACAO.md). Reexecutar qualquer comando é seguro: o que já foi baixado ou carregado é pulado. A publicação no BigQuery e a geração do pacote do site seguem o [procedimento de operação](docs/DECISOES.md#operação-do-bigquery-recarga-e-consumo-de-cota).

### Site

Requer Node.js 24. Baixa o pacote de dados publicado (conferido por sha256), sem precisar do banco:

```bash
cd web
npm ci
npm run setup   # baixa e valida o pacote de dados
npm run dev     # servidor de desenvolvimento
```

Os testes, o build e a publicação estão em [web/README.md](web/README.md).

## Documentação

- [docs/DECISOES.md](docs/DECISOES.md): as decisões de engenharia e de produto, com as alternativas descartadas.
- [docs/METODOLOGIA.md](docs/METODOLOGIA.md): como os números são calculados (valores especiais da PAM, deflação, quebra de unidade do café, janelas, anomalias, pesos e limitações).
- [docs/VALIDACAO.md](docs/VALIDACAO.md): a validação externa contra o IBGE e a Conab, a análise de sensibilidade e as correções da auditoria.
- [docs/CONTRATO_DE_DADOS.md](docs/CONTRATO_DE_DADOS.md): os arquivos que o site lê, o significado de cada valor e as regras de validade garantidas nos dados.
- [Documentação dos modelos do dbt](https://docs.atlasdalavoura.com.br/): linhagem, descrição de cada tabela e coluna e os testes.
- [SECURITY.md](SECURITY.md): como avisar uma falha de segurança de forma privada.

## Licença

O código está sob a [licença MIT](LICENSE).

Ela não vale para os dados. Os dados do IBGE, do Banco Central, da Conab e do BR-DWGD continuam sob os termos de cada fonte, o que inclui os recortes versionados aqui (seeds do dbt e amostras de teste) e o pacote de dados do site. A atribuição e as condições de uso de cada fonte estão na [página Método](https://atlasdalavoura.com.br/metodo/#fontes) e no [`catalog.json`](https://atlasdalavoura.com.br/data/2026.11.10/catalog.json) do pacote, gerado de [`sources.py`](src/atlas_da_lavoura/serving/sources.py). As fontes tipográficas IBM Plex seguem a SIL Open Font License 1.1, com o texto da licença junto dos arquivos.

Quem usar os dados climáticos precisa citar o BR-DWGD: Xavier, A. C., Scanlon, B. R., King, C. W., & Alves, A. I. (2022). New improved Brazilian daily weather gridded data (1961–2020). *International Journal of Climatology*, 42(16), 8390–8404. https://doi.org/10.1002/joc.7731
