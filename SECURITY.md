# Segurança

## Como avisar uma falha

Avise de forma privada, pelo aviso privado de vulnerabilidades do GitHub: na aba **Security** do repositório, em **Report a vulnerability** ([link direto](https://github.com/alveshenriique/atlas-da-lavoura/security/advisories/new)). O aviso fica visível só para quem mantém o projeto até a correção ser publicada.

Não abra uma issue pública nem um pull request para uma falha de segurança.

No aviso, ajudam:
- o que está exposto e o impacto;
- os passos para reproduzir, com o endereço ou o arquivo envolvido;
- se a falha já foi usada ou divulgada.

O projeto é mantido por uma pessoa. A resposta, a correção e o crédito, se você quiser, vêm pelo próprio aviso.

## Escopo

Só a versão em produção recebe correções: a branch `main` e o que está publicado a partir dela.

**Dentro do escopo:**
- **O site** [atlasdalavoura.com.br](https://atlasdalavoura.com.br), incluindo o redirecionamento do `www`: os cabeçalhos de segurança (CSP, HSTS e os demais), os scripts e os arquivos de dados servidos.
- **O deploy:** os workflows do GitHub Actions (`.github/workflows/`), as prévias de pull request, o uso dos segredos e as permissões dos tokens, e a publicação no Cloudflare Workers.
- **O pipeline:** o código de ingestão, a carga no Postgres e no BigQuery, o dbt, a camada de servir dados e o pacote de dados publicado (incluindo a conferência do sha256 no build do site).

**Fora do escopo:**
- falhas nos serviços de terceiros em si (GitHub, Cloudflare, Google Cloud, IBGE, Banco Central, Conab);
- negação de serviço, testes de carga e engenharia social;
- resultados de ferramentas automáticas sem um impacto demonstrado;
- erros nos números ou nos dados das fontes: esses vão numa issue pública.
