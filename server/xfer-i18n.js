// Localized cross-game TON transfer notifications (Crownville <-> Basilisk).
// Bot messages use parse_mode HTML. Language from the player's Telegram language_code.
const L = {
  en: {
    sent: (a, n, f, to) => `✅ You sent <b>${a} TON</b> to ${to}. Credited there: <b>${n} TON</b> (fee ${f}%).`,
    recv: (n, from) => `💰 <b>+${n} TON</b> received from ${from} — added to your balance.`,
  },
  ru: {
    sent: (a, n, f, to) => `✅ Ты перевёл <b>${a} TON</b> в ${to}. Зачислено там: <b>${n} TON</b> (комиссия ${f}%).`,
    recv: (n, from) => `💰 <b>+${n} TON</b> пришло из ${from} — зачислено на баланс.`,
  },
  uk: {
    sent: (a, n, f, to) => `✅ Ти переказав <b>${a} TON</b> у ${to}. Зараховано там: <b>${n} TON</b> (комісія ${f}%).`,
    recv: (n, from) => `💰 <b>+${n} TON</b> надійшло з ${from} — зараховано на баланс.`,
  },
  es: {
    sent: (a, n, f, to) => `✅ Enviaste <b>${a} TON</b> a ${to}. Acreditado allí: <b>${n} TON</b> (comisión ${f}%).`,
    recv: (n, from) => `💰 <b>+${n} TON</b> recibidos de ${from} — añadidos a tu saldo.`,
  },
  pt: {
    sent: (a, n, f, to) => `✅ Você enviou <b>${a} TON</b> para ${to}. Creditado lá: <b>${n} TON</b> (taxa ${f}%).`,
    recv: (n, from) => `💰 <b>+${n} TON</b> recebidos de ${from} — adicionados ao seu saldo.`,
  },
  tr: {
    sent: (a, n, f, to) => `✅ ${to} oyununa <b>${a} TON</b> gönderdin. Orada yatan: <b>${n} TON</b> (komisyon %${f}).`,
    recv: (n, from) => `💰 ${from} oyunundan <b>+${n} TON</b> geldi — bakiyene eklendi.`,
  },
  ar: {
    sent: (a, n, f, to) => `✅ أرسلت <b>${a} TON</b> إلى ${to}. تم الإيداع هناك: <b>${n} TON</b> (عمولة ${f}%).`,
    recv: (n, from) => `💰 استلمت <b>+${n} TON</b> من ${from} — أُضيفت إلى رصيدك.`,
  },
};
function pick(lang) { return L[String(lang || '').split('-')[0].toLowerCase()] || L.en; }
export function xferSentMsg(lang, { amount, net, feePct, to }) {
  return pick(lang).sent(amount, net, Math.round((Number(feePct) || 0.01) * 100), to);
}
export function xferRecvMsg(lang, { net, from }) {
  return pick(lang).recv(net, from);
}
