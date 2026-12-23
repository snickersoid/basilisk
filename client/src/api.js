// Thin API client. Sends Telegram initData for auth on every request.
const tg = typeof window !== 'undefined' ? window.Telegram?.WebApp : null;

function headers() {
  const h = { 'Content-Type': 'application/json' };
  if (tg?.initData) h['X-Telegram-Init-Data'] = tg.initData;
  return h;
}

async function req(method, path, body) {
  const res = await fetch(path, {
    method,
    headers: headers(),
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error || `http_${res.status}`);
    err.payload = data;
    throw err;
  }
  return data;
}

export const api = {
  state: () => req('GET', '/api/farm/state'),
  // Золотые яйца (Олег 18.10.2026): рынок за CROWN и отправка в Crown Miner
  golden: () => req('GET', '/api/golden'),
  goldenSell: (amount, price) => req('POST', '/api/golden/sell', { amount, price }),
  goldenBuy: (orderId, amount) => req('POST', '/api/golden/buy', { orderId, amount }),
  goldenCancel: (orderId) => req('POST', '/api/golden/cancel', { orderId }),
  goldenBid: (amount, price) => req('POST', '/api/golden/bid', { amount, price }),
  goldenBidFill: (bidId, amount) => req('POST', '/api/golden/bid-fill', { bidId, amount }),
  goldenBidCancel: (bidId) => req('POST', '/api/golden/bid-cancel', { bidId }),
  goldenSendMiner: (count) => req('POST', '/api/golden/send-miner', { count }),
  // SCALES-MKT: рынок золотых чешуек
  scalesMkt: () => req('GET', '/api/scales-market'),
  scalesMktBid: (amount, price) => req('POST', '/api/scales-market/bid', { amount, price }),
  scalesMktFill: (bidId, amount) => req('POST', '/api/scales-market/fill', { bidId, amount }),
  scalesMktCancel: (bidId) => req('POST', '/api/scales-market/cancel', { bidId }),
  // ADV-CABINET 16.12: лоты продажи чешуек, покупка «сразу», роль и режим
  scalesMktAsk: (amount, price) => req('POST', '/api/scales-market/ask', { amount, price }),
  scalesMktAskCancel: (askId) => req('POST', '/api/scales-market/ask-cancel', { askId }),
  scalesMktBuy: (amount, maxTotal) => req('POST', '/api/scales-market/buy', { amount, maxTotal }),
  scalesStarsQuote: (amount) => req('GET', '/api/scales-market/stars-quote?amount=' + encodeURIComponent(amount)),
  scalesStarsInvoice: (amount) => req('POST', '/api/scales-market/stars-invoice', { amount }),
  setRole: (role, mode) => req('POST', '/api/farm/role', { role, mode }),
  // CrownPay: пополнение через CROWN (владелец)
  crownpayInfo: () => req('GET', '/api/crownpay/info'),
  crownpayQuote: (ton, pay, wallet, dest) => req('POST', '/api/crownpay/quote', { ton, pay, wallet, dest }),
  crownpayManual: (ton) => req('POST', '/api/crownpay/quote', { ton, pay: 'crown', dest: 'crown', manual: true }),
  crownpayStatus: (qid) => req('GET', '/api/crownpay/status/' + encodeURIComponent(qid)),
  collect: () => req('POST', '/api/farm/collect'),
  craftCommon: (count) => req('POST', '/api/farm/craft-common', { count }),
  merge: (instanceIds) => req('POST', '/api/farm/merge', { instanceIds }),
  mergeAll: () => req('POST', '/api/farm/merge-all'),
  split: (instanceId) => req('POST', '/api/farm/split', { instanceId }),
  pinBasilisk: (instanceId, pinned) => req('POST', '/api/farm/pin', { instanceId, pinned }),   // PIN: 📌 не соединяется
  contestPrizeSeen: () => req('POST', '/api/farm/contest-prize/seen'),   // FRIENDS-CONTEST-PAY: окно приза закрыто
  buyAutoMerge: (days, pay) => req('POST', '/api/farm/auto-merge/buy', { days, pay }),
  autoMergeStarsInvoice: (days) => req('POST', '/api/farm/auto-merge/stars-invoice', { days }),
  lotStarsInvoice: (orderId) => req('POST', '/api/market/stars-invoice', { orderId }),   // PAY-TON-STARS
  pauseAutoMerge: (paused) => req('POST', '/api/farm/auto-merge/pause', { paused }),
  expandNests: () => req('POST', '/api/farm/expand-nests'),
  sellEggs: (eggs) => req('POST', '/api/farm/sell-eggs', { eggs }),

  orders: () => req('GET', '/api/market/orders'),
  marketHistory: () => req('GET', '/api/market/history'),
  listEggs: (amount, pricePerUnit) => req('POST', '/api/market/list', { amount, pricePerUnit }),
  buyOrder: (orderId) => req('POST', '/api/market/buy', { orderId }),
  buyOrders: (orderIds) => req('POST', '/api/market/buy-many', { orderIds }),   // EGG-MULTI: выкуп отмеченных лотов одним запросом (CROWN)
  cancelOrder: (orderId) => req('POST', '/api/market/cancel', { orderId }),
  placeBid: (amount, pricePerUnit) => req('POST', '/api/market/bid', { amount, pricePerUnit }),
  fillBid: (orderId, amount) => req('POST', '/api/market/bid/fill', { orderId, amount }),
  cancelBid: (orderId) => req('POST', '/api/market/bid/cancel', { orderId }),

  // Basilisk market (P2P trading of basilisks, priced in eggs).
  basiliskOrders: () => req('GET', '/api/basilisk-market/orders'),
  basiliskHistory: () => req('GET', '/api/basilisk-market/history'),
  listBasilisk: (instanceId, currency, price) => req('POST', '/api/basilisk-market/list', { instanceId, currency, price }),
  buyBasilisk: (orderId) => req('POST', '/api/basilisk-market/buy', { orderId }),
  cancelBasilisk: (orderId) => req('POST', '/api/basilisk-market/cancel', { orderId }),
  goldenOffers: () => req('GET', '/api/basilisk-market/golden'),
  buyGolden: (stage) => req('POST', '/api/basilisk-market/buy-golden', { stage }),

  depositAddress: () => req('GET', '/api/wallet/deposit-address'),
  linkWallet: (address) => req('POST', '/api/wallet/link', { address }),
  unlinkWallet: () => req('POST', '/api/wallet/unlink', {}),
  withdraw: (amount, comment) => req('POST', '/api/wallet/withdraw', { amount, comment }),
  withdrawCrown: (amount, comment) => req('POST', '/api/wallet/withdraw-crown', { amount, comment }),
  withdrawals: () => req('GET', '/api/wallet/withdrawals'),
  xferQuote: (amount) => req('GET', '/api/wallet/xfer/quote' + (amount != null && amount !== '' ? ('?amount=' + encodeURIComponent(amount)) : '')),
  xferSend: (amount) => req('POST', '/api/wallet/xfer/send', { amount }),

  tasks: () => req('GET', '/api/tasks'),
  vidikTasks: (fresh) => req('GET', '/api/vidik-tasks' + (fresh ? '?fresh=1' : '')),   // VIDIK-TASKS 22.12
  claimTask: (taskId) => req('POST', '/api/tasks/claim', { taskId }),
  openTask: (taskId) => req('POST', '/api/tasks/open', { taskId }),   // PARTNER-BOT 26.11
  placeAd: (ad) => req('POST', '/api/tasks/place', ad),
  cancelAd: (id) => req('POST', '/api/tasks/cancel', { adId: id }),
  // Reprice a live ad — lower/raise the per-completion reward; escrow re-settled server-side.
  repriceAd: (id, reward, currency) => req('POST', '/api/tasks/reprice', { adId: id, ...(currency === 'tons' ? { rewardTons: reward } : currency === 'scales' ? { rewardScales: reward } : { rewardEggs: reward }) }),   // ADS-SCALES
  // Extend an ad: add more completions (people) — and optionally raise the reward — to the
  // SAME ad, so people who already did it aren't asked again. Re-opens a finished ad.
  topupAd: (id, add, reward, currency) => req('POST', '/api/tasks/topup', { adId: id, addCompletions: add, ...(reward != null ? (currency === 'tons' ? { rewardTons: reward } : currency === 'scales' ? { rewardScales: reward } : { rewardEggs: reward }) : {}) }),   // ADS-SCALES
  myAds: () => req('GET', '/api/tasks/my-ads'),
  priceHint: (type, currency, price) => req('GET', '/api/tasks/price-hint?' + new URLSearchParams({ type, currency, price: price || 0 })),
  // Delete finished ads (done/rejected/cancelled) from the advertiser's own history (soft-hide).
  deleteMyAds: (ids) => req('POST', '/api/tasks/my-ads/delete', { adIds: ids }),
  // Manual-proof ads (like/comment/bot): doer uploads a screenshot; advertiser reviews.
  submitAdProof: (taskId, image, username) => req('POST', '/api/tasks/submit-proof', { taskId, image, username }),
  adProofs: () => req('GET', '/api/tasks/ad-proofs'),
  decideAdProof: (taskId, proofId, approve, reason, reasonImage) => req('POST', '/api/tasks/ad-proofs/decide', { taskId, proofId, approve, reason, reasonImage }),
  // Договорные задания по заказу: take → chat → отчёт → принять/отказать/доработать/жалоба → «Суд».
  contractTake: (taskId) => req('POST', '/api/tasks/contract/take', { taskId }),
  contractThread: (taskId, submissionId) => req('GET', '/api/tasks/contract/thread?taskId=' + encodeURIComponent(taskId) + '&submissionId=' + encodeURIComponent(submissionId)),
  contractMessage: (taskId, submissionId, text, image) => req('POST', '/api/tasks/contract/message', { taskId, submissionId, text, image }),
  contractSubmit: (taskId, submissionId, text, image) => req('POST', '/api/tasks/contract/submit', { taskId, submissionId, text, image }),
  contractAnswer: (taskId, submissionId, answer) => req('POST', '/api/tasks/contract/answer', { taskId, submissionId, answer }),
  contractInbox: () => req('GET', '/api/tasks/contract/inbox'),
  contractDecide: (taskId, submissionId, approve, complaint, reason) => req('POST', '/api/tasks/contract/decide', { taskId, submissionId, approve, complaint, reason }),
  contractRework: (taskId, submissionId, note) => req('POST', '/api/tasks/contract/rework', { taskId, submissionId, note }),
  contractDispute: (taskId, submissionId, reason) => req('POST', '/api/tasks/contract/dispute', { taskId, submissionId, reason }),
  contractComplainAdvertiser: (taskId, submissionId, note) => req('POST', '/api/tasks/contract/complain-advertiser', { taskId, submissionId, note }),
  contractAbandon: (taskId, submissionId) => req('POST', '/api/tasks/contract/abandon', { taskId, submissionId }),

  referral: () => req('GET', '/api/referral'),
  shareCard: (image, text = '') => req('POST', '/api/share/card', { image, text }),
  shareReward: (preparedId) => req('POST', '/api/share/reward', { preparedId }),

  ranking: (mode) => req('GET', '/api/ranking' + (mode === 'referrals' || mode === 'friends' ? '?mode=' + mode : '')),

  mintEligibility: () => req('GET', '/api/mint/eligibility'),
  mintRequest: (platinumInstanceId) => req('POST', '/api/mint/request', { platinumInstanceId }),

  // Hydra endgame (gated to an ID allowlist server-side).
  hydraStatus: () => req('GET', '/api/hydra/status'),
  hydraFeed: (instanceId) => req('POST', '/api/hydra/feed', { instanceId }),
  hydraSplit: () => req('POST', '/api/hydra/split'),
  hydraClaim: () => req('POST', '/api/hydra/claim'),

  xgameEligible: () => req('GET', '/api/xgame/eligible'),
  xgameCrownvilleLink: () => req('GET', '/api/xgame/crownville-link'),
  xgameTransferInfo: () => req('GET', '/api/xgame/transfer-info'),
  xgameTransferEggs: (amount) => req('POST', '/api/xgame/transfer-eggs', { amount }),
  xgameBasiliskTransferInfo: () => req('GET', '/api/xgame/basilisk-transfer-info'),
  xgameTransferBasilisk: (instanceId) => req('POST', '/api/xgame/transfer-basilisk', { instanceId }),
};

export { tg };
