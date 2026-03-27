// expedicao-pro/backend/auth.js
// Sistema de login simples com JWT manual (sem dependência extra)
// Usuários ficam no Firestore: colecao "users"
// { username, passwordHash, role: 'admin'|'operator', active: true }

'use strict';

const crypto = require('crypto');

// ── Token simples: base64(header).base64(payload).base64(hmac) ──
// Não é JWT padrão mas funciona igual para este uso
const TOKEN_SECRET = process.env.TOKEN_SECRET || 'expedicao-pro-secret-mude-isso';
const TOKEN_TTL_MS = 8 * 60 * 60 * 1000; // 8 horas

function signToken(payload) {
  const header  = Buffer.from(JSON.stringify({ alg: 'HS256' })).toString('base64url');
  const body    = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig     = crypto.createHmac('sha256', TOKEN_SECRET).update(`${header}.${body}`).digest('base64url');
  return `${header}.${body}.${sig}`;
}

function verifyToken(token) {
  try {
    const [header, body, sig] = (token || '').split('.');
    if (!header || !body || !sig) return null;
    const expected = crypto.createHmac('sha256', TOKEN_SECRET).update(`${header}.${body}`).digest('base64url');
    if (sig !== expected) return null;
    const payload = JSON.parse(Buffer.from(body, 'base64url').toString());
    if (Date.now() > payload.exp) return null;
    return payload;
  } catch {
    return null;
  }
}

function hashPassword(password) {
  return crypto.createHmac('sha256', TOKEN_SECRET).update(password).digest('hex');
}

// ── Middleware de autenticação ──
function requireAuth(roles = []) {
  return (req, res, next) => {
    const authHeader = req.headers['authorization'] || '';
    const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : req.cookies?.expedicao_token;

    const payload = verifyToken(token);
    if (!payload) return res.status(401).json({ error: 'não autenticado' });
    if (roles.length && !roles.includes(payload.role)) return res.status(403).json({ error: 'sem permissão' });

    req.user = payload;
    next();
  };
}

// ── Rotas de auth ──
function setupAuthRoutes(app, db) {
  // POST /auth/login
  app.post('/auth/login', async (req, res) => {
    try {
      const username = (req.body.username || '').trim().toLowerCase();
      const password = req.body.password || '';

      if (!username || !password) return res.status(400).json({ error: 'usuário e senha obrigatórios' });

      const snap = await db.collection('users').where('username', '==', username).limit(1).get();

      if (snap.empty) return res.status(401).json({ error: 'Usuário ou senha incorretos.' });

      const user = snap.docs[0].data();
      if (!user.active) return res.status(401).json({ error: 'Usuário inativo.' });

      const hash = hashPassword(password);
      if (hash !== user.passwordHash) return res.status(401).json({ error: 'Usuário ou senha incorretos.' });

      const payload = {
        uid: snap.docs[0].id,
        username: user.username,
        role: user.role || 'operator',
        exp: Date.now() + TOKEN_TTL_MS
      };

      const token = signToken(payload);
      res.json({ ok: true, token, username: user.username, role: user.role });
    } catch (e) {
      console.error('[/auth/login]', e);
      res.status(500).json({ error: 'erro interno' });
    }
  });

  // POST /auth/logout
  app.post('/auth/logout', (req, res) => {
    res.json({ ok: true });
  });

  // GET /auth/me — verifica token
  app.get('/auth/me', (req, res) => {
    const authHeader = req.headers['authorization'] || '';
    const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : '';
    const payload = verifyToken(token);
    if (!payload) return res.status(401).json({ error: 'não autenticado' });
    res.json({ ok: true, username: payload.username, role: payload.role });
  });

  // POST /auth/setup — cria o primeiro usuário admin (só funciona se não houver nenhum admin)
  app.post('/auth/setup', async (req, res) => {
    try {
      const existing = await db.collection('users').where('role', '==', 'admin').limit(1).get();
      if (!existing.empty) return res.status(403).json({ error: 'setup já foi realizado' });

      const username  = (req.body.username || '').trim().toLowerCase();
      const password  = req.body.password || '';
      if (!username || password.length < 6) return res.status(400).json({ error: 'usuário e senha (mín 6 chars) obrigatórios' });

      await db.collection('users').add({
        username,
        passwordHash: hashPassword(password),
        role: 'admin',
        active: true,
        createdAtMs: Date.now()
      });

      res.json({ ok: true, message: `Admin "${username}" criado com sucesso!` });
    } catch (e) {
      console.error('[/auth/setup]', e);
      res.status(500).json({ error: 'erro interno' });
    }
  });

  // POST /auth/reset-password — reseta senha de qualquer user via ADMIN_RESET_TOKEN
  // Uso: curl -X POST https://seu-app.railway.app/auth/reset-password \
  //        -H "Content-Type: application/json" \
  //        -d '{"resetToken":"SEU_RESET_TOKEN","username":"admin","newPassword":"novaSenha123"}'
  app.post('/auth/reset-password', async (req, res) => {
    try {
      const { resetToken, username, newPassword } = req.body;

      const RESET_TOKEN = process.env.ADMIN_RESET_TOKEN;
      if (!RESET_TOKEN) return res.status(503).json({ error: 'ADMIN_RESET_TOKEN não configurado no servidor' });
      if (resetToken !== RESET_TOKEN) return res.status(403).json({ error: 'reset token inválido' });
      if (!username || !newPassword || newPassword.length < 6) {
        return res.status(400).json({ error: 'username e newPassword (mín 6 chars) obrigatórios' });
      }

      const snap = await db.collection('users')
        .where('username', '==', username.trim().toLowerCase()).limit(1).get();

      if (snap.empty) return res.status(404).json({ error: `Usuário "${username}" não encontrado` });

      await snap.docs[0].ref.set(
        { passwordHash: hashPassword(newPassword), active: true },
        { merge: true }
      );

      console.log(`[auth/reset-password] senha do usuário "${username}" redefinida`);
      res.json({ ok: true, message: `Senha de "${username}" redefinida com sucesso.` });
    } catch (e) {
      console.error('[/auth/reset-password]', e);
      res.status(500).json({ error: 'erro interno' });
    }
  });
  app.post('/auth/users', requireAuth(['admin']), async (req, res) => {
    try {
      const username = (req.body.username || '').trim().toLowerCase();
      const password = req.body.password || '';
      const role     = ['admin', 'operator'].includes(req.body.role) ? req.body.role : 'operator';

      if (!username || password.length < 6) return res.status(400).json({ error: 'dados inválidos' });

      const exists = await db.collection('users').where('username', '==', username).limit(1).get();
      if (!exists.empty) return res.status(409).json({ error: 'usuário já existe' });

      await db.collection('users').add({
        username,
        passwordHash: hashPassword(password),
        role,
        active: true,
        createdAtMs: Date.now()
      });

      res.json({ ok: true, message: `Usuário "${username}" criado.` });
    } catch (e) {
      res.status(500).json({ error: 'erro interno' });
    }
  });

  // GET /auth/users — lista usuários (admin)
  app.get('/auth/users', requireAuth(['admin']), async (req, res) => {
    try {
      const snap = await db.collection('users').get();
      const users = snap.docs.map(d => ({
        id: d.id,
        username: d.data().username,
        role: d.data().role,
        active: d.data().active
      }));
      res.json({ users });
    } catch (e) {
      res.status(500).json({ error: 'erro interno' });
    }
  });

  // PATCH /auth/users/:id — ativa/desativa ou troca senha
  app.patch('/auth/users/:id', requireAuth(['admin']), async (req, res) => {
    try {
      const ref   = db.collection('users').doc(req.params.id);
      const patch = {};
      if (typeof req.body.active === 'boolean') patch.active = req.body.active;
      if (req.body.password && req.body.password.length >= 6) patch.passwordHash = hashPassword(req.body.password);
      await ref.set(patch, { merge: true });
      res.json({ ok: true });
    } catch (e) {
      res.status(500).json({ error: 'erro interno' });
    }
  });
}


// ── INVITE CODES (códigos de acesso temporários) ──────────────
// Gerado pelo admin → link /login?invite=XXXX → define própria senha
// TTL: 24h. Uso único.

const INVITE_TTL_MS = 24 * 60 * 60 * 1000; // 24h

function generateInviteCode() {
  return crypto.randomBytes(16).toString('hex'); // 32 chars hex
}

// POST /auth/invite — admin gera código para um usuário
function setupInviteRoutes(app, db) {
  app.post('/auth/invite', requireAuth(['admin']), async (req, res) => {
    try {
      const { username } = req.body;
      if (!username) return res.status(400).json({ error: 'username obrigatório' });

      const snap = await db.collection('users')
        .where('username', '==', username.trim().toLowerCase()).limit(1).get();
      if (snap.empty) return res.status(404).json({ error: `Usuário "${username}" não encontrado` });

      const code      = generateInviteCode();
      const expiresAt = Date.now() + INVITE_TTL_MS;

      await snap.docs[0].ref.set(
        { inviteCode: code, inviteExpiresAt: expiresAt, mustChangePassword: true },
        { merge: true }
      );

      const link = `${req.headers.origin || ''}/login?invite=${code}`;
      res.json({ ok: true, code, link, expiresAt, username });
    } catch (e) {
      console.error('[POST /auth/invite]', e);
      res.status(500).json({ error: 'erro interno' });
    }
  });

  // POST /auth/invite/redeem — usuário usa o código e define nova senha
  app.post('/auth/invite/redeem', async (req, res) => {
    try {
      const { code, newPassword } = req.body;
      if (!code || !newPassword || newPassword.length < 6) {
        return res.status(400).json({ error: 'código e senha (mín 6 chars) obrigatórios' });
      }

      const snap = await db.collection('users')
        .where('inviteCode', '==', code).limit(1).get();

      if (snap.empty) return res.status(404).json({ error: 'Código inválido ou já utilizado.' });

      const user = snap.docs[0].data();
      if (Date.now() > user.inviteExpiresAt) {
        return res.status(410).json({ error: 'Este código expirou. Solicite um novo ao administrador.' });
      }

      // Define nova senha e invalida o código
      await snap.docs[0].ref.set({
        passwordHash:        hashPassword(newPassword),
        inviteCode:          null,
        inviteExpiresAt:     null,
        mustChangePassword:  false,
        active:              true,
      }, { merge: true });

      // Já loga o usuário automaticamente
      const payload = {
        uid:      snap.docs[0].id,
        username: user.username,
        role:     user.role || 'operator',
        exp:      Date.now() + (8 * 60 * 60 * 1000),
      };
      const token = signToken(payload);
      res.json({ ok: true, token, username: user.username, role: user.role });
    } catch (e) {
      console.error('[POST /auth/invite/redeem]', e);
      res.status(500).json({ error: 'erro interno' });
    }
  });

  // GET /auth/invite/check?code=XXX — verifica se o código é válido (sem resgatar)
  app.get('/auth/invite/check', async (req, res) => {
    try {
      const code = (req.query.code || '').trim();
      if (!code) return res.status(400).json({ error: 'code obrigatório' });

      const snap = await db.collection('users')
        .where('inviteCode', '==', code).limit(1).get();

      if (snap.empty) return res.json({ valid: false, reason: 'not_found' });

      const user = snap.docs[0].data();
      if (Date.now() > user.inviteExpiresAt) return res.json({ valid: false, reason: 'expired' });

      res.json({ valid: true, username: user.username });
    } catch (e) {
      res.status(500).json({ error: 'erro interno' });
    }
  });

  // GET /auth/users/list — lista usuários para o painel de acesso (admin)
  app.get('/auth/users/list', requireAuth(['admin']), async (req, res) => {
    try {
      const snap  = await db.collection('users').orderBy('createdAtMs', 'desc').get();
      const users = snap.docs.map(d => ({
        id:                d.id,
        username:          d.data().username,
        role:              d.data().role,
        active:            d.data().active,
        mustChangePassword:d.data().mustChangePassword || false,
        hasInvite:         !!(d.data().inviteCode && Date.now() < (d.data().inviteExpiresAt || 0)),
        inviteExpiresAt:   d.data().inviteExpiresAt || null,
        createdAtMs:       d.data().createdAtMs || null,
      }));
      res.json({ users });
    } catch (e) {
      res.status(500).json({ error: 'erro interno' });
    }
  });
}

module.exports = { setupAuthRoutes, setupInviteRoutes, requireAuth, verifyToken, hashPassword };
