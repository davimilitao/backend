// auth-guard.js — Expedição Pro
// Inclua em TODAS as páginas protegidas ANTES dos outros scripts:
//   <script src="/auth-guard.js"></script>
//
// Verifica o token localmente (sem round-trip ao servidor).
// Se expirado ou ausente → redireciona para /login imediatamente.
// A verificação real da assinatura fica no backend em cada chamada API.
'use strict';
(function () {
  const PUBLIC_PATHS = ['/login', '/login.html'];
  if (PUBLIC_PATHS.some(p => window.location.pathname.startsWith(p))) return;

  const token = localStorage.getItem('expedicao_token');
  if (!token) { window.location.replace('/login'); return; }

  // Decodifica payload (base64url) sem verificar assinatura — só checa expiração
  try {
    const parts = token.split('.');
    if (parts.length !== 3) throw new Error('malformed');
    const payload = JSON.parse(atob(parts[1].replace(/-/g, '+').replace(/_/g, '/')));
    if (!payload.exp || Date.now() > payload.exp) {
      localStorage.removeItem('expedicao_token');
      localStorage.removeItem('expedicao_user');
      window.location.replace('/login');
    }
  } catch {
    localStorage.removeItem('expedicao_token');
    localStorage.removeItem('expedicao_user');
    window.location.replace('/login');
  }
})();
