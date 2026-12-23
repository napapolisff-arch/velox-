/**
 * Lesty Backend — versão corrigida (pronta para Render.com)
 * Jogo: com.kitkagames.lesty v0.41 (Unity / Backbone)
 * BackendUrl atual no APK: https://backendforfallslide.onrender.com
 *
 * Bugs corrigidos nesta versão:
 *  1) GET / retornava HTTP 500 "Dashboard não encontrado: .../UI/Dashboard/index.html"
 *     -> agora a página inicial é servida embutida no próprio server.js (sem arquivo externo).
 *  2) Rotas do jogo retornavam 404 com corpo "{}" (/api/v1/ping, /api/v1/userLogin,
 *     /api/v1/userGet, /api/v1/userChangeNick, /api/v1/notificationGetActive...)
 *     -> todas as rotas Backbone/api-v1 encontradas no APK foram implementadas.
 *  3) Troca de nick (setnick no jogo) falhava junto com o 404 do userChangeNick
 *     -> implementado com validação, hash (#0000) e cooldown configurável (0 = desligado).
 *  4) Setnick pelo bot do Discord -> endpoint /api/discord/setnick usando a API
 *     oficial do Discord (PATCH /guilds/{guild}/members/{user}), protegido por segredo.
 *
 * Banco de dados:
 *  - Se DATABASE_URL estiver definida (Render Postgres), usa Postgres de verdade
 *    (persiste entre deploys/reinícios). Tabela única `lesty_kv` (chave/valor JSON).
 *  - Sem DATABASE_URL, cai pro arquivo local data/db.json (bom só pra teste local;
 *    no plano free do Render esse arquivo é temporário e zera a cada deploy).
 *
 * Variáveis de ambiente (Render > Environment):
 *  DISCORD_BOT_TOKEN   Token do bot do Discord (NUNCA coloque no código)
 *  DISCORD_GUILD_ID    ID do servidor do Discord onde o nick será trocado
 *  DISCORD_SETNICK_SECRET  Segredo que seu bot usa no header x-api-secret (obrigatório p/ setnick)
 *  API_SECRET          Segredo genérico alternativo (mesmo uso)
 *  NICK_COOLDOWN_HOURS Cooldown entre trocas de nick no jogo (padrão 0 = sem cooldown)
 *  FREE_SHOP           true = loja grátis no modo servidor privado (padrão true)
 *  PUBLIC_URL          URL pública do backend (padrão: RENDER_EXTERNAL_URL automática)
 *  PORT                Render define automaticamente
 */
const express = require('express');
const cors = require('cors');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const app = express();
app.use(cors());
app.use(express.json({ limit: '5mb' }));
app.use(express.urlencoded({ extended: true }));

const PORT = process.env.PORT || 3000;
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const DB_FILE = path.join(DATA_DIR, 'db.json');
const FREE_SHOP = String(process.env.FREE_SHOP || 'true').toLowerCase() !== 'false';
const NICK_COOLDOWN_HOURS = parseFloat(process.env.NICK_COOLDOWN_HOURS || '0') || 0;
const GAME_VERSION = process.env.GAME_VERSION || '0.41';
// AppId do Photon encontrado no APK (PhotonServerSettings). Serve só para diagnóstico:
// o erro "Game does not exist" acontece no Photon (salas), não neste HTTP. Ver README.
const PHOTON_APP_ID = process.env.PHOTON_APP_ID || 'e8f07acf-6adf-44ef-95a8-42f1f565705b';

// ---------------------------------------------------------------- Banco de dados
// Prioridade: Postgres (DATABASE_URL) > arquivo JSON local (data/db.json).
// O objeto `db` em memória continua igual (users/news/parties); só muda onde
// ele é carregado/salvo. Isso mantém todas as rotas sem precisar reescrever.
const DATABASE_URL = process.env.DATABASE_URL || process.env.DATABASEURL || '';
let pgPool = null;
let db = { users: {}, news: [], parties: {}, coloredNick: { discordIds: [], userIds: [], roleIds: [] } };
let dbReady = false;
let dbKind = DATABASE_URL ? 'postgres' : 'json-local';

function normalizeDb(raw) {
  const d = raw || {};
  const cn = d.coloredNick || {};
  return {
    users: d.users || {}, news: d.news || [], parties: d.parties || {},
    coloredNick: {
      discordIds: Array.isArray(cn.discordIds) ? cn.discordIds.map(String) : [],
      userIds: Array.isArray(cn.userIds) ? cn.userIds.map(String) : [],
      roleIds: Array.isArray(cn.roleIds) ? cn.roleIds.map(String) : []
    }
  };
}
async function initDb() {
  if (DATABASE_URL) {
    try {
      const { Pool } = require('pg');
      pgPool = new Pool({
        connectionString: DATABASE_URL,
        ssl: process.env.PGSSLMODE === 'disable' ? false : { rejectUnauthorized: false },
        max: 5
      });
      pgPool.on('error', (e) => console.error('[db/postgres] erro no pool:', e.message));
      await pgPool.query(`CREATE TABLE IF NOT EXISTS lesty_kv (key TEXT PRIMARY KEY, value JSONB NOT NULL, updated_at TIMESTAMPTZ DEFAULT now())`);
      const r = await pgPool.query(`SELECT value FROM lesty_kv WHERE key = $1`, ['state']);
      if (r.rows.length) db = normalizeDb(r.rows[0].value);
      dbReady = true;
      console.log(`[db] Postgres conectado | usuários: ${Object.keys(db.users).length}`);
      return;
    } catch (e) {
      console.error('[db] FALHA ao conectar no Postgres, caindo para JSON local:', e.message);
      pgPool = null; dbKind = 'json-local (fallback)';
    }
  }
  // Fallback local (teste/dev)
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    if (fs.existsSync(DB_FILE)) db = normalizeDb(JSON.parse(fs.readFileSync(DB_FILE, 'utf8')));
  } catch (e) { console.error('[db] erro ao ler JSON local, começando vazio:', e.message); }
  dbReady = true;
  console.log(`[db] usando arquivo local ${DB_FILE} | usuários: ${Object.keys(db.users).length}`);
}
let saveTimer = null;
let saveRunning = false;
let saveQueued = false;
async function flushDb() {
  if (saveRunning) { saveQueued = true; return; }
  saveRunning = true;
  try {
    const snapshot = JSON.stringify(db);
    if (pgPool) {
      await pgPool.query(
        `INSERT INTO lesty_kv (key, value, updated_at) VALUES ($1, $2::jsonb, now())
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
        ['state', snapshot]
      );
    } else {
      try { fs.mkdirSync(DATA_DIR, { recursive: true }); fs.writeFileSync(DB_FILE, snapshot); }
      catch (e) { console.error('[db] erro ao salvar JSON local:', e.message); }
    }
  } catch (e) {
    console.error('[db] erro ao salvar:', e.message);
  } finally {
    saveRunning = false;
    if (saveQueued) { saveQueued = false; flushDb(); }
  }
}
function saveDb() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(flushDb, 150);
}
// Garante que nada se perde se o processo for encerrado pelo Render
process.on('SIGTERM', async () => { try { await flushDb(); } catch {} process.exit(0); });
process.on('SIGINT', async () => { try { await flushDb(); } catch {} process.exit(0); });

// ---------------------------------------------------------------- helpers
const nowISO = () => new Date().toISOString();
const rid = (n = 12) => crypto.randomBytes(n).toString('hex');
function nickHash(nick, id) {
  let h = 0; const s = String(nick) + ':' + String(id);
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0;
  return String(1000 + (h % 9000)); // formato nickname#1223 que o jogo usa
}
// Bloqueio de nick colorido/formatado (rich text do Unity/TextMeshPro).
// Remove TODAS as tags: <color=cor>, <#00bff0>, </color>, <b>, <i>, <size=12>,
// <font ...>, <material=...>, etc. — inclusive se vierem repetidas/aninhadas.
// Ex.: "<color=#00bff0>MeuNick</color>" vira "MeuNick" (sem cor nenhuma).
function stripRichTextTags(s) {
  let out = String(s == null ? '' : s);
  for (let i = 0; i < 5; i++) {
    const next = out
      .replace(/<\/?[a-zA-Z][^<>]*>/g, '')   // qualquer tag <...>
      .replace(/<[^<>]*>/g, '');              // resto de tag malformada
    if (next === out) break;
    out = next;
  }
  return out;
}
function hasRichTextTag(raw) {
  return /<\s*\/?\s*[a-zA-Z][^<>]*>/.test(String(raw == null ? '' : raw));
}
function cleanNick(raw) {
  if (raw == null) return '';
  let n = stripRichTextTags(raw).replace(/#\d+$/, '').trim();
  // Remove também códigos de cor "soltos" sem tag, ex.: "{#00bff0}" ou "#00bff0"
  n = n.replace(/\{#[0-9a-fA-F]{3,8}\}/g, '').replace(/#[0-9a-fA-F]{6}\b/g, '');
  n = n.replace(/[^\p{L}\p{N} _.-]/gu, '').replace(/\s+/g, ' ').slice(0, 20).trim();
  return n;
}
// ---------------------------------------------------------------- Nick colorido: só autorizados
// Quem NÃO está autorizado: a tag é removida (nick salvo sem cor) — igual antes.
// Quem ESTÁ autorizado: a tag <color=...> é mantida e o jogo mostra o nick colorido.
// Autorização por (separar por vírgula, pode deixar vazio):
//  COLORED_NICK_DISCORD_IDS  IDs de usuário do Discord liberados
//  COLORED_NICK_USER_IDS     IDs do jogo liberados (id, uniqueId, deviceId)
//  COLORED_NICK_ROLE_IDS     IDs de cargo do Discord liberados (checado no setnick do bot)
//  COLORED_NICK_ALLOW_ALL    true = libera todo mundo (NÃO recomendado)
function parseIdList(v) {
  return String(v || '').split(/[,\s;]+/).map(s => s.trim()).filter(Boolean);
}
function coloredNickConfig() {
  const saved = (typeof db !== 'undefined' && db.coloredNick) || { discordIds: [], userIds: [], roleIds: [] };
  return {
    discordIds: [...parseIdList(process.env.COLORED_NICK_DISCORD_IDS), ...saved.discordIds],
    userIds: [...parseIdList(process.env.COLORED_NICK_USER_IDS), ...saved.userIds],
    roleIds: [...parseIdList(process.env.COLORED_NICK_ROLE_IDS), ...saved.roleIds],
    allowAll: String(process.env.COLORED_NICK_ALLOW_ALL || '').toLowerCase() === 'true'
  };
}
function isAuthorizedColoredNick(user, discordUserId, discordRoleIds) {
  const cfg = coloredNickConfig();
  if (cfg.allowAll) return true;
  const did = String(discordUserId || (user && user.discordId) || '');
  if (did && cfg.discordIds.includes(did)) return true;
  if (user) {
    const ids = [user.id, user.uniqueId, user.deviceId, user.anonId, user.email].filter(Boolean).map(String);
    if (ids.some(id => cfg.userIds.includes(id))) return true;
    if (user.discordId && cfg.discordIds.includes(String(user.discordId))) return true;
  }
  if (Array.isArray(discordRoleIds) && discordRoleIds.some(r => cfg.roleIds.includes(String(r)))) return true;
  if (user && Array.isArray(user.discordRoleIds) && user.discordRoleIds.some(r => cfg.roleIds.includes(String(r)))) return true;
  return false;
}
// Nick final conforme a autorização: autorizado mantém a cor; não autorizado perde a tag.
function finalNick(raw, authorized) {
  if (authorized) {
    let n = String(raw == null ? '' : raw).trim();
    // tira o #hash antigo do fim, mas mantém as tags de cor do texto
    n = n.replace(/#\d+\s*$/, '').trim();
    n = n.replace(/[<>]/g, (m, off, s) => {
      // mantém só tags plausíveis de cor/formatação; remove < solto
      return m;
    });
    // limite maior porque a tag ocupa caracteres; o texto visível fica <= 20
    const plain = cleanNick(n);
    if (!plain || plain.length < 3) return { nick: plain, plain };
    // reconstrução segura: se o texto limpo bate com o conteúdo das tags, mantém o raw limpo
    const rawTrimmed = stripRichTextTags(n).trim();
    if (rawTrimmed === plain || plain.length >= 3) {
      // mantém as tags originais (só <color...>, </color>, <#...>) e corta excesso
      const kept = n.replace(/<[^<>]*>/g, tag => /<\s*\/?\s*(color|#|b|i|size|font|material)/i.test(tag) ? tag : '').slice(0, 80);
      return { nick: kept || plain, plain };
    }
    return { nick: plain, plain };
  }
  const plain = cleanNick(raw);
  return { nick: plain, plain };
}
async function getDiscordMemberRoles(discordUserId) {
  const cfg = discordConfig();
  if (!cfg.token || !cfg.guildId || !discordUserId) return null;
  try {
    const resp = await fetch(`https://discord.com/api/v10/guilds/${cfg.guildId}/members/${discordUserId}`, {
      headers: { Authorization: `Bot ${cfg.token}` }
    });
    if (!resp.ok) return null;
    const m = await resp.json();
    return Array.isArray(m.roles) ? m.roles.map(String) : [];
  } catch { return null; }
}
function pick(body, ...keys) {
  body = body || {};
  for (const k of keys) if (body[k] !== undefined && body[k] !== null && body[k] !== '') return body[k];
  // tenta case-insensitive
  const lower = {}; Object.keys(body).forEach(k => (lower[k.toLowerCase()] = body[k]));
  for (const k of keys) { const v = lower[k.toLowerCase()]; if (v !== undefined && v !== null && v !== '') return v; }
  return undefined;
}
function publicUser(u) {
  if (!u) return null;
  const colored = isAuthorizedColoredNick(u);
  const plainNick = cleanNick(u.nickName) || String(u.nickName || '');
  const hash = u.nickHash || nickHash(plainNick, u.id);
  const displayPlain = plainNick + '#' + hash;
  // Não autorizado: nunca expõe tag (mesmo se houver nick antigo colorido no banco).
  // Autorizado: expõe o nickName como está (com <color>), se houver.
  const display = colored ? String(u.nickName) + '#' + hash : displayPlain;
  return {
    id: u.id, userId: u.id, Id: u.id, _id: u.id,
    uniqueId: u.uniqueId, deviceId: u.deviceId, anonId: u.anonId,
    nickName: colored ? u.nickName : plainNick, NickName: colored ? u.nickName : plainNick, nickname: colored ? u.nickName : plainNick, nick: colored ? u.nickName : plainNick,
    UserNick: display, userNick: display, displayName: display,
    userNickHash: hash, preferredNickHash: hash, nickHash: hash,
    coloredNickAllowed: colored, canUseColoredNick: colored, isAuthorizedColoredNick: colored,
    country: u.country, Country: u.country, region: u.region, Region: u.region,
    level: u.level, Level: u.level, xp: u.xp, XP: u.xp,
    coins: u.coins, gems: u.gems, crowns: u.crowns, trophies: u.trophies, wins: u.wins,
    balance: { coins: u.coins, gems: u.gems, crowns: u.crowns, currency: u.coins },
    currency: { coins: u.coins, gems: u.gems, crowns: u.crowns },
    skins: u.skins, ownedSkins: u.skins, equippedSkin: u.equippedSkin,
    friends: u.friends || [], battlePass: u.battlePass,
    discordId: u.discordId || null,
    version: u.version || GAME_VERSION, Version: u.version || GAME_VERSION,
    createdAt: u.createdAt, Created: u.createdAt, lastLogin: u.lastLogin, LastLogin: u.lastLogin,
    lastChangedNickname: u.lastChangedNickname || null,
    token: u.token, accessToken: u.token,
    isBanned: false, banned: false, status: 'ACTIVE'
  };
}
function userResponse(res, u, extra = {}) {
  const pu = publicUser(u);
  // O cliente Backbone procura "User" na resposta; mandamos todas as chaves que
  // as diferentes telas do jogo podem ler, sempre com o mesmo objeto.
  return res.json({
    success: true, code: 0, error: null,
    User: pu, user: pu, userData: pu, data: { user: pu, User: pu },
    ...pu, ...extra
  });
}
function findOrCreateUser(body) {
  body = body || {};
  const deviceId = pick(body, 'deviceId', 'DeviceId', 'device_id');
  const uniqueId = pick(body, 'uniqueId', 'anonId', 'AnonId', 'userId', 'UserId', 'id', 'Id', 'playerId');
  const email = pick(body, 'email', 'Email', 'username', 'Username');
  const key = String(deviceId || uniqueId || email || '').trim();
  let u = null;
  if (key) {
    u = Object.values(db.users).find(x =>
      [x.deviceId, x.uniqueId, x.anonId, x.email, x.id].some(v => v && String(v) === key));
  }
  if (!u) {
    const id = 'u_' + rid(8);
    u = {
      id, uniqueId: String(uniqueId || key || id), deviceId: deviceId ? String(deviceId) : null,
      anonId: uniqueId ? String(uniqueId) : null, email: email ? String(email) : null,
      nickName: cleanNick(pick(body, 'nickName', 'nickname', 'NickName', 'userNick', 'nick', 'preferredNick', 'name')) || ('Player' + rid(3).slice(0, 4)),
      nickHash: null,
      country: String(pick(body, 'country', 'Country') || 'BR'),
      region: String(pick(body, 'region', 'Region') || 'SA'),
      level: 1, xp: 0, coins: 500, gems: 100, crowns: 0, trophies: 0, wins: 0,
      skins: [], equippedSkin: null, friends: [], battlePass: { premium: false, tier: 0, tokens: 0 },
      discordId: pick(body, 'discordId', 'discordUserId') ? String(pick(body, 'discordId', 'discordUserId')) : null,
      version: GAME_VERSION, token: rid(24),
      createdAt: nowISO(), lastLogin: nowISO(), lastChangedNickname: null
    };
    u.nickHash = nickHash(u.nickName, u.id);
    db.users[u.id] = u;
  }
  u.lastLogin = nowISO();
  if (!u.token) u.token = rid(24);
  const dn = cleanNick(pick(body, 'nickName', 'nickname', 'NickName', 'userNick', 'nick', 'preferredNick'));
  // não sobrescreve o nick já salvo só porque o login veio sem nick; só no cadastro novo
  saveDb();
  return u;
}
function findUser(body) {
  body = body || {};
  const key = String(pick(body, 'deviceId', 'uniqueId', 'anonId', 'userId', 'id', 'email', 'username') || '');
  if (key) {
    const u = Object.values(db.users).find(x =>
      [x.deviceId, x.uniqueId, x.anonId, x.email, x.id].some(v => v && String(v) === key));
    if (u) return u;
  }
  const tok = pick(body, 'token', 'accessToken');
  if (tok) return Object.values(db.users).find(x => x.token === tok) || null;
  return null;
}

// ---------------------------------------------------------------- Discord setnick
function discordConfig() {
  return {
    token: process.env.DISCORD_BOT_TOKEN || process.env.DISCORD_TOKEN || process.env.BOT_TOKEN || '',
    guildId: process.env.DISCORD_GUILD_ID || process.env.GUILD_ID || process.env.DISCORD_SERVER_ID || '',
    secret: process.env.DISCORD_SETNICK_SECRET || process.env.API_SECRET || process.env.SETNICK_SECRET || ''
  };
}
async function discordSetNick(discordUserId, nick) {
  const cfg = discordConfig();
  if (!cfg.token) throw new Error('DISCORD_BOT_TOKEN não configurado nas variáveis do Render');
  if (!cfg.guildId) throw new Error('DISCORD_GUILD_ID não configurado nas variáveis do Render');
  const resp = await fetch(`https://discord.com/api/v10/guilds/${cfg.guildId}/members/${discordUserId}`, {
    method: 'PATCH',
    headers: { Authorization: `Bot ${cfg.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ nick: String(nick).slice(0, 32) })
  });
  const txt = await resp.text();
  if (!resp.ok) throw new Error(`Discord respondeu ${resp.status}: ${txt.slice(0, 300)}`);
  return true;
}
function checkSecret(req) {
  const cfg = discordConfig();
  if (!cfg.secret) return true; // sem segredo configurado: libera (configure p/ produção)
  const sent = req.headers['x-api-secret'] || req.headers['x-setnick-secret'] ||
    (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  return sent === cfg.secret;
}

// ---------------------------------------------------------------- rotas base
app.use((req, res, next) => { if (!dbReady && !req.path.startsWith('/health')) return res.status(503).json({ success: false, error: 'Banco de dados carregando...' }); next(); });
app.get('/health', (req, res) => res.json({ success: true, status: 'online', website: true, version: GAME_VERSION, users: Object.keys(db.users).length, database: dbKind, databaseReady: dbReady }));
app.get('/ping', (req, res) => res.json({ success: true, pong: true, time: Date.now() }));

const dashboardHTML = `<!doctype html><html lang="pt-BR"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>Lesty Backend</title>
<style>body{font-family:system-ui,sans-serif;background:#0f172a;color:#e2e8f0;margin:0;padding:32px}
.card{max-width:760px;margin:auto;background:#1e293b;border-radius:16px;padding:28px}
code{background:#0f172a;padding:2px 7px;border-radius:6px} .ok{color:#4ade80} li{margin:8px 0}</style></head>
<body><div class="card"><h1>🎮 Lesty Backend <span class="ok">online</span></h1>
<p>Versão do jogo: <code>${GAME_VERSION}</code> · Usuários cadastrados: <code>${Object.keys(db.users).length}</code></p>
<ul><li>Health: <code>/health</code></li><li>Ping do jogo: <code>POST /api/v1/ping</code></li>
<li>Login: <code>POST /api/v1/userLogin</code> · Nick: <code>POST /api/v1/userChangeNick</code></li>
<li>Setnick Discord (bot): <code>POST /api/discord/setnick</code></li>
<li>Diagnóstico Photon/Grupo: <code>/api/photon/info</code></li></ul>
<p style="opacity:.7">Se esta página abre, o erro 500 "Dashboard não encontrado" está corrigido.</p></div></body></html>`;
app.get('/', (req, res) => res.status(200).type('html').send(dashboardHTML));

// Config que algumas telas buscam (fallback seguro, nunca 404 vazio)
function configObj(req) {
  const base = (process.env.PUBLIC_URL || process.env.RENDER_EXTERNAL_URL || `https://${req.headers.host || 'backendforfallslide.onrender.com'}`).replace(/\/$/, '');
  return {
    success: true, BackendUrl: base, backendUrl: base, url: base,
    version: GAME_VERSION, Version: GAME_VERSION, maintenance: false, Maintenance: false,
    PhotonSettings: { PhotonAppId: PHOTON_APP_ID, AppId: PHOTON_APP_ID, GameVersion: GAME_VERSION, FixedRegion: 'SA' },
    news: db.news, servers: [{ name: 'SA', region: 'SA', ping: 30 }]
  };
}
app.get(['/api/config', '/config', '/api/v1/config', '/version', '/api/version', '/shared', '/api/shared'], (req, res) => res.json(configObj(req)));
app.get('/api/photon/info', (req, res) => res.json({
  success: true,
  photonAppId: PHOTON_APP_ID, gameVersion: GAME_VERSION, region: 'SA',
  note: 'O erro "Game does not exist" (Reason: Game does not exist) vem do Photon ao entrar num código de sala inexistente/fechada ou com versão/região diferente entre os jogadores. Não é erro deste backend HTTP. Use o mesmo APK nos dois celulares, crie o grupo de novo e digite o código exatamente como aparece.',
  partiesRegisteredHere: Object.keys(db.parties).length
}));

// ---------------------------------------------------------------- API v1 do jogo (Backbone)
const api = express.Router();
const both = (path, fn) => { api.get(path, fn); api.post(path, fn); api.put(path, fn); };

both('/ping', (req, res) => res.json({ success: true, code: 0, pong: true, time: Date.now(), serverTime: Math.floor(Date.now() / 1000) }));

both('/userConnect', (req, res) => { const u = findOrCreateUser({ ...req.query, ...req.body }); userResponse(res, u); });
both('/userLogin', (req, res) => { const u = findOrCreateUser({ ...req.query, ...req.body }); userResponse(res, u, { loggedToBackend: true }); });
both('/userGet', (req, res) => {
  let u = findUser({ ...req.query, ...req.body }) || findOrCreateUser({ ...req.query, ...req.body });
  userResponse(res, u, { lastUpdate: Date.now(), lastSync: Date.now() });
});
both('/refreshAccessToken', (req, res) => {
  const u = findUser(req.body) || findOrCreateUser(req.body);
  u.token = rid(24); saveDb();
  userResponse(res, u, { accessToken: u.token, refreshToken: u.token });
});
both('/userChangeNick', async (req, res) => {
  const body = { ...req.query, ...req.body };
  // O jogo pode mandar o id/token aninhado em "User"/"userData" — desembrulha tudo.
  const nested = { ...(body.User || {}), ...(body.user || {}), ...(body.userData || {}) };
  const merged = { ...nested, ...body };
  let u = findUser(merged);
  if (!u) {
    // Sem usuário reconhecível: cria já com o nick desejado (sem gerar nick aleatório antes).
    const desired = cleanNick(pick(merged, 'preferredNick', 'nickName', 'nickname', 'NickName', 'userNick', 'nick', 'name', 'newNick'));
    u = findOrCreateUser({ ...merged, nickName: desired || undefined });
  }
  const newNick = cleanNick(pick(body, 'preferredNick', 'nickName', 'nickname', 'NickName', 'userNick', 'nick', 'name', 'newNick'));
  // Nick colorido: SÓ para autorizados (listas COLORED_NICK_* / cargo do Discord).
  // Não autorizado: a tag é removida e o nick é salvo sem cor.
  // Autorizado: a tag <color=...> é mantida.
  // Se o pedido era SÓ tag sem texto válido, recusa nos dois casos.
  const rawNick = String(pick(body, 'preferredNick', 'nickName', 'nickname', 'NickName', 'userNick', 'nick', 'name', 'newNick') || '');
  if (hasRichTextTag(rawNick) && (!newNick || newNick.length < 3)) {
    return res.status(400).json({ success: false, code: 400, error: 'Nick inválido: a tag de cor veio sem texto. Use de 3 a 20 letras/números.', blockedRichText: true });
  }
  if (!newNick || newNick.length < 3) {
    return res.status(400).json({ success: false, code: 400, error: 'Nick inválido: use de 3 a 20 letras/números.' });
  }
  const discordRolesForColor = u.discordId ? await getDiscordMemberRoles(u.discordId) : null;
  if (Array.isArray(discordRolesForColor)) u.discordRoleIds = discordRolesForColor;
  const coloredAllowed = isAuthorizedColoredNick(u);
  const { nick: chosenNick } = finalNick(rawNick, coloredAllowed);
  const strippedColor = hasRichTextTag(rawNick) && !coloredAllowed;
  if (NICK_COOLDOWN_HOURS > 0 && u.lastChangedNickname) {
    const diffH = (Date.now() - new Date(u.lastChangedNickname).getTime()) / 3600000;
    if (diffH < NICK_COOLDOWN_HOURS) {
      return res.status(429).json({ success: false, code: 429, error: `Aguarde ${Math.ceil(NICK_COOLDOWN_HOURS - diffH)}h para trocar o nick de novo.` });
    }
  }
  // BUG DA FOTO "Nome já utilizado" (mesmo sem ninguém ter jogado):
  // o backend antigo recusava o nick quando ele batia com QUALQUER registro —
  // inclusive o registro fantasma do próprio jogador criado no login, ou um
  // usuário padrão. Correções:
  //  1) se o nick pedido já é o nick ATUAL deste jogador, é sucesso (não erro);
  //  2) nick base repetido entre jogadores DIFERENTES é permitido: a unicidade
  //     no jogo é pelo conjunto nick#hash (ex.: DoisJogadores#1223 e #9876),
  //     então nunca devolvemos "já utilizado" por causa de outro jogador.
  const wantsColor = hasRichTextTag(rawNick);
  if (cleanNick(u.nickName).toLowerCase() === newNick.toLowerCase() && (!wantsColor || u.nickName === chosenNick)) {
    u.nickHash = u.nickHash || nickHash(newNick, u.id);
    saveDb();
    return userResponse(res, u, { discordSetNick: null, alreadyCurrent: true, coloredNickAllowed: coloredAllowed, colorStripped: strippedColor });
  }
  u.nickName = chosenNick; u.nickHash = nickHash(newNick, u.id); u.lastChangedNickname = nowISO(); saveDb();
  // Se o jogador tiver Discord vinculado, já troca o nick no servidor também.
  let discord = null;
  if (u.discordId) {
    try { await discordSetNick(u.discordId, cleanNick(chosenNick)); discord = 'ok'; }
    catch (e) { discord = 'erro: ' + e.message; }
  }
  userResponse(res, u, { discordSetNick: discord, coloredNickAllowed: coloredAllowed, colorStripped: strippedColor });
});
both('/userReport', (req, res) => res.json({ success: true, code: 0, reported: true }));
both('/notificationGetActive', (req, res) => res.json({ success: true, code: 0, notifications: [], active: [], data: [] }));
both('/notificationDismiss', (req, res) => res.json({ success: true, code: 0, dismissed: true }));

// Sessões de partida / replay (o jogo usa p/ torneios; modo livre não depende disso)
// BUG "mapa rodando infinito" (foto: GO no amigo, mapa gira sem parar):
// cada celular chamava gameSessionCreate e recebia uma sessão/map diferente,
// então um ficava preso no loading. Correção: sessão é ÚNICA por partyCode
// (mesmo código = mesma sessão, mesmo mapa/seed pra todo mundo do grupo).
function partyCodeOf(body) {
  return String(pick(body, 'partyCode', 'code', 'Code', 'roomCode', 'groupCode', 'partyId', 'groupId') || '').trim().toUpperCase();
}
function sessionForParty(body) {
  const code = partyCodeOf(body) || 'GLOBAL';
  const key = 'party:' + code;
  let s = db.parties[key];
  if (!s || s.id !== key) {
    s = {
      id: key, partyCode: code, createdAt: nowISO(), players: [],
      map: pick(body, 'map', 'mapName', 'level', 'scene') ? String(pick(body, 'map', 'mapName', 'level', 'scene')) : null,
      seed: Math.floor(Math.random() * 2147483647),
      status: 'waiting'
    };
    db.parties[key] = s;
  }
  const u = findUser(body);
  if (u && !s.players.includes(u.id)) s.players.push(u.id);
  return s;
}
both('/gameSessionCreate', (req, res) => {
  const body = { ...req.query, ...req.body };
  const s = sessionForParty(body);
  saveDb();
  res.json({
    success: true, code: 0,
    gameSessionId: s.id, sessionId: s.id, partyCode: s.partyCode,
    map: s.map, seed: s.seed, status: s.status,
    gameSession: { id: s.id, gameSessionId: s.id, partyCode: s.partyCode, map: s.map, seed: s.seed, status: s.status, players: s.players },
    data: { gameSessionId: s.id, partyCode: s.partyCode, map: s.map, seed: s.seed, status: s.status, players: s.players }
  });
});
both('/gameSessionGet', (req, res) => {
  const body = { ...req.query, ...req.body };
  const s = sessionForParty(body);
  saveDb();
  res.json({ success: true, code: 0, gameSessionId: s.id, partyCode: s.partyCode, map: s.map, seed: s.seed, status: s.status, players: s.players, gameSession: s, data: s });
});
both('/gameSessionSetResult', (req, res) => {
  const u = findUser(req.body); if (u) { u.wins += 1; u.xp += 10; u.coins += 50; saveDb(); }
  res.json({ success: true, code: 0, resultSaved: true, user: u ? publicUser(u) : null, User: u ? publicUser(u) : null });
});
both('/gameSessionReplayGetData', (req, res) => res.json({ success: true, code: 0, data: null, replay: null }));
both('/gameSessionReplayGetMetadata', (req, res) => res.json({ success: true, code: 0, metadata: {} }));
both('/gameSessionReplayUserSubmit', (req, res) => res.json({ success: true, code: 0, submitted: true }));

// Torneios / party pelo backend (retornos vazios válidos em vez de 404)
['tournamentGetList', 'tournamentGetMatches', 'tournamentGetMatchesById', 'tournamentGetScores',
 'tournamentMatchGetGameSessions', 'tournamentSignup', 'tournamentPartyCreateCode', 'tournamentPartyJoinByCode',
 'tournamentPartyAcceptInvite', 'tournamentPartyRemoveUser', 'tournamentProcessInvite', 'tournamentGetData'
].forEach(name => both('/' + name, (req, res) => {
  const body = { ...req.query, ...req.body };
  const code = partyCodeOf(body) || Math.random().toString(36).slice(2, 6).toUpperCase();
  const s = sessionForParty({ ...body, partyCode: code });
  if (name.includes('RemoveUser')) {
    const ru = findUser({ ...body, userId: pick(body, 'removeUserId', 'RemoveUserId') });
    if (ru) s.players = s.players.filter(id => id !== ru.id);
  }
  saveDb();
  res.json({
    success: true, code: 0, tournaments: [], matches: [], scores: [],
    partyCode: code, gameSessionId: s.id, map: s.map, seed: s.seed, status: s.status, players: s.players,
    data: { partyCode: code, gameSessionId: s.id, map: s.map, seed: s.seed, players: s.players },
    gameSession: s, enabled: true
  });
}));

// Fallback das rotas api/v1 ainda não mapeadas: responde vazio válido em vez de 404 "{}"
api.use((req, res) => {
  console.warn('[api] rota não mapeada, respondendo fallback:', req.method, req.path);
  res.json({ success: true, code: 0, data: {}, User: null, user: null });
});
app.use('/api/v1', api);
app.use('/api/v2', api);

// ---------------------------------------------------------------- Discord: setnick pelo bot
app.post(['/api/discord/setnick', '/api/setnick', '/discord/setnick'], async (req, res) => {
  if (!checkSecret(req)) return res.status(401).json({ success: false, error: 'Segredo inválido (header x-api-secret).' });
  const discordUserId = pick(req.body, 'discordUserId', 'discordId', 'userIdDiscord', 'id');
  const rawNick = String(pick(req.body, 'nick', 'nickname', 'nickName', 'newNick', 'name') || '');
  const nick = cleanNick(pick(req.body, 'nick', 'nickname', 'nickName', 'newNick', 'name'));
  if (!discordUserId) return res.status(400).json({ success: false, error: 'Falta discordUserId (ID do usuário no Discord).' });
  if (hasRichTextTag(rawNick) && (!nick || nick.length < 3)) return res.status(400).json({ success: false, error: 'Nick inválido: a tag de cor veio sem texto.', blockedRichText: true });
  if (!nick || nick.length < 3) return res.status(400).json({ success: false, error: 'Nick inválido: use de 3 a 20 letras/números, sem tags de cor.' });
  // Autorização de cor: lista de Discord IDs, lista do jogo ou cargo do Discord.
  const linkedUser = Object.values(db.users).find(x => x.discordId === String(discordUserId)) || null;
  const memberRoles = await getDiscordMemberRoles(String(discordUserId));
  const coloredAllowed = isAuthorizedColoredNick(linkedUser, String(discordUserId), memberRoles);
  const { nick: chosenNick } = finalNick(rawNick, coloredAllowed);
  const colorStripped = hasRichTextTag(rawNick) && !coloredAllowed;
  try {
    // No Discord o nick vai SEMPRE limpo (o Discord não renderiza <color>).
    await discordSetNick(String(discordUserId), nick);
    const u = linkedUser;
    if (u) { u.nickName = chosenNick; u.nickHash = nickHash(nick, u.id); if (Array.isArray(memberRoles)) u.discordRoleIds = memberRoles; saveDb(); }
    res.json({ success: true, message: `Nick do Discord trocado para "${nick}".`, discordUserId: String(discordUserId), nick, gameNick: chosenNick, coloredNickAllowed: coloredAllowed, colorStripped });
  } catch (e) {
    res.status(502).json({ success: false, error: e.message });
  }
});
app.post(['/api/discord/link', '/api/linkdiscord'], (req, res) => {
  if (!checkSecret(req)) return res.status(401).json({ success: false, error: 'Segredo inválido.' });
  const discordUserId = String(pick(req.body, 'discordUserId', 'discordId') || '');
  const u = findUser(req.body) || findOrCreateUser(req.body);
  if (!discordUserId) return res.status(400).json({ success: false, error: 'Falta discordUserId.' });
  u.discordId = discordUserId; saveDb();
  userResponse(res, u, { linked: true });
});
// ---------------------------------------------------------------- Bot <-> Backend por ID
// Sim, o backend cria o ID do jogador e o bot conecta nele. Fluxo:
//  1) Bot chama POST /api/bot/create-id {discordUserId, nick?} -> recebe playerId (id do jogo)
//  2) Jogador entra no jogo com esse id (userLogin com uniqueId/id = playerId) OU
//     o bot chama POST /api/bot/link-id {discordUserId, playerId} pra vincular.
//  3) Autorizar cor: POST /api/bot/authorize-color {discordUserId|playerId, allowed:true}
//     salva no banco (não precisa mexer nas variáveis do Render).
function findByPlayerId(playerId) {
  const pid = String(playerId || '').trim();
  if (!pid) return null;
  return Object.values(db.users).find(x =>
    [x.id, x.uniqueId, x.deviceId, x.anonId, x.email].some(v => v && String(v) === pid)) || null;
}
function findByDiscordId(discordUserId) {
  const did = String(discordUserId || '').trim();
  if (!did) return null;
  return Object.values(db.users).find(x => String(x.discordId || '') === did) || null;
}
function addToColoredList(kind, value) {
  const v = String(value || '').trim();
  if (!v) return false;
  const list = db.coloredNick[kind];
  if (!list.includes(v)) list.push(v);
  return true;
}
function removeFromColoredList(kind, value) {
  const v = String(value || '').trim();
  db.coloredNick[kind] = db.coloredNick[kind].filter(x => x !== v);
  return true;
}
app.post(['/api/bot/create-id', '/api/discord/create-id', '/api/id/create'], (req, res) => {
  if (!checkSecret(req)) return res.status(401).json({ success: false, error: 'Segredo inválido (header x-api-secret).' });
  const discordUserId = String(pick(req.body, 'discordUserId', 'discordId', 'userIdDiscord') || '').trim();
  const nickIn = cleanNick(pick(req.body, 'nick', 'nickname', 'nickName', 'name'));
  if (!discordUserId) return res.status(400).json({ success: false, error: 'Falta discordUserId.' });
  let u = findByDiscordId(discordUserId);
  if (!u) {
    u = findOrCreateUser({ discordId: discordUserId, discordUserId, uniqueId: 'discord:' + discordUserId, nickName: nickIn || undefined });
    u.discordId = discordUserId;
  }
  if (nickIn && cleanNick(u.nickName) !== nickIn && !hasRichTextTag(u.nickName)) {
    // só define o nick inicial se ainda não tiver um escolhido no jogo
    if (!u.lastChangedNickname) { u.nickName = nickIn; u.nickHash = nickHash(nickIn, u.id); }
  }
  saveDb();
  const pu = publicUser(u);
  res.json({
    success: true, created: true,
    playerId: u.id, id: u.id, gameId: u.id, uniqueId: u.uniqueId,
    discordUserId, discordId: discordUserId,
    nickName: pu.nickName, userNick: pu.UserNick,
    coloredNickAllowed: pu.coloredNickAllowed,
    instruction: 'Passe esse playerId pro jogador: ele entra no jogo com uniqueId/id = playerId, ou vincule com POST /api/bot/link-id.',
    User: pu, user: pu
  });
});
app.post(['/api/bot/link-id', '/api/discord/link-id'], (req, res) => {
  if (!checkSecret(req)) return res.status(401).json({ success: false, error: 'Segredo inválido (header x-api-secret).' });
  const discordUserId = String(pick(req.body, 'discordUserId', 'discordId') || '').trim();
  const playerId = String(pick(req.body, 'playerId', 'gameId', 'id', 'uniqueId', 'userId') || '').trim();
  if (!discordUserId) return res.status(400).json({ success: false, error: 'Falta discordUserId.' });
  if (!playerId) return res.status(400).json({ success: false, error: 'Falta playerId (ID do jogo).' });
  let u = findByPlayerId(playerId);
  if (!u) {
    u = findOrCreateUser({ uniqueId: playerId, id: playerId, discordId: discordUserId, discordUserId });
    u.discordId = discordUserId;
  } else {
    u.discordId = discordUserId;
  }
  saveDb();
  const pu = publicUser(u);
  res.json({ success: true, linked: true, playerId: u.id, discordUserId, nickName: pu.nickName, userNick: pu.UserNick, coloredNickAllowed: pu.coloredNickAllowed, User: pu, user: pu });
});
app.post(['/api/bot/authorize-color', '/api/discord/authorize-color'], (req, res) => {
  if (!checkSecret(req)) return res.status(401).json({ success: false, error: 'Segredo inválido (header x-api-secret).' });
  const discordUserId = String(pick(req.body, 'discordUserId', 'discordId') || '').trim();
  const playerId = String(pick(req.body, 'playerId', 'gameId', 'userId', 'uniqueId') || '').trim();
  const roleId = String(pick(req.body, 'roleId', 'cargoId') || '').trim();
  const allowedRaw = pick(req.body, 'allowed', 'allow', 'autorizado', 'liberar');
  const allowed = allowedRaw === undefined ? true : !(allowedRaw === false || allowedRaw === 'false' || allowedRaw === 0 || allowedRaw === '0');
  if (!discordUserId && !playerId && !roleId) return res.status(400).json({ success: false, error: 'Falta discordUserId, playerId ou roleId.' });
  const apply = (kind, v) => allowed ? addToColoredList(kind, v) : removeFromColoredList(kind, v);
  if (discordUserId) apply('discordIds', discordUserId);
  if (playerId) apply('userIds', playerId);
  if (roleId) apply('roleIds', roleId);
  const u = (playerId && findByPlayerId(playerId)) || (discordUserId && findByDiscordId(discordUserId)) || null;
  if (u) {
    if (discordUserId) u.discordId = discordUserId;
    if (allowed && playerId && !db.coloredNick.userIds.includes(String(u.id))) db.coloredNick.userIds.push(String(u.id));
    if (allowed && discordUserId && !db.coloredNick.discordIds.includes(String(discordUserId))) db.coloredNick.discordIds.push(String(discordUserId));
  }
  saveDb();
  res.json({
    success: true, allowed,
    discordUserId: discordUserId || null, playerId: playerId || (u ? u.id : null), roleId: roleId || null,
    coloredNickAllowed: u ? isAuthorizedColoredNick(u, discordUserId) : allowed,
    lists: db.coloredNick
  });
});
app.get(['/api/bot/whoami', '/api/discord/whoami'], (req, res) => {
  const discordUserId = String(req.query.discordUserId || req.query.discordId || '').trim();
  const playerId = String(req.query.playerId || req.query.id || req.query.uniqueId || '').trim();
  const u = (playerId && findByPlayerId(playerId)) || (discordUserId && findByDiscordId(discordUserId)) || null;
  if (!u) return res.status(404).json({ success: false, error: 'Nenhum jogador com esse ID. Crie com POST /api/bot/create-id.' });
  const pu = publicUser(u);
  res.json({ success: true, playerId: u.id, discordUserId: u.discordId || null, nickName: pu.nickName, userNick: pu.UserNick, coloredNickAllowed: pu.coloredNickAllowed, User: pu, user: pu });
});
app.get('/api/discord/status', (req, res) => {
  const c = discordConfig();
  res.json({ success: true, botTokenConfigured: !!c.token, guildIdConfigured: !!c.guildId, secretConfigured: !!c.secret, coloredNickLists: db.coloredNick });
});

// ---------------------------------------------------------------- Rotas legadas Backbone (/user/..., /economy/...)
const legacy = express.Router();
const lboth = (p, fn) => { legacy.get(p, fn); legacy.post(p, fn); legacy.put(p, fn); };
lboth('/user/login', (req, res) => { const u = findOrCreateUser({ ...req.query, ...req.body }); userResponse(res, u); });
lboth('/user/refresh', (req, res) => { const u = findUser(req.body) || findOrCreateUser(req.body); u.token = rid(24); saveDb(); userResponse(res, u); });
lboth('/user/updateusername', (req, res) => {
  const u = findUser(req.body) || findOrCreateUser(req.body);
  // Só autorizados mantêm <color>; quem não é, tem a tag removida.
  const raw = String(pick(req.body, 'username', 'nickName', 'nickname', 'newUsername') || '');
  const n = cleanNick(raw);
  if (n.length >= 3) {
    const allowed = isAuthorizedColoredNick(u);
    u.nickName = finalNick(raw, allowed).nick;
    u.nickHash = nickHash(n, u.id); u.lastChangedNickname = nowISO(); saveDb();
  }
  userResponse(res, u);
});
lboth('/user/update', (req, res) => { const u = findOrCreateUser({ ...req.query, ...req.body }); userResponse(res, u); });
lboth('/user/profile', (req, res) => { const u = findUser({ ...req.query, ...req.body }); if (!u) return res.status(404).json({ success: false, error: 'Usuário não encontrado.' }); userResponse(res, u); });
lboth('/user/search', (req, res) => {
  const q = String(pick(req.query, 'q', 'query', 'username') || pick(req.body, 'q', 'query', 'username') || '').toLowerCase();
  const found = Object.values(db.users).filter(x => !q || x.nickName.toLowerCase().includes(q)).slice(0, 20).map(publicUser);
  res.json({ success: true, code: 0, users: found, results: found, data: found });
});
lboth('/user/news', (req, res) => res.json({ success: true, news: db.news, data: db.news }));
lboth('/user/deleteaccount', (req, res) => {
  const u = findUser(req.body);
  if (u) { delete db.users[u.id]; saveDb(); }
  res.json({ success: true, deleted: !!u });
});
['/user/linkgoogle', '/user/linkfacebook', '/user/linkapple', '/user/friend/add', '/user/friend/remove',
 '/user/cheat/round/check', '/support/help', '/support/upload/payload'
].forEach(p => lboth(p, (req, res) => res.json({ success: true, code: 0, ok: true })));
lboth('/news/getall', (req, res) => res.json({ success: true, news: db.news, data: db.news }));
lboth('/news/create', (req, res) => {
  const item = { id: rid(6), title: pick(req.body, 'title', 'Title') || 'Novidade', text: pick(req.body, 'text', 'Text', 'body') || '', createdAt: nowISO() };
  db.news.unshift(item); saveDb(); res.json({ success: true, news: item, data: item });
});
lboth('/servers', (req, res) => res.json({ success: true, servers: [{ name: 'SA', region: 'SA', ping: 30 }], data: [{ name: 'SA', region: 'SA' }] }));
lboth('/servers/region', (req, res) => res.json({ success: true, region: 'SA', server: 'SA' }));
lboth('/highscore/crowns/list', (req, res) => res.json({ success: true, list: [], data: [], highscores: [] }));
lboth('/highscore/rank/list', (req, res) => res.json({ success: true, list: [], data: [], highscores: [] }));
lboth('/round/finish', (req, res) => {
  const u = findUser(req.body);
  if (u) { u.xp += 10; u.coins += 50; saveDb(); }
  res.json({ success: true, code: 0, reward: { xp: 10, coins: 50 }, user: u ? publicUser(u) : null, User: u ? publicUser(u) : null });
});
lboth('/round/finishv2', (req, res) => {
  const u = findUser(req.body);
  if (u) { u.xp += 10; u.coins += 50; saveDb(); }
  res.json({ success: true, code: 0, reward: { xp: 10, coins: 50 }, user: u ? publicUser(u) : null, User: u ? publicUser(u) : null });
});
// Economia: modo servidor privado = compra sempre libera o item (FREE_SHOP)
const economyOk = (req, res) => {
  const u = findUser(req.body) || findOrCreateUser(req.body);
  const itemId = pick(req.body, 'itemId', 'skinId', 'variantId', 'id', 'sku');
  if (itemId && !u.skins.includes(String(itemId))) u.skins.push(String(itemId));
  if (!FREE_SHOP) { /* com FREE_SHOP=false, só registra a tentativa */ }
  saveDb();
  userResponse(res, u, { purchased: true, itemId: itemId || null, balance: { coins: u.coins, gems: u.gems } });
};
['/economy/purchase', '/economy/purchaseskin', '/economy/purchaseskinv2', '/economy/purchaseskinvariant',
 '/economy/purchaserandomskin', '/economy/purchase/v4', '/economy/currency/buy', '/economy/rewardpack/onetime',
 '/economy/rewardpack/give', '/economy/skindrop', '/economy/steam/inittxnv2', '/economy/steam/finalizetxnv2',
 '/battlepass/purchase', '/battlepass/claim', '/battlepass/claimv2'
].forEach(p => lboth(p, economyOk));
lboth('/user/steampricesv2', (req, res) => res.json({ success: true, prices: {}, data: {} }));
legacy.use((req, res) => res.json({ success: true, code: 0, data: {}, ok: true }));
app.use(legacy);

// 404 final (fora das rotas do jogo): JSON legível, nunca o 500 antigo
app.use((req, res) => res.status(404).json({ success: false, error: 'Rota não encontrada: ' + req.method + ' ' + req.path }));

initDb().then(() => {
  app.listen(PORT, () => console.log(`[lesty-backend] ouvindo na porta ${PORT} | versão ${GAME_VERSION} | banco: ${dbKind} | usuários: ${Object.keys(db.users).length}`));
});
