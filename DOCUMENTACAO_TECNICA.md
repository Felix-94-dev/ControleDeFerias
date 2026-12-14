# Controle de Férias — Documentação Técnica

Aplicação web para solicitação, aprovação e controle de férias, integrada ao banco de dados do sistema de RH. Este documento descreve a arquitetura, a configuração, as regras de negócio, as permissões e a estrutura de dados.

- [1. Arquitetura e stack](#1-arquitetura-e-stack)
- [2. Setup e execução](#2-setup-e-execução)
- [3. Autenticação e perfis](#3-autenticação-e-perfis)
- [4. Regras de negócio](#4-regras-de-negócio)
- [5. Módulos da interface (`app.js`)](#5-módulos-da-interface-appjs)
- [6. Camada de dados: APIs, funções e Edge Function](#6-camada-de-dados-apis-funções-e-edge-function)
- [7. Estrutura de dados](#7-estrutura-de-dados)
- [8. Segurança](#8-segurança)
- [9. Limitações conhecidas](#9-limitações-conhecidas)
- [10. Painel de Análise](#10-painel-de-análise)
- [11. Período aquisitivo e trava do DP](#11-período-aquisitivo-e-trava-do-dp)
- [12. Último período quitado e limite calculado](#12-último-período-quitado-e-limite-calculado)
- [13. RH solicita, confirma a baixa e lança férias](#13-rh-solicita-confirma-a-baixa-e-lança-férias)
- [14. Ano de referência escolhido por quem aprova](#14-ano-de-referência-escolhido-por-quem-aprova)
- [15. Afastamento pelo INSS](#15-afastamento-pelo-inss)
- [16. Etiqueta "Já pode sair de férias"](#16-etiqueta-já-pode-sair-de-férias)
- [17. Prioridade a partir das últimas férias, DP só solicita e busca de colaborador](#17-prioridade-a-partir-das-últimas-férias-dp-só-solicita-e-busca-de-colaborador)
- [18. Período aquisitivo automático: só o RH escolhe](#18-período-aquisitivo-automático-só-o-rh-escolhe)
- [19. O DP não aprova solicitações](#19-o-dp-não-aprova-solicitações)
- [20. Solicitação só para quem já tem direito](#20-solicitação-só-para-quem-já-tem-direito)
- [21. DP solicita para qualquer colaborador das unidades dele](#21-dp-solicita-para-qualquer-colaborador-das-unidades-dele)

---

## 1. Arquitetura e stack

### Stack

| Camada | Tecnologia |
|---|---|
| Interface | HTML, CSS e JavaScript puros (sem framework, sem etapa de build) |
| Ícones | [Lucide](https://lucide.dev) 0.460.0 (CDN `unpkg.com`) |
| Cliente do banco | `@supabase/supabase-js` 2.45.0 (CDN `cdn.jsdelivr.net`) |
| Banco de dados | PostgreSQL (Supabase), com Row Level Security (RLS) |
| Login | Supabase Auth (e-mail e senha) |
| Administração de usuários | Supabase Edge Function (Deno/TypeScript) |

Não há servidor de aplicação próprio: o navegador conversa direto com o Supabase, e toda regra de segurança é imposta no banco.

### Organização de arquivos

```
ferias/
├── index.html           Estrutura da página (login, painel, abas, formulários)
├── style.css            Variáveis de cor, layout, tela de login, tabelas, tags
├── app.js               Lógica: dados, regras, renderização, eventos
├── schema.sql           Tabelas, RLS, permissões e funções do banco
└── ferias-usuarios.ts   Código da Edge Function "ferias-usuarios"
```

### Fluxo de dados

```
 Navegador (index.html + app.js)
     │
     ├─ 1. signInWithPassword ───────────────► Supabase Auth
     │
     ├─ 2. select ferias_perfis (meu perfil) ─► valida perfil existente e ativo
     │
     ├─ 3. carregar():
     │       rpc ferias_colaboradores ───────► funcionários do RH + vínculo (sem salário)
     │       select ferias_pedidos ──────────► pedidos de férias
     │       select ferias_perfis ───────────► usuários (nomes de gerentes, aba Usuários)
     │
     ├─ 4. ações:
     │       insert ferias_pedidos ──────────► novo pedido (sempre "pendente")
     │       rpc ferias_mudar_pedido ────────► aprovar, recusar, dar baixa, excluir
     │       rpc ferias_lancar ──────────────► lançamento direto
     │       upsert/update/delete ferias_vinculos
     │       functions.invoke ferias-usuarios ► criar usuário, trocar senha (Edge Function)
     │
     └─ 5. run(): após cada ação, recarrega os dados e redesenha a tela
```

O estado fica em um objeto único (`state`): usuário logado, aba ativa, filtro de KPI, lista de colaboradores (já com seus pedidos) e lista de usuários. Toda a interface é redesenhada a partir dele pela função `render()`.

---

## 2. Setup e execução

### Pré-requisitos

- Um projeto Supabase. Este sistema foi feito para o **mesmo projeto do sistema de RH**: as tabelas novas usam o prefixo `ferias_` e não alteram nenhuma tabela existente.
- A tabela `public.funcionarios` do RH, com as colunas `codigo`, `nome`, `funcao`, `unidade` e `ativo`. É a fonte dos funcionários. Outras colunas dela (como salário) **nunca** são lidas.
- Acesso ao SQL Editor e às Edge Functions do painel do Supabase.

### Variáveis de configuração

Não há arquivo `.env`: a aplicação roda no navegador e não tem etapa de build. A configuração fica em duas constantes no topo do `app.js`:

```js
const SUPABASE_URL = 'https://SEU-PROJETO.supabase.co';
const SUPABASE_KEY = 'SUA-ANON-KEY'; // chave "anon/public"
```

| Constante | Onde obter | Observação |
|---|---|---|
| `SUPABASE_URL` | Project Settings > API > Project URL | |
| `SUPABASE_KEY` | Project Settings > API > chave `anon` (public) | **Nunca** use a `service_role` aqui. A chave `anon` é pública por natureza; quem protege os dados são as políticas RLS. |

Outra constante relevante: `DOMINIO = 'sistema.local'`. Quem digita só o usuário (por exemplo `maria`) é autenticado como `maria@sistema.local`, o mesmo padrão de e-mail interno do sistema de RH.

A Edge Function recebe `SUPABASE_URL` e `SUPABASE_SERVICE_ROLE_KEY` automaticamente da plataforma; não é preciso configurá-las.

### Instalação passo a passo

1. **Banco:** abra o SQL Editor do projeto e execute o `schema.sql` inteiro. Ele cria as tabelas, as políticas RLS, as permissões de acesso e as funções.
2. **Edge Function:** em Edge Functions > Deploy a new function > Via Editor, crie a função `ferias-usuarios` (nome exato), cole o conteúdo de `ferias-usuarios.ts` no `index.ts` e publique, mantendo a verificação de JWT ligada.
3. **Primeiro Master:** crie um login em Authentication > Users (com "Auto Confirm User") e rode, trocando o e-mail:
   ```sql
   insert into ferias_perfis (id, nome, email, perfil)
   select id, 'Administrador', email, 'Master' from auth.users where email = 'admin@suaempresa.com';
   ```
4. **Configuração:** preencha `SUPABASE_URL` e `SUPABASE_KEY` no `app.js`.
5. **Execução:** sirva a pasta como site estático. Exemplos:
   ```bash
   cd ferias
   python3 -m http.server 8080      # abra http://localhost:8080
   ```
   Também funciona abrindo o `index.html` direto no navegador. Em produção, qualquer hospedagem estática serve (GitHub Pages, Netlify, servidor interno).
6. **Demais usuários:** entre como Master, abra "Usuários do Sistema" e crie os gerentes, o RH e o DP. Depois, o RH ou o DP vincula cada funcionário a um gerente na aba "Vínculos".

### Dados de exemplo (opcional)

O fim do `schema.sql` traz um bloco comentado que cria alguns colaboradores de teste. Ele depende de existir ao menos um gerente.

---

## 3. Autenticação e perfis

- **Login:** e-mail (ou só o usuário) e senha, via `signInWithPassword`. O campo "Lembrar e-mail" guarda só o usuário/e-mail em `localStorage` (chave `ferias_email`); a senha nunca é guardada.
- **Sessão:** configurada com `persistSession: false`. A sessão existe só na memória da página: recarregar ou fechar a aba exige novo login. O logout usa `signOut({ scope: 'local' })`, que encerra só esta sessão e não derruba o mesmo login em outros sistemas.
- **Perfil:** depois do login, o app lê a linha do usuário em `ferias_perfis`. Sem linha, ou com `ativo = false`, o acesso é recusado e a sessão encerrada.
- **Inativação:** um usuário inativado perde acesso imediatamente, porque as políticas RLS dependem de `ferias_perfil_atual()`, que devolve nulo para inativos.

### Matriz de permissões

| Ação | Gerente | RH | DP | Master |
|---|:-:|:-:|:-:|:-:|
| Ver colaboradores | só os seus | todos | todos | todos |
| Criar pedido de férias | sim (só a própria equipe) | — | — | sim |
| Aprovar ou recusar pedido | — | sim | — | sim |
| Confirmar baixa | — | sim | sim | sim |
| Lançamento direto (férias já realizadas) | — | sim | sim | sim |
| Vincular funcionário a gerente, editar vínculo | — | sim | sim | sim |
| Ajustar saldo | — | sim | sim | sim |
| Exportar CSV | — | sim | sim | sim |
| Criar usuário, trocar senha, inativar | — | — | — | sim |
| Trocar a logo de fundo | — | — | — | sim |
| Excluir pedido, remover vínculo | — | — | — | sim |

No `app.js`, a constante `CAN` define essa matriz e a função `can(acao)` decide o que cada tela mostra. **Ela só controla a interface**: a regra real é imposta pelas políticas RLS e pelas funções do banco (seção 6).

---

## 4. Regras de negócio

### Fluxo de um pedido

```
Gerente cria  ──►  Aguardando Aprovação RH  ──(RH aprova)──►  Aguardando Baixa DP  ──(DP/RH confirma)──►  Férias Agendadas
                          │
                          └──(RH recusa, com justificativa)──►  Recusada
```

| Status no banco | Rótulo na tela | Quem avança |
|---|---|---|
| `pendente` | Aguardando Aprovação RH | RH ou Master aprova/recusa |
| `aprovada` | Aguardando Baixa DP | RH, DP ou Master confirmam a baixa |
| `confirmada` | Férias Agendadas | — |
| `recusada` | Recusada | — |

- **Saldo:** descontado **na aprovação** (`pendente` → `aprovada`), pelo valor `dias + (abono ? 10 : 0)`. Excluir um pedido aprovado ou confirmado devolve o saldo. O banco recusa a operação se o saldo ficasse negativo.
- **Abono pecuniário:** venda de 10 dias, que entram no custo do pedido junto com os dias de gozo.
- **Validação do pedido (no navegador):** a data de início não pode estar no passado e o custo não pode passar do **saldo livre**, que é o saldo menos os pedidos ainda pendentes.
- **Lançamento direto:** registra férias já realizadas ou combinadas fora do sistema. Entra como `confirmada`, sem aprovação, aceita datas passadas e só mexe no saldo se a opção "Descontar do saldo atual" estiver marcada. A justificativa fica como "Lançamento manual".
- **Visão do DP:** na lista de pedidos, o DP vê só os `aprovada` e `confirmada`.

### Status do colaborador (calculado em tempo real)

A função `statusOf(e)` cruza a data de hoje com os pedidos **confirmados** do colaborador. A ordem de prioridade é:

1. **Em Férias:** hoje está entre o início e o último dia de gozo.
2. **Retornando em Breve:** em férias e faltam 5 dias ou menos para o fim.
3. **Aguardando Aprovação:** existe pedido `pendente` ou `aprovada`.
4. **Férias Agendadas:** existe pedido confirmado com início futuro.
5. **Ativo / Trabalhando:** nenhum dos casos acima.

O último dia de gozo é `inicio + dias - 1`.

### Alerta de vencimento (regra dos 60 dias)

`urgencia(e)` só se aplica a quem tem **saldo maior que zero**. Calcula os dias até `limite2` (data limite do 2º período concessivo):

| Dias até o limite | Efeito |
|---|---|
| 31 a 60 | Linha amarela e tag "Vence em X dias"; banner laranja |
| 30 ou menos | Linha vermelha e tag; banner vermelho |
| Negativo | Tag "Vencido há X dias" |

O banner no topo lista os colaboradores em alerta visíveis ao usuário, ordenados pelo menor prazo.

### Outras regras

- **"Já pode sair de férias":** tag exibida para quem não tem nenhum pedido, tem saldo e já completou 365 dias desde a admissão (e não está em alerta).
- **Cartões do topo (KPIs):** Total de Colaboradores, Em Férias Hoje, Retornando em 5 dias, Pedidos Pendentes e Vencimento < 60 dias. Clicar em um filtra a lista; "Pedidos Pendentes" abre a aba Solicitações.
- **Colaborador sem vínculo:** não entra no monitoramento, nos alertas nem nas contagens. Aparece só na aba Vínculos, em destaque, até receber um gerente.
- **Exportação CSV:** separador `;`, codificação UTF-8 com BOM (abre direto no Excel), respeitando os filtros da tela. Colunas: código, nome, cargo, setor, gerente, status, limite do 2º período e saldo.

---

## 5. Módulos da interface (`app.js`)

O arquivo é organizado em seções numeradas por comentários.

| Seção | Conteúdo |
|---|---|
| 1. Configuração | URL e chave, cliente Supabase, constantes de status, `CAN`/`can`, `state`, utilitários (`esc` contra XSS, `btn`, `mgr`, `key`, `emailDe`) |
| 2. Datas | Funções sobre datas no formato `AAAA-MM-DD` em horário local: `hoje`, `addDays`, `diff`, `fmt`, `fim` |
| 3. Dados | `carregar()` (busca funcionários, pedidos e usuários), `run()` (executa uma consulta, recarrega e redesenha), `usuarios()` (chama a Edge Function) |
| 4. Regras de negócio | `team`, `statusOf`, `urgencia`, `podeSair`, `custo`, `disponivel`, definição dos KPIs |
| 5. Renderização | `render` e as funções `renderBanner`, `renderKpis`, `renderFilters`, `renderTable`, `renderRequests`, `renderVinculos`, `renderUsers` |
| 6. Ações | `acao` (pedidos), `acaoEmp` (vínculos, saldo), `exportCsv`, `applyLogo` |
| 7. Login | `entrar` (valida perfil e carrega), `carregando` (animação de 6 bolinhas), `preencherLogin` |
| 8. Eventos | `bind()` liga formulários, botões, filtros e tabelas |
| 9. Início | Liga os eventos e abre sempre na tela de login |

A tradução dos dados do RH para a tela acontece em `carregar()`: `unidade` vira `setor` e `funcao` vira `cargo`. O funcionário do RH é identificado pela dupla **unidade + código** (função `key`).

A tela de login e a animação de carregamento ficam em `style.css`: fundo escuro, cartão de vidro e uma luz que percorre a borda (gradiente cônico animado com `@property --ang`). Quem usa "reduzir movimento" no sistema vê as animações paradas.

---

## 6. Camada de dados: APIs, funções e Edge Function

O sistema não tem rotas próprias. As chamadas são feitas à API REST automática do Supabase (PostgREST), às funções do banco (RPC) e à Edge Function.

### Tabelas (REST)

| Operação | Chamada | Quem consegue (RLS) |
|---|---|---|
| Ler perfis | `GET /rest/v1/ferias_perfis` | qualquer usuário ativo |
| Inativar/reativar usuário | `PATCH /rest/v1/ferias_perfis?id=eq.{id}` | Master |
| Ler pedidos | `GET /rest/v1/ferias_pedidos` | Master/RH/DP todos; gerente só os dos seus vinculados |
| Criar pedido | `POST /rest/v1/ferias_pedidos` | Gerente (da própria equipe) e Master, sempre como `pendente` |
| Criar/editar vínculo | `POST` (upsert em `unidade,codigo`) e `PATCH /rest/v1/ferias_vinculos` | RH, DP, Master |
| Remover vínculo | `DELETE /rest/v1/ferias_vinculos?id=eq.{id}` | Master |
| Ler/gravar logo | `GET`/`POST /rest/v1/ferias_config` | leitura: todos; gravação: Master |

Não existe política de `UPDATE` nem `DELETE` em `ferias_pedidos`: pedidos só mudam pelas funções abaixo.

### Funções do banco (RPC)

Todas são `SECURITY DEFINER` com `search_path = public`, e a execução é revogada de `public` e `anon`.

| Função | Chamada | Quem pode | O que faz |
|---|---|---|---|
| `ferias_perfil_atual()` | uso interno (RLS) | — | Devolve o perfil do usuário logado, ou nulo se inativo ou sem perfil |
| `ferias_colaboradores()` | `POST /rest/v1/rpc/ferias_colaboradores` | Master, RH, DP, Gerente | Junta `funcionarios` (RH) com `ferias_vinculos`. Só funcionários ativos. Master/RH/DP recebem todos (inclusive sem vínculo); gerente só os vinculados a ele. **Não devolve salário.** |
| `ferias_mudar_pedido(p, acao, j)` | `POST /rest/v1/rpc/ferias_mudar_pedido` | conforme a ação | Ações: `ok` (RH/Master aprova e desconta saldo), `no` (RH/Master recusa; exige justificativa `j`), `fim` (RH/DP/Master confirma a baixa), `del` (Master exclui e devolve o saldo). Qualquer outra combinação gera erro "Ação não permitida". |
| `ferias_lancar(p_vinculo, p_inicio, p_dias, p_abono, p_descontar)` | `POST /rest/v1/rpc/ferias_lancar` | RH, DP, Master | Insere pedido já `confirmada`; desconta o saldo só se `p_descontar` for verdadeiro |

### Edge Function `ferias-usuarios`

Existe porque criar logins exige a chave `service_role`, que não pode ficar no navegador. É chamada por `sb.functions.invoke('ferias-usuarios', { body })`.

**Verificações em toda chamada:** o token do chamador é validado e o perfil dele em `ferias_perfis` precisa ser **Master e ativo**; caso contrário responde 401 ou 403.

| Ação (`acao`) | Corpo | Comportamento |
|---|---|---|
| `salvar` | `nome`, `email`, `perfil`, `setor`, `senha` | Se o login **não existe**, cria o usuário já confirmado (senha obrigatória, mínimo 6 caracteres). Se **já existe** (por exemplo, um login do sistema de RH), apenas cria ou atualiza o perfil, sem tocar na senha. Um Master existente não pode ser alterado por aqui. |
| `senha` | `id`, `senha` | Troca a senha de um usuário que tenha perfil no sistema de férias. Não afeta logins que só existem no RH. |

Respostas: `{ "ok": true }` em sucesso ou `{ "erro": "mensagem" }` com status 4xx/5xx. A mensagem de erro é exibida ao usuário em um alerta.

---

## 7. Estrutura de dados

### Diagrama de relacionamento

```
auth.users (Supabase)
    │ 1:1
ferias_perfis ───────────────┐
    │ 1:N (gerente_id)       │
ferias_vinculos ◄────────────┘      funcionarios (RH, só leitura)
    │  unidade + codigo  ═══════════════ unidade + codigo
    │ 1:N (vinculo_id)
ferias_pedidos

ferias_config (independente)
```

A ligação com `funcionarios` é lógica, pela dupla `unidade` + `codigo`; não há chave estrangeira para a tabela do RH.

### `ferias_perfis` — quem pode entrar no sistema

| Coluna | Tipo | Regras |
|---|---|---|
| `id` | uuid | PK; referencia `auth.users` (`on delete cascade`) |
| `nome` | text | obrigatório |
| `email` | text | obrigatório |
| `perfil` | text | `Master`, `RH`, `DP` ou `Gerente` |
| `setor` | text | opcional; usado só por gerentes (nome da equipe) |
| `ativo` | boolean | padrão `true` |

### `ferias_vinculos` — funcionário do RH ligado a um gerente

| Coluna | Tipo | Regras |
|---|---|---|
| `id` | bigint | PK, gerado automaticamente |
| `unidade` | text | obrigatório; vem do RH |
| `codigo` | text | obrigatório; vem do RH |
| `gerente_id` | uuid | obrigatório; referencia `ferias_perfis(id)` |
| `admissao` | date | obrigatório (o RH não guarda essa data) |
| `limite2` | date | obrigatório; fim do 2º período concessivo |
| `saldo` | int | padrão 30; `check (saldo >= 0)` |

Restrição `unique (unidade, codigo)`.

### `ferias_pedidos` — pedidos de férias

| Coluna | Tipo | Regras |
|---|---|---|
| `id` | bigint | PK, gerado automaticamente |
| `vinculo_id` | bigint | referencia `ferias_vinculos(id)` (`on delete cascade`) |
| `inicio` | date | obrigatório |
| `dias` | int | `check (dias between 1 and 30)` |
| `abono` | boolean | padrão `false` (venda de 10 dias) |
| `status` | text | `pendente` (padrão), `aprovada`, `confirmada` ou `recusada` |
| `justificativa` | text | motivo da recusa ou "Lançamento manual" |

### `ferias_config` — configurações

| Coluna | Tipo | Regras |
|---|---|---|
| `chave` | text | PK (hoje só `logo`) |
| `valor` | text | para a logo, a imagem em base64 (data URL), limitada a 500 KB pela interface |

### Tabela do RH usada (somente leitura)

`public.funcionarios`: `codigo`, `nome`, `funcao`, `unidade`, `ativo`. As demais colunas da tabela (como `salario`) não são lidas pelo sistema.

### Políticas RLS

| Tabela | Política | Comando | Regra |
|---|---|---|---|
| `ferias_perfis` | `perfis_ler` | select | a própria linha, ou qualquer perfil se o usuário estiver ativo |
| `ferias_perfis` | `perfis_master` | todos | só Master |
| `ferias_vinculos` | `vinc_ler` | select | Master/RH/DP todos; gerente só `gerente_id = auth.uid()` |
| `ferias_vinculos` | `vinc_inserir`, `vinc_editar` | insert, update | RH, DP, Master |
| `ferias_vinculos` | `vinc_remover` | delete | só Master |
| `ferias_pedidos` | `ped_ler` | select | Master/RH/DP todos; gerente só os dos seus vinculados |
| `ferias_pedidos` | `ped_inserir` | insert | `status = 'pendente'` e (Master, ou Gerente dono do vínculo) |
| `ferias_config` | `config_ler` | select | anônimos e autenticados (a logo aparece na tela de login) |
| `ferias_config` | `config_gravar` | todos | só Master |

### Permissões de tabela (`GRANT`)

Projetos novos do Supabase não liberam tabelas criadas pelo SQL Editor para a API. O `schema.sql` concede explicitamente:

- `authenticated`: `select, insert, update, delete` em `ferias_perfis` e `ferias_vinculos`; `select, insert` em `ferias_pedidos`; `select, insert, update` em `ferias_config`.
- `anon`: `select` em `ferias_config`.
- `service_role`: `select, insert, update` em `ferias_perfis` (usado pela Edge Function).

---

## 8. Segurança

- **A segurança está no banco.** A chave `anon` no navegador é pública por definição; sem uma sessão de usuário ativo, as políticas RLS não devolvem dados. Esconder botões na interface é só conveniência.
- **Chave de serviço isolada.** A `service_role` existe apenas dentro da Edge Function, nunca no código do navegador.
- **Funções `SECURITY DEFINER`** fixam o `search_path`, verificam o perfil do chamador dentro da própria função e têm a execução revogada de `public` e `anon`.
- **Salários protegidos.** O RH guarda salário na tabela `funcionarios`; a função `ferias_colaboradores()` escolhe explicitamente as colunas devolvidas e não inclui esse dado.
- **Fluxo imposto no servidor.** Pedidos não têm `UPDATE`/`DELETE` direto; só a função `ferias_mudar_pedido` altera o status, e ela valida quem pode fazer cada passo.
- **XSS.** Todo texto vindo do banco é escapado antes de entrar no HTML (`esc`).
- **Sessão.** Só em memória, sem login automático; logout local.
- **Dependências externas.** Lucide e supabase-js são carregados de CDN com versão fixa. Para ambientes mais restritos, hospede os dois arquivos junto do sistema.

---

## 9. Limitações conhecidas

- Não há verificação de sobreposição de datas entre pedidos do mesmo colaborador.
- Não há trilha de auditoria (quem aprovou ou excluiu o quê e quando).
- A política de senha é só o mínimo de 6 caracteres da Edge Function.
- Todos os registros visíveis ao usuário são carregados de uma vez; sem paginação. Adequado para algumas centenas de funcionários.
- O saldo é um número mantido manualmente (e pelas aprovações); o sistema não calcula períodos aquisitivos a partir da admissão. A data limite do 2º período é informada no vínculo.
- O "Descontar do saldo atual" do lançamento direto depende do operador saber se o saldo informado já considerava aquelas férias.
- Depende da tabela `funcionarios` do RH: se o nome das colunas mudar, a função `ferias_colaboradores()` precisa ser ajustada.

---

## 10. Painel de Análise

Aba **Painel de Análise**, disponível para todos os perfis (Gerente, RH, DP e Master). É uma visão **somente leitura**: usa os dados que o sistema já carrega (`state.db`), sem nova consulta, sem tabela nova e **sem migração de banco**. Quem já tem a regra de visibilidade (`team()`) continua com ela: o Gerente vê só a própria equipe e o DP só as unidades dele.

### Filtros

| Filtro | Descrição |
|---|---|
| Próximos (meses) | Janela de análise a partir de hoje: 1 a 36 meses (padrão 6). Aceita qualquer número, não só os sugeridos. |
| Mostrar | **Com férias no período** (padrão), **Sem férias no período (com saldo)** ou **Todos**. |
| Unidade | Restringe a análise a uma unidade (a lista só traz as unidades que o usuário enxerga). |

Contam como férias no período os pedidos **pendentes, aprovados e confirmados** que se sobrepõem à janela (pedidos recusados não contam).

### O que o painel mostra

- **Cartões:** colaboradores analisados, com férias no período, dias de férias programados, soma dos dias disponíveis e quem está sem férias e com saldo. Os cartões consideram a unidade filtrada, independentemente do filtro "Mostrar".
- **Gráfico por mês:** quantos colaboradores têm férias em cada mês da janela (barras em CSS, sem biblioteca).
- **Tabela por prioridade**, com: posição, colaborador (unidade e cargo), data em que completou 1 ano de casa, períodos de férias e situação do pedido, dias programados (com barra: programado × disponível), dias disponíveis após as férias e limite do 2º período.

### Regras

- **Prioridade:** quem completou 1 ano de casa (admissão + 12 meses) há mais tempo fica acima. Empate: vencimento do 2º período mais próximo e, depois, nome. Quem ainda não completou 1 ano aparece abaixo, com a data em que completará.
- **Dias disponíveis após:** é `disponivel(e)`, o saldo menos os pedidos ainda pendentes. Férias aprovadas ou confirmadas já foram descontadas do saldo.
- **Alerta "Sobram N d":** aparece quando o colaborador tem férias no período com **menos de 30 dias** e ainda sobram dias disponíveis. "Sem programação" aparece para quem não tem férias no período e tem saldo.
- **Limite do 2º período:** no painel e no Excel aparece sempre com a folga de 60 dias (data real − 60), para todos os perfis (`limiteAna`), coerente com o "Vence em X dias". As demais telas continuam como antes (`limiteExibido`).

### Exportação em Excel (.xlsx)

O botão **Baixar Excel (.xlsx)** gera o arquivo `analise-ferias-AAAA-MM-DD.xlsx` no navegador, **sem biblioteca externa** (planilha XML dentro de um ZIP sem compressão, montado em `xlsxBlob`/`zipSemCompressao`). Respeita os filtros da tela e tem duas planilhas:

- **Análise:** uma linha por colaborador na ordem de prioridade, com cabeçalho fixo e filtro automático. As datas são datas de verdade (ordenam e filtram no Excel). Colunas: prioridade, código, colaborador, cargo, unidade, responsável, admissão, data de 1 ano, já completou, limite do 2º período, saldo atual, dias programados, períodos, situação dos pedidos, disponível após e observação.
- **Resumo:** filtros usados, perfil de quem gerou, totais e colaboradores em férias por mês.

### Onde está no código

| Arquivo | Acréscimo |
|---|---|
| `index.html` | Botão da aba (`#tabAna`) e `<section id="ana">` |
| `app.js` | Seção **10. Painel de análise**: `analiseDados`, `renderAnalise`, `bindAnalise`, `exportarAnalise`, `xlsxBlob`, `zipSemCompressao`. `render()` chama `renderAnalise()` e a inicialização chama `bindAnalise()` |
| `style.css` | Bloco "Painel de análise" no final do arquivo |

---

## 11. Período aquisitivo e trava do DP

Requer `migracao_periodo.sql` (migração 4). Sem ela o sistema funciona como antes e o campo novo fica oculto.

### Período aquisitivo (ano de referência)

Cada pedido guarda o período aquisitivo a que se refere, mesmo que as férias sejam tiradas depois. Exemplo: o direito existe desde 01/07/2026, as férias começam em 01/01/2027 e são referentes a **2025/2026**.

- **Cálculo:** os períodos começam na admissão e se repetem a cada 12 meses (admissão + n anos). O rótulo mostra os anos de início e fim (`2025/2026`; se o período começa em 1º de janeiro, só o ano).
- **Banco:** coluna `ferias_pedidos.periodo_inicio` (data em que o período começou). Pedido que chega sem período recebe o **último período completo na data de início das férias** (gatilho `ferias_trg_periodo`), no mínimo o 1º. Pedidos antigos foram preenchidos do mesmo jeito pela migração.
- **Telas:** os formulários de solicitação e de lançamento direto têm o campo **Período aquisitivo**, com o último completo já selecionado (muda junto com a data de início, a menos que o usuário escolha outro). A aba Solicitações mostra "Ref. 2025/2026" sob o nome, e o mesmo aparece no painel de análise, no Excel e nos alertas do sino.
- **Tolerância:** `state.refOk` é detectado por uma consulta de teste à coluna; sem a migração o campo some e nada quebra.

### O DP não decide as próprias solicitações

O DP não aprova, recusa, reduz dias nem dá baixa nos pedidos dos funcionários **vinculados a ele**, e também não faz lançamento direto para eles. Isso fica com o RH ou o Master. A regra está em `ferias_mudar_pedido` e `ferias_lancar` (o banco recusa mesmo se alguém contornar a tela); na tela os botões somem e aparece "Decisão do RH ou Master". Nos pedidos de funcionários de gerentes das unidades dele, o DP continua decidindo normalmente. Os alertas de nova solicitação do DP vão para RH e Master.

**Visão Geral:** a coluna **Ano aquisitivo** mostra o período das próximas férias programadas (ou em andamento); sem programação, mostra o último período completo (`anoAquisitivoHtml`). O seletor dos formulários mostra só o ano (ex.: `2025/2026`), sem as datas.
A coluna **Ano aquisitivo** também está no painel de análise, no Excel e no CSV da Visão Geral (mesma regra).

---

## 12. Último período quitado e limite calculado

Requer `migracao_quitado.sql` (migração 5). Sem ela, o "Limite 2º período" continua digitado à mão.

**Ideia:** o responsável informa **uma vez** o último período aquisitivo já quitado do colaborador (aba Vínculos, campo **Último período quitado**, ex.: 2023/2024). Daí em diante o sistema calcula e avança sozinho.

- **Limite calculado:** limite = fim do próximo período aquisitivo + 12 meses. Ex.: quitado 2023/2024 (início 01/07/2023) → próximo 2024/2025, que termina em 30/06/2025 → limite **30/06/2026**. No banco, `quitado_ate + 36 meses − 1 dia` (gatilho `ferias_trg_limite`, que vale mesmo se alguém tentar digitar outra data). Na tela, o campo do limite fica só leitura e mostra o valor calculado.
- **Avanço automático:** quando um pedido vira **confirmado** (baixa do DP/Master ou lançamento direto), o período do pedido passa a ser o último quitado, se for mais novo que o atual (`greatest`, nunca volta). O limite avança junto. O gatilho é `ferias_trg_quitar`. Aprovar não quita; só a baixa ou o lançamento.
- **Como inicializar:** pelo campo no vínculo, ou lançando a última férias do colaborador (lançamento direto) com o período correto.
- **Padrões da tela:** o campo **Período aquisitivo** do pedido oferece só os períodos ainda não quitados, com o mais antigo (o próximo a quitar) selecionado. A coluna **Ano aquisitivo** da Visão Geral mostra o próximo a quitar quando não há férias programadas. A aba Vínculos mostra "calculado · quitado até 2023/2024" sob o limite.
- **Quem não foi inicializado** continua com o limite digitado, como antes. A migração não preenche nada nos colaboradores já cadastrados.
- **Limitações:** o avanço acontece na baixa, mesmo que as férias sejam fracionadas ou só parte dos 30 dias. Excluir um pedido confirmado (Master) não desfaz o período quitado: corrija no vínculo.
- **Tolerância:** `state.quitOk` é detectado pela consulta a `ferias_vinculos.quitado_ate`; sem a migração o campo e a explicação ficam ocultos.

---

## 13. RH solicita, confirma a baixa e lança férias

Requer `migracao_rh.sql` (migração 6) e o `app.js` novo.

| Ação | Antes | Agora |
|---|---|---|
| Solicitar férias | Gerente, DP, Master | **Gerente, RH, DP, Master** |
| Confirmar a baixa | DP, Master | **RH, DP, Master** |
| Lançamento direto | DP, Master | **RH, DP, Master** |

- **Solicitar (RH):** o RH solicita para **qualquer colaborador**, de todas as unidades, e não segue a regra de data do Gerente. Na tela, o formulário aparece para o RH com um aviso explicando isso (`CAN.criar`). No banco, a política `ped_inserir` aceita `Master` e `RH` em qualquer vínculo, e `Gerente`/`DP` só nos vinculados a eles.
- **Baixa e lançamento:** `ferias_mudar_pedido` (ação `fim`) e `ferias_lancar` passam a aceitar o RH. Baixa e lançamento continuam quitando o período aquisitivo (capítulo 12).
- **Alertas:** a nova solicitação criada pelo RH avisa os outros RH, o Master e o DP das unidades do pedido (quem criou não recebe).
- **Não mudou:** o DP continua sem decidir ou lançar para os funcionários vinculados a ele. O RH continua só consultando os vínculos (editar vínculo e ajustar saldo ficam com DP e Master).

---

## 14. Ano de referência escolhido por quem aprova

Requer `migracao_referencia.sql` (migração 7, parte 8 do `schema_completo.sql`) e o `app.js` novo. O Gerente não precisa entender "período aquisitivo": quem decide a referência é o RH, o DP ou o Master, na hora de aprovar.

### Gerente
- O formulário de solicitação **não mostra** o campo "Período aquisitivo" e o app não envia `periodo_inicio`; o trigger `ferias_trg_periodo` grava o **padrão** (próximo período a quitar, ou o período da admissão, como antes).
- A referência só aparece para o Gerente **depois que o pedido é aprovado** (`refVisivel`): lista de pedidos ("Ref. 2025/2026"), alertas de aprovação/redução, Painel de Análise e Excel.
- A coluna **Ano aquisitivo** deixa de existir para o Gerente na Visão Geral, no Painel de Análise (classe CSS `sem-ano`) e na planilha Excel.

### RH, DP e Master
- Na aba Solicitações, cada pedido **pendente** ganha um seletor "Ref." ao lado de **Aprovar**, com os períodos **ainda não quitados** (a partir de `quitado_ate + 12 meses`; sem período quitado, todos desde a admissão). Já vem marcado o período do pedido (o padrão), então basta aprovar.
- Ao aprovar, o app chama `ferias_mudar_pedido(p, 'ok', null, null, p_periodo)`. O `p_periodo` só é enviado quando o valor foi **trocado**; sem troca vale a chamada anterior (compatível com bancos sem a migração 7).
- A redução de dias de um pedido pendente (que também aprova) mantém o período padrão.
- Os formulários de solicitação (RH, DP, Master) e de lançamento direto continuam com o campo "Período aquisitivo".

### Banco
- `ferias_mudar_pedido` ganha o parâmetro `p_periodo date default null`: na ação `ok`, `periodo_inicio = coalesce(p_periodo, periodo_inicio)`, gravado **antes** do alerta de aprovação (o alerta já leva o período escolhido) e antes da baixa (que quita esse período).
- A assinatura antiga (4 parâmetros) é removida (`drop function`) para não gerar duas versões da função.
- Exemplo testado: Gerente pede férias com `quitado_ate = 12/03/2024` (padrão 2025/2026); o RH aprova escolhendo 2026/2027; na baixa, `quitado_ate` vira 12/03/2026 e o limite passa a 11/03/2029.

### Onde está no código
`refVisivel`, `periodosAbertos`, `seletorReferencia`, `acao('ok')`, `renderRequests`, `renderTable`, `renderPeriodos` (oculta o campo do Gerente), `renderAnalise` e `exportarAnalise` (`semAno`) no `app.js`; `.refsel` e `.sem-ano` no `style.css`.

### Período parcialmente tirado
Se o colaborador tirou só parte de um período (ex.: 15 dias de 2025/2026), informe como **último período quitado** o anterior (2024/2025) e ajuste o **saldo** para os dias que faltam. Não use o lançamento direto para os dias já tirados: ele quita o período inteiro. A baixa dos dias restantes quita o período.

---

## 15. Afastamento pelo INSS

Requer `migracao_afastamento.sql` (migração 8, parte 9 do `schema_completo.sql`) e o `app.js` novo. Sem a migração, os botões não aparecem e o sistema funciona como antes (sonda `afastOk`).

### Regras
- **Quem registra:** RH, DP e Master (o DP e os demais respeitam as unidades do usuário). O Gerente não registra nem vê botões.
- **Enquanto afastado** (`ferias_vinculos.afastado_desde` preenchido):
  - status **Afastado (INSS)** na Visão Geral (`STATUS[5]`, classe `s-afast`);
  - `urgencia()` devolve nulo: sai da faixa vermelha, do KPI de vencimento e dos "Vence em X dias";
  - sai do Painel de Análise (`analiseDados`) e do Excel, e das listas de solicitação e de lançamento direto; "Já pode sair de férias" não aparece;
  - o banco recusa **novo pedido e lançamento direto** (trigger `ferias_pedido_afastado`, `before insert` em `ferias_pedidos`). Pedidos pendentes anteriores continuam e podem ser recusados.
- **Retorno:** `ferias_retornar(p_vinculo, p_retorno, p_reiniciar)` limpa `afastado_desde` e, com `p_reiniciar = true` (padrão), faz `quitado_ate = retorno − 12 meses`. O próximo período a quitar passa a começar no retorno, o trigger `ferias_trg_limite` recalcula o limite (**retorno + 24 meses − 1 dia**) e o período padrão dos novos pedidos também parte do retorno.
- **Seis meses:** o app avisa quando o afastamento teve até 180 dias (em regra não reinicia o período) e pergunta se deve reiniciar mesmo assim; acima de 180 dias o reinício é direto. A regra legal (CLT, art. 133) deve ser confirmada com o DP/jurídico.
- **Saldo:** não é alterado no retorno; o DP/Master ajusta pelo botão **Saldo** se for o caso.
- **Histórico:** tabela `ferias_afastamentos` (início, fim, se reiniciou, quem registrou), com RLS de leitura herdada dos vínculos.

### Funções do banco
| Função | O que faz |
|---|---|
| `ferias_afastar(p_vinculo, p_inicio)` | Marca o afastamento; recusa se já houver um aberto |
| `ferias_retornar(p_vinculo, p_retorno, p_reiniciar default true)` | Encerra o afastamento; recusa retorno anterior ao início |

### Períodos depois de um reinício
Como o período passa a partir de `quitado_ate + 12 meses` (e não mais do aniversário de admissão), `renderPeriodos` e `periodosAbertos` usam `periodosAPartir(prox, ate)` quando há período quitado. No caso comum (quitado em um aniversário) o resultado é o mesmo de antes.

### Exemplo testado
Quitado 12/03/2024; afastado em 10/01/2026; retorno em 14/09/2026 reiniciando: `quitado_ate = 14/09/2025`, o próximo período a quitar começa em **14/09/2026** e o limite fica em **13/09/2028**; um pedido novo já nasce com referência 2026/2027. Testado também: Gerente não registra; pedido e lançamento durante o afastamento são recusados; a migração pode ser executada mais de uma vez.

---

## 16. Etiqueta "Já pode sair de férias"

Correção no `podeSair` (`app.js`). Antes, a etiqueta aparecia para quem tinha saldo, nenhum pedido e mais de 12 meses de casa, **mesmo com o último período quitado informado**. Isso marcava como "já pode sair" quem ainda estava dentro do período aquisitivo em curso.

Regra atual (continua exigindo: sem afastamento, sem pedidos e saldo maior que zero):
- **Com período quitado informado:** só aparece quando o próximo período a quitar já foi completado, ou seja, `quitado_ate + 24 meses <= hoje`. É a mesma conta da nota "já completo" da coluna Ano aquisitivo.
- **Sem período quitado:** vale a regra anterior (12 meses de casa, para a 1ª férias).

Exemplo: admissão 13/01/2020 e último quitado 2025/2026 (`quitado_ate = 13/01/2025`). O período 2026/2027 só completa em 13/01/2027, então a etiqueta só aparece a partir dessa data.

---

## 17. Prioridade a partir das últimas férias, DP só solicita e busca de colaborador

### Painel de Análise: prioridade pelo período aquisitivo
- Antes a prioridade e a coluna "Completou 1 ano" partiam da **admissão** (admissão + 12 meses). Agora partem das **últimas férias lançadas**.
- `inicioProxPeriodo(e)`: início do próximo período a quitar = `quitado_ate + 12 meses`; sem `quitado_ate`, o período do último pedido confirmado + 12 meses; sem nada, a admissão.
- `direitoDesde(e) = inicioProxPeriodo(e) + 12 meses`: fim do período aquisitivo, quando o colaborador passa a ter direito às férias. É a data usada na ordenação do painel (quem tem direito há mais tempo fica no topo; desempate pelo limite do 2º período e depois pelo nome).
- Colunas renomeadas: **Direito às férias desde** (tela) e, no Excel, **Direito às férias desde** e **Já tem direito?**. Quem ainda está no período em curso aparece como "Em dd/mm/aaaa · período em curso".
- A etiqueta "Já pode sair de férias" (capítulo 16) usa a mesma função: `podeSair` exige `direitoDesde(e) <= hoje`.
- Exemplo: admissão 13/01/2020 e último quitado 2025/2026 (`quitado_ate = 13/01/2025`): o próximo período (2026/2027) completa em 13/01/2027, que passa a ser a data de prioridade.

### DP só solicita (migração 9: `migracao_dp_solicita.sql`, parte 10 do `schema_completo.sql`)
- `CAN.lancar = ['RH','Master']` e `ferias_lancar` recusa o DP no banco. O formulário "Lançamento direto" não aparece para o DP.
- O DP continua solicitando férias (`CAN.criar`) **para os funcionários vinculados a ele**, em qualquer dia do mês: a regra de data (dia 15/16) vale só para o Gerente.
- A solicitação do DP gera o alerta de **nova solicitação** (sino) para RH, Master e demais DPs da unidade; o autor não recebe o próprio alerta. A decisão (aprovar, recusar, reduzir) é do RH ou do Master, pois o DP não decide pedidos dos vinculados a ele.
- Testado no banco: DP em `ferias_lancar` retorna "Lançamento direto é feito pelo RH ou pelo Master…"; RH lança normalmente; pedido do DP gera o alerta para o RH.

### Busca de colaborador nos formulários da aba Solicitações
- Os campos "Colaborador" dos formulários de **solicitação** e de **lançamento direto** usam a mesma busca da aba Vínculos (`bindEmpBusca`): digite parte do nome, do código, da unidade ou do cargo (sem acento/maiúscula), setas ↑/↓, Enter para escolher, Esc para fechar.
- Os `<select name="emp">` continuam existindo (ocultos) e guardam o id escolhido; por isso `renderPeriodos`/`bindPeriodos` seguem iguais. Digitar de novo limpa a escolha anterior e o envio sem escolher mostra um aviso.
- As listas respeitam as regras anteriores: afastados não aparecem; o DP só vê os vinculados a ele; o Gerente, a própria equipe.

---

## 18. Período aquisitivo automático: só o RH escolhe

Requer `migracao_periodo_rh.sql` (migração 10, parte 11 do `schema_completo.sql`) e o `app.js`/`index.html`/`style.css` novos. Substitui a regra do capítulo 14 ("RH, DP e Master escolhem ao aprovar"): o período aquisitivo é um **controle do RH**.

### Regra
- **Automático:** o período do pedido é sempre o **próximo período ainda não quitado** (`quitado_ate + 12 meses`; sem período quitado, o padrão histórico do trigger `ferias_trg_periodo`).
- **Só o RH altera:** ao solicitar, ao aprovar (seletor "Ref." ao lado de **Aprovar**) e ao lançar direto. Para **DP, Master e Gerente** é só informativo:
  - nos formulários de solicitação e de lançamento o campo "Período aquisitivo" aparece **apagado** (`disabled`, não é enviado); no formulário do Gerente ele continua oculto;
  - na lista de pedidos aparece o texto "Ref. 2025/2026" (o Gerente só o vê depois da aprovação, como antes); não há seletor ao aprovar.
- **O RH vê o período em destaque:** na lista de solicitações o texto vira **"Período aquisitivo 2025/2026"** e o alerta de nova solicitação do sino mostra "· período aquisitivo 2025/2026".

### Banco (garantia no servidor)
- `ferias_trg_periodo` (before insert em `ferias_pedidos`): se quem insere **não é RH** (e há usuário autenticado), qualquer `periodo_inicio` enviado é descartado e o automático é gravado. Vale também para o lançamento direto do Master (`ferias_lancar` ignora `p_periodo`).
- `ferias_mudar_pedido(..., p_periodo)`: o período só é trocado quando `papel = 'RH'`; para os demais perfis o parâmetro é ignorado, sem erro.
- Testado: Gerente forçando 2020/2021 gravou o automático (2025/2026); DP tentando trocar na aprovação não alterou; Master lançando com `p_periodo` gravou o automático; RH solicitou com 2026/2027 e, ao aprovar, trocou para 2024/2025 e ambos valeram.

### Observação
Como o período automático é o próximo a quitar, o RH deve informar o último período quitado de cada colaborador (aba Vínculos ou lançando a última férias): sem essa informação o sistema usa o padrão histórico (último período completo na data de início das férias).

---

## 19. O DP não aprova solicitações

Requer `migracao_dp_nao_aprova.sql` (migração 11, parte 12 do `schema_completo.sql`) e o `app.js` novo. Substitui as regras anteriores em que o DP aprovava/recusava/reduzia pedidos de colaboradores que não eram vinculados a ele.

- **DP:** solicita, vincula, consulta e confirma baixa (exceto dos colaboradores vinculados a ele). **Não** aprova, recusa nem reduz dias; na lista de solicitações aparece apenas "Decisão do RH ou Master".
- **RH e Master:** aprovam, recusam e reduzem dias.
- **Front-end:** `CAN.aprovar = ['RH','Master']`; os botões Aprovar/Recusar/Reduzir dias deixam de aparecer para o DP.
- **Banco:** `ferias_mudar_pedido` recusa `ok`, `no` e `reduzir` do DP ("O DP não aprova, recusa nem reduz solicitações de férias…") e só aceita esses papéis RH/Master nas três ações. Baixa (`fim`) continua permitida ao DP, menos nos próprios vinculados.

---

## 20. Solicitação só para quem já tem direito

Só front-end (`app.js`, `index.html`); sem migração.

- A lista de colaboradores do formulário de **Solicitações** (`paraSolicitar`) passa a trazer apenas quem satisfaz `temDireito(e)`: não está afastado (INSS), tem `saldo > 0` e `direitoDesde(e) <= hoje()` (período aquisitivo já completo, a mesma base do "Já pode sair de férias" e do Painel de Análise).
- Quem ainda está em período em curso, está sem saldo ou afastado não aparece na busca. Um aviso no formulário explica o critério, e o formulário fica sempre visível para quem pode solicitar (a busca mostra "Nenhum colaborador encontrado" se ninguém atende).
- Não altera o **Lançamento direto** (RH e Master), que continua listando todos os colaboradores não afastados, pois serve para registrar férias já gozadas.
- A regra é de tela (a validação de datas e de saldo continua no banco).

---

## 21. DP solicita para qualquer colaborador das unidades dele

Requer `migracao_dp_solicita_unidade.sql` (migração 12, parte 13 do `schema_completo.sql`) e o `app.js` novo. Substitui as menções anteriores de que o DP só solicitava para os vinculados a ele.

- **DP:** solicita férias para qualquer colaborador das unidades que ele atende (desde que tenha direito, capítulo 20). A lista do formulário não filtra mais por `gerente_id`.
- **Gerente:** só os vinculados a ele. **RH e Master:** qualquer colaborador.
- **Banco:** a policy `ped_inserir` passa a aceitar o DP quando `ferias_unidade_permitida(unidade)` do vínculo, sem exigir `gerente_id = auth.uid()`.
- **Inalterado:** o DP continua sem aprovar/recusar/reduzir (capítulo 19), sem lançamento direto (capítulo 17) e sem dar baixa nos vinculados a ele mesmo.
