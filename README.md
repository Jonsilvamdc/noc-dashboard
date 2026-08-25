# NOC Incident Dashboard

Dashboard de incidentes para uma Central de Operações de Rede (NOC), que consome dados de incidentes/problemas ativos do **Zabbix** através da API JSON-RPC e apresenta uma visão operacional em tempo real, pronta para uso em monitores de NOC.

Esta é a **primeira versão** da aplicação: somente leitura, sem banco de dados, sem funcionalidades de reconhecimento/fechamento de problemas.

## Arquitetura

```text
Usuário/NOC
     |
     v
NOC Incident Dashboard (frontend estático: HTML/CSS/JS puro)
     |
     | HTTP
     v
Backend Node.js / Express
     |
     | JSON-RPC API
     v
Zabbix Server
```

O frontend nunca acessa a API do Zabbix diretamente. Todas as chamadas passam pelo backend Express, que é o único componente que conhece as credenciais do Zabbix (mantidas exclusivamente em variáveis de ambiente, nunca no código-fonte ou no navegador).

## Estrutura do projeto

```text
noc-incident-dashboard/
├── public/
│   ├── index.html
│   ├── css/
│   │   └── style.css
│   └── js/
│       └── app.js
├── src/
│   ├── server.js
│   ├── zabbix.js
│   └── routes/
│       └── api.js
├── .dockerignore
├── .env.example
├── .gitignore
├── Dockerfile
├── docker-compose.yml
├── package.json
└── README.md
```

## Instalação local

```bash
npm install
npm start
```

A aplicação ficará disponível em `http://localhost:3000` (ou na porta definida em `PORT`).

Copie `.env.example` para `.env` e preencha com os dados do seu ambiente antes de iniciar:

```bash
cp .env.example .env
```

> O arquivo `.env` nunca deve ser commitado — ele já está listado no `.gitignore`.

## Variáveis de ambiente

| Variável | Obrigatória | Padrão | Descrição |
| --- | --- | --- | --- |
| `PORT` | Não | `3000` | Porta em que o servidor Express é iniciado. |
| `ZABBIX_URL` | Sim | — | URL completa do endpoint JSON-RPC do Zabbix (ex.: `https://zabbix.exemplo.com/api_jsonrpc.php`). |
| `ZABBIX_WEB_URL` | Recomendada | — | URL base da interface web do Zabbix, usada para montar o link "Abrir no Zabbix" de cada incidente. |
| `ZABBIX_USERNAME` | Sim | — | Usuário do Zabbix com permissão de leitura sobre os hosts monitorados. |
| `ZABBIX_PASSWORD` | Sim | — | Senha do usuário acima. |
| `ZABBIX_REFRESH_INTERVAL` | Não | `30000` | Intervalo, em milissegundos, usado pelo frontend para atualizar automaticamente os dados (30000 = 30 segundos). |

Se `ZABBIX_URL`, `ZABBIX_USERNAME` ou `ZABBIX_PASSWORD` não estiverem definidos, a aplicação continua funcionando normalmente, mas exibe um aviso informando que a integração com o Zabbix ainda não foi configurada — nenhum dado simulado é exibido.

### Sobre as credenciais do Zabbix

* As credenciais ficam **exclusivamente no backend**, lidas via variáveis de ambiente.
* O token de autenticação obtido do Zabbix é mantido apenas em memória no processo Node.js e nunca é enviado ao frontend.
* Os endpoints internos (`/api/health`, `/api/incidents`, `/api/summary`, `/api/hosts`) nunca retornam usuário, senha ou token nas respostas.

## Docker

Construir a imagem:

```bash
docker build -t noc-incident-dashboard .
```

Executar o container:

```bash
docker run -p 3000:3000 \
  -e PORT=3000 \
  -e ZABBIX_URL=https://zabbix.exemplo.com/api_jsonrpc.php \
  -e ZABBIX_WEB_URL=https://zabbix.exemplo.com \
  -e ZABBIX_USERNAME=usuario \
  -e ZABBIX_PASSWORD=senha \
  -e ZABBIX_REFRESH_INTERVAL=30000 \
  noc-incident-dashboard
```

### Docker Compose (uso local)

```bash
cp .env.example .env
# edite o .env com os dados do seu Zabbix
docker compose up --build
```

O `docker-compose.yml` não cria um container para o Zabbix — a aplicação sempre se conecta a um servidor Zabbix externo, configurado por variáveis de ambiente.

## Deploy no Coolify

1. **Criar a aplicação**: no Coolify, crie um novo recurso do tipo "Application" (Dockerfile) apontando para este repositório.
2. **Conectar ao repositório Git**: aponte o Coolify para o repositório Git onde este projeto está hospedado (branch principal de produção).
3. **Configurar as variáveis de ambiente**: em "Environment Variables", adicione `ZABBIX_URL`, `ZABBIX_WEB_URL`, `ZABBIX_USERNAME`, `ZABBIX_PASSWORD` e, se desejar um valor diferente do padrão, `ZABBIX_REFRESH_INTERVAL`. Não é necessário definir `PORT` manualmente — o Coolify injeta a variável automaticamente; se quiser fixar um valor, defina `PORT` de acordo com a porta exposta configurada no serviço.
4. **Definir a porta**: configure a porta do serviço (Port Mapping) para a mesma porta usada em `PORT` (padrão `3000`), garantindo que o proxy do Coolify redirecione corretamente o tráfego HTTP.
5. **Realizar o deploy**: acione o deploy manual ou configure o deploy automático a cada push na branch monitorada.
6. **Verificar os logs**: use a aba "Logs" do Coolify para confirmar a mensagem `NOC Incident Dashboard rodando na porta ...` e verificar se algum aviso de configuração do Zabbix foi impresso.
7. **Testar `/api/health`**: acesse `https://<seu-dominio>/api/health` e confirme que o retorno indica `"status": "ok"` e `"zabbix": "connected"` quando tudo estiver configurado corretamente. Caso o Zabbix esteja inacessível, o endpoint responde com `"status": "degraded"` e `"zabbix": "disconnected"` (ou `"not_configured"` se as credenciais ainda não tiverem sido definidas), sem nunca expor credenciais.

## Endpoints internos

| Endpoint | Descrição |
| --- | --- |
| `GET /api/health` | Estado da aplicação e da conexão com o Zabbix. Nunca expõe credenciais. |
| `GET /api/incidents` | Lista de incidentes ativos, já classificados e ordenados. |
| `GET /api/summary` | Resumo operacional (totais, críticos, hosts afetados, top hosts/categorias, distribuição por severidade). |
| `GET /api/hosts` | Contagem de incidentes por host. |
| `GET /api/config` | Configurações não sensíveis para o frontend (intervalo de atualização, se o Zabbix está configurado). |

## Classificação e ordenação

* **Severidade**: mapeada diretamente da severidade do Zabbix (Disaster, High, Average, Warning, Information).
* **Categoria operacional**: derivada de tags do problema, nome da trigger, nome do host e grupo do host — nunca inventada. Quando não é possível classificar, o incidente recebe a categoria `OUTROS`.
* **Estados operacionais**: apenas os que podem ser obtidos diretamente da API do Zabbix nesta versão (`NOVO`, `RECONHECIDO`, `CRÍTICO`). Os estados `EM ATENDIMENTO` e `RESOLVIDO` dependem de um workflow próprio de NOC que ainda não existe nesta primeira versão — a arquitetura foi deixada preparada para essa evolução futura.
* **Ordenação**: primeiro por severidade (Disaster → High → Average → Warning → Information); dentro da mesma severidade, incidentes não reconhecidos aparecem primeiro, depois os de maior duração, depois os mais antigos.

## Limitações da primeira versão

* Somente leitura: não é possível reconhecer, fechar ou alterar problemas a partir do dashboard.
* Sem banco de dados: todos os dados são consultados em tempo real no Zabbix, com um cache em memória de poucos segundos apenas para reduzir chamadas redundantes.
* Não utiliza dados simulados: se o Zabbix não estiver configurado ou estiver indisponível, o dashboard informa isso claramente em vez de exibir informações fictícias.
