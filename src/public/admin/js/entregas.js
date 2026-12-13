// ¿Llegó el mensaje de WhatsApp? Twilio informa el estado de cada envío (ver services/entregas.js).
import { html } from './ui.js';

// Códigos de error de WhatsApp más comunes, explicados para el equipo
const MOTIVOS = {
  63016: 'pasaron más de 24 h desde el último mensaje del cliente: WhatsApp solo entrega plantillas aprobadas',
  63049: 'Meta decidió no entregarlo porque lo trató como un mensaje de marketing',
  63024: 'el destinatario no es válido',
  63003: 'el número no tiene WhatsApp o no se encontró',
  63018: 'se superó el límite de envíos de WhatsApp',
  63013: 'WhatsApp lo rechazó por sus políticas (por ejemplo, una variable vacía en la plantilla)',
};
export const motivoEntrega = codigo => MOTIVOS[codigo] || (codigo ? `Twilio informó el error ${codigo}` : 'WhatsApp no informó el motivo');

const ESTADOS = {
  sent:        { texto: 'Enviado', marca: '✓', clase: 'gris' },
  delivered:   { texto: 'Entregado', marca: '✓✓', clase: 'azul' },
  read:        { texto: 'Leído', marca: '✓✓', clase: 'verde' },
  undelivered: { texto: 'No llegó', marca: '⚠', clase: 'rojo' },
  failed:      { texto: 'No llegó', marca: '⚠', clase: 'rojo' },
};
const EN_CAMINO = { texto: 'Enviando', marca: '…', clase: 'gris' };

export const noLlego = m => m.entrega === 'undelivered' || m.entrega === 'failed';
const estado = m => (m.entrega ? ESTADOS[m.entrega] || EN_CAMINO : null);

// Debajo de la burbuja del chat: «✓✓ Leído» o «⚠ No llegó: motivo»
export function marcaEntrega(m) {
  const e = estado(m);
  if (!e) return '';
  return html`<span class="entrega ${e.clase}">${e.marca} ${e.texto}${noLlego(m) ? html`: ${motivoEntrega(m.entrega_error)}` : ''}</span>`;
}

// Chip para el historial del caso
export function chipEntrega(m) {
  const e = estado(m);
  if (!e) return '';
  return html`<span class="chip ${e.clase}" title="${noLlego(m) ? motivoEntrega(m.entrega_error) : e.texto}">${e.marca} ${e.texto}</span>`;
}
