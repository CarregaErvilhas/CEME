// A taxa de ativação legal (tarifa da EGME aplicável aos CEME), em
// €/carregamento sem IVA. Fixa-a a ERSE, uma vez por ano. Um ano novo é uma
// entrada nova, no fim; não apagues as antigas: servem os carregamentos
// desses anos e o `activation_stale` (vê egmeFlags em tariffs.js).
//
// Quem cobra o valor legal de um ano passa sozinho para o do ano seguinte, no
// dia em que ele começa (vê versionsOf em seed-data.js). Quem cobra outro
// valor fica com ele até o vermos mudar na app ou numa fatura.
export const EGME_LEGAL = [
  { valid_from: '2025-01-01', price: 0.1572 },
  { valid_from: '2026-01-01', price: 0.1088 }, // Diretiva ERSE n.º 11/2025 (numeração da ERSE)
  { valid_from: '2027-01-01', price: 0.0520 }, // Diretiva ERSE n.º 8/2026 (numeração da ERSE), art. 8.º
];
