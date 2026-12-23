# Lesty Backend — corrigido e pronto pro Render.com

Backend HTTP do jogo **Lesty** (`com.kitkagames.lesty`, versão 0.41, Unity/Backbone).
O APK aponta para `https://backendforfallslide.onrender.com` — **mantenha esse mesmo
nome no serviço do Render** (ou edite a `BackendUrl` no APK) para o jogo continuar
conectando sem precisar de novo APK.

## Bugs corrigidos (confirmados testando o backend atual ao vivo)

1. **Página inicial com erro 500** — `GET /` retornava
   `Dashboard não encontrado: /opt/render/project/src/UI/Dashboard/index.html`.
   Agora a página é servida embutida no `server.js` (nenhum arquivo externo necessário).
2. **Rotas do jogo em 404 com corpo `{}`** — `/api/v1/ping`, `/api/v1/userLogin`,
   `/api/v1/userGet`, `/api/v1/userChangeNick`, `/api/v1/notificationGetActive` etc.
   Todas foram implementadas com os campos que o cliente Backbone lê (`User`, `userData`, `token`...).
3. **Troca de nick quebrada no jogo** — `/api/v1/userChangeNick` implementado, com
   validação (3–20 caracteres), hash no formato `nick#1234` e cooldown opcional.
   Inclui a correção do erro **"Nome já utilizado. Escolha outro."** mesmo sem
   ninguém ter jogado: o backend antigo recusava o nick por colisão com o
   registro fantasma do próprio jogador. Agora, repetir o próprio nick é
   sucesso, e dois jogadores podem ter o mesmo nick base — a diferença é o
   `#hash` (ex.: `NovoNick#1234` e `NovoNick#9876`).
4. **Setnick pelo bot do Discord** — novo endpoint `POST /api/discord/setnick`
   (detalhes abaixo), usando a API oficial do Discord.

> **Sobre o erro da foto "Grupo / Game does not exist":** essa mensagem vem do
> **Photon** (salas multiplayer), não deste backend HTTP. Acontece quando o código
> da sala não existe mais, a sala fechou, ou os jogadores estão com APK/região/
> versão diferentes. O que resolve: mesmo APK nos dois celulares, criar o grupo
> de novo e entrar com o código exatamente como aparece. Diagnóstico em
> `GET /api/photon/info` (AppId do APK: `e8f07acf-6adf-44ef-95a8-42f1f565705b`).
> Se mesmo assim só acontecer no seu servidor privado, me manda as próximas fotos
> que eu ajusto a parte de grupo/Photon do APK.

## Como subir no Render.com

1. Crie um **New Web Service** e conecte este projeto (ou suba os arquivos deste ZIP).
2. Configurações:
   - **Runtime:** Node
   - **Build Command:** `npm install`
   - **Start Command:** `node server.js`
   - **Nome do serviço:** `backendforfallslide` (pra URL continuar igual à do APK)
3. Em **Environment**, adicione as variáveis do `.env.example` (abaixo).
4. Deploy. Teste abrindo `https://backendforfallslide.onrender.com/` — deve mostrar
   a página "Lesty Backend online" (antes dava erro 500).

O `render.yaml` já vem preenchido: se você usar **New > Blueprint**, ele cria tudo sozinho.

## Variáveis de ambiente (Render > Environment)

| Variável | Obrigatória | O que é |
|---|---|---|
| `DISCORD_BOT_TOKEN` | p/ setnick Discord | Token do seu bot (Developer Portal > Bot > Token). Nunca coloque no código. |
| `DISCORD_GUILD_ID` | p/ setnick Discord | ID do seu servidor do Discord |
| `DISCORD_SETNICK_SECRET` | recomendada | Segredo que seu bot envia no header `x-api-secret` |
| `NICK_COOLDOWN_HOURS` | não | Cooldown entre trocas de nick no jogo (padrão `0` = sem cooldown) |
| `FREE_SHOP` | não | `true` = loja liberada no servidor privado (padrão) |

> Não precisa criar a variável `PORT` — o Render define sozinho.

## Setnick pelo bot do Discord

Seu bot chama (servidor→servidor):

```
POST https://backendforfallslide.onrender.com/api/discord/setnick
Header: x-api-secret: SEU_SEGREDO
Body:   { "discordUserId": "123456789", "nick": "NovoNick" }
```

- Troca o nick do membro **no servidor do Discord** (`PATCH /guilds/{guild}/members/{user}`).
- Se o usuário do jogo já estiver vinculado (`POST /api/discord/link`), troca junto.
- O bot precisa estar **no servidor**, com permissão de gerenciar membros, e acima
  do cargo da pessoa (hierarquia de cargos do Discord).

Exemplo rápido em JavaScript (no seu bot):

```js
await fetch('https://backendforfallslide.onrender.com/api/discord/setnick', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', 'x-api-secret': process.env.DISCORD_SETNICK_SECRET },
  body: JSON.stringify({ discordUserId: user.id, nick: 'NovoNick' })
});
```

## Nick colorido: só para autorizados

Por padrão, **ninguém** consegue usar `<color>` no nick: quem não for
autorizado tem a tag removida no setnick (jogo e Discord) e o nick é salvo
sem cor. Pra liberar alguém, coloque **um** dos IDs dela nas variáveis do
Render (separar vários por vírgula):

| Variável | Valor |
|---|---|
| `COLORED_NICK_DISCORD_IDS` | ID(s) de usuário do Discord liberados |
| `COLORED_NICK_USER_IDS` | ID(s) do jogo liberados (`id`, `uniqueId` ou `deviceId`) |
| `COLORED_NICK_ROLE_IDS` | ID(s) de cargo do Discord liberados (checado no setnick pelo bot) |

`COLORED_NICK_ALLOW_ALL=true` libera todo mundo (não recomendado).
Autorizado mantém `<color=...>`/`<#hex>` no nick do jogo; no Discord o nick
continua limpo, porque o Discord não renderiza essas tags.

## Bug do mapa girando infinito (depois do GO no grupo)

Sintoma: entra no grupo com o amigo, dá GO, e no celular do amigo o mapa
fica rodando/loading infinito. Causa: cada celular criava uma sessão de
partida diferente no backend (mapa/seed diferentes). Correção: a sessão é
**única por código do grupo** — mesmo `partyCode` = mesma sessão, mesmo
mapa e mesmo `seed` pra todo mundo (`gameSessionCreate`, `gameSessionGet`
e `tournamentPartyJoinByCode`/`CreateCode` devolvem sempre os mesmos dados).
Importante: os dois precisam estar com o **mesmo APK** e entrar pelo mesmo
código de grupo; se ainda girar, é o Photon (salas) — me manda foto/vídeo.

## Bot cria ID e conecta o jogador ao backend pelo ID

Sim: o backend cria o ID do jogador e o bot conecta nele. Todas as chamadas
usam o header `x-api-secret: SEU_SEGREDO` (o mesmo do setnick):

```
POST /api/bot/create-id          {discordUserId, nick?} -> {playerId, ...}
POST /api/bot/link-id            {discordUserId, playerId}
POST /api/bot/authorize-color    {discordUserId?, playerId?, roleId?, allowed:true|false}
GET  /api/bot/whoami?discordUserId=...   (ou ?playerId=...)
```

- `create-id`: se a pessoa já existe pelo Discord ID, devolve o mesmo
  `playerId`; senão cria a conta já vinculada. O jogador entra no jogo com
  `uniqueId`/`id` = esse `playerId`.
- `link-id`: vincula um `playerId` que já existe no jogo ao Discord ID.
- `authorize-color`: libera/bloqueia nick colorido **salvo no banco** —
  não precisa mexer nas variáveis do Render pra autorizar alguém.

## Teste local

```
npm install
npm test
```

## Observações

- **Banco de dados:** o backend já usa **Postgres** quando a variável
  `DATABASE_URL` existe (tabela `lesty_kv`, chave/valor JSON) — persiste entre
  deploys e reinícios. Sem `DATABASE_URL`, ele cai pro arquivo local
  `data/db.json` (bom só pra teste local; no free do Render esse arquivo zera).
  Pra ativar no Render: crie um **Postgres** (New > Postgres) e conecte ele ao
  Web Service — o Render injeta a `DATABASE_URL` sozinho. Usando o
  `render.yaml` (Blueprint), o banco `lesty-db` já é criado junto.
  Pra conferir qual banco está ativo: abra `/health` (campo `database`).
- Pra mudar qualquer coisa depois (preço da loja, recompensas, notícias), é só
  mexer nas variáveis/rotas do `server.js` e dar push — me chama que eu ajusto.
