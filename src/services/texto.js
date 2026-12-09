// src/services/texto.js — Utilidades de texto compartidas

// Minúsculas, sin tildes, sin signos ni emojis: "¿Cómo va mi CASO-12?" → "como va mi caso 12"
function norm(texto) {
  return String(texto || '')
    .toLowerCase()
    .normalize('NFD').replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

// Cantidad de palabras de un texto ya normalizado
const contarPalabras = n => (n ? n.split(' ').length : 0);

module.exports = { norm, contarPalabras };
