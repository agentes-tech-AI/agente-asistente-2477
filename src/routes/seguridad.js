// src/routes/seguridad.js — Cabeceras de seguridad de todas las respuestas y política de contenido
// (CSP) de la página del panel: solo se ejecutan scripts propios, no se puede insertar el panel en
// otra página y el navegador no adivina tipos de archivo.

function cabecerasSeguridad(req, res, next) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=()');
  if (req.secure || req.headers['x-forwarded-proto'] === 'https') {
    res.setHeader('Strict-Transport-Security', 'max-age=31536000');
  }
  next();
}

// El comprobante de pago se muestra desde un data: (imagen o PDF), por eso img-src y object-src lo permiten
const CSP_PANEL = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "object-src data:",
  "connect-src 'self'",
  "font-src 'self'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');

function cspPanel(req, res, next) {
  res.setHeader('Content-Security-Policy', CSP_PANEL);
  next();
}

module.exports = { cabecerasSeguridad, cspPanel, CSP_PANEL };
