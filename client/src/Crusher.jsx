// CRUSHER: «Дробилка» (Олег 26.11.2026, диздок «Изумрудные жернова» 01.12.2026) — знамя под «Яйцами Василиска»
// и полноэкранный оверлей с вкладками: Играть / Авто-дробилка / Прокачка / Собрать яйцо.
// Сервер: /api/crusher (server/routes/crusher.js) — авторитет по выходу, офлайну, покупкам; время только серверное.
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { tg } from './api.js';
import { t } from './i18n.jsx';
import CrusherGame, { CR_ART, CR_CFG, crEngine, crHaptic, crAudioUnlock, tierBodySrc } from './CrusherGame.jsx';
import './crusher.css';
import Tip from './Tip.jsx';   // TIPS 02.12: объяснялки «?»

function headers() {
  const h = { 'Content-Type': 'application/json' };
  if (tg?.initData) h['X-Telegram-Init-Data'] = tg.initData;
  return h;
}
async function call(method, path, body) {
  const res = await fetch(path, { method, headers: headers(), body: body ? JSON.stringify(body) : undefined });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) { const e = new Error(data.error || `http_${res.status}`); e.payload = data; e.status = res.status; throw e; }
  return data;
}
// Сеть оборвалась — повтор с тем же reqId/sessionId: сервер не задвоит.
async function post(path, body) {
  try { return await call('POST', path, body); } catch (e) {
    if (e.status) throw e;
    await new Promise((r) => setTimeout(r, 900));
    return call('POST', path, body);
  }
}
const newReqId = () => {
  try { if (crypto?.randomUUID) return crypto.randomUUID().replace(/-/g, ''); } catch {}
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 12);
};
const fmt = (n) => Math.floor(Number(n) || 0).toLocaleString('ru-RU');
// номинал 100 (01.12.2026): выход за яйцо и «Мастер» — с одной десятой (91.2, 80.3), «Намолото» — целые и дробь
const fmt1 = (n) => (Number(n) || 0).toFixed(1);
// CRUSHER-YIELD80: пол партии игрока (50 или его авто): 80 → «80», 55.2 → «55.2»
const fmtY = (n) => { const v = Math.round((Number(n) || 0) * 10) / 10; return Number.isInteger(v) ? String(v) : v.toFixed(1); };
const fmtF = (n) => { const v = Math.floor((Number(n) || 0) * 10) / 10; return Number.isInteger(v) ? fmt(v) : fmt(v) + v.toFixed(1).slice(-2); };
// COINS-2212 (Олег 22.12.2026): 1 монетка = 0,01 CROWN. Сервер отдаёт монетки целыми, показываем CROWN.
const c2 = (n) => { const v = Math.round((Number(n) || 0) * 10) / 10; return (v / 100).toFixed(Number.isInteger(v) ? 2 : 3); };
const cr = (n) => c2(n) + ' CROWN';
const hm = (ms) => { const m = Math.max(0, Math.round(ms / 60000)); return `${Math.floor(m / 60)}:${String(m % 60).padStart(2, '0')}`; };

function Img({ srcs, className, fallback = null }) {
  const key = srcs.join('|');
  const [st, setSt] = useState({ key, i: 0 });
  const i = st.key === key ? st.i : 0;
  if (i >= srcs.length) return fallback;
  return <img className={className} src={srcs[i]} alt="" draggable={false} onError={() => setSt({ key, i: i + 1 })} />;
}
const OldIc = () => <img className="cr-ic" src="/art2/scale.webp" alt="" />;   // COINS-2212: старая чешуйка — только на вкладке обмена
const ScaleIc = ({ s }) => <Img className={s ? 'cr-ic cr-ic--s' : 'cr-ic'} srcs={[CR_ART.scale, CR_ART.scaleSmall]} fallback={<i className={`cr-scale-css ${s ? 'cr-ic--s' : ''}`} />} />;

function useCountUp(target, ms = 1300) {
  const [v, setV] = useState(0);
  useEffect(() => {
    if (!target) { setV(0); return undefined; }
    let raf = 0; const t0 = performance.now();
    const step = (now) => { const k = Math.min(1, (now - t0) / ms); setV(Math.round(target * (1 - Math.pow(1 - k, 3)))); if (k < 1) raf = requestAnimationFrame(step); };
    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
  }, [target, ms]);
  return v;
}

function errText(e) {
  const c = e?.message || '';
  const map = { not_enough_golden: 'crusher.errGolden', not_enough_scales: 'crusher.errScales', assemble_closed: 'crusher.oldClosed', hopper_full: 'crusher.errHopper', max_level: 'crusher.errMax', run_active: 'crusher.errRun',
    not_enough_wood: 'crusher.fuel.errWood', not_enough_ore: 'crusher.fuel.errOre', /* CRUSHER-FUEL */ not_enough_feed_wood: 'crusher.stoke.errFeed', not_enough_feed_ore: 'crusher.stoke.errFeed', bad_amount: 'crusher.stoke.errAmount', feed_empty: 'crusher.stoke.feedEmpty', tier_cap: 'crusher.errTierCap', max_tier: 'crusher.errMaxTier', bad_pay: 'crusher.err' };
  return t(map[c] || 'crusher.err');
}
// крупные числа ресурсов: 20 000 000 → «20M», 124 000 → «124k»
const fmtK = (n) => { n = Math.floor(Number(n) || 0); if (n >= 1e6) return `${+(n / 1e6).toFixed(n % 1e6 ? 2 : 0)}M`; if (n >= 1e4) return `${+(n / 1e3).toFixed(n % 1e3 ? 1 : 0)}k`; return fmt(n); };
const UIc = (n) => `/assets/ui/${n}.webp?v=6`;
const WoodIc = () => <img className="cr-ric" src={UIc('i-wood')} alt="" />;
const OreIc = () => <img className="cr-ric" src={UIc('i-coal')} alt="" />;
// цена: дерево / руда / чешуйки (что есть)
function PriceTag({ p }) {
  if (!p) return null;
  return (
    <span className="cr-price">
      {p.wood > 0 && <span><WoodIc />{fmtK(p.wood)}</span>}
      {p.ore > 0 && <span><OreIc />{fmtK(p.ore)}</span>}
      {p.scales > 0 && <span><ScaleIc s />{c2(p.scales)}</span>}
    </span>
  );
}
const tierName = (n) => t('crusher.tier' + n);
// переключатель «платить ресурсами / чешуйками (+30%)»
function PaySwitch({ pay, setPay, pct }) {
  return (
    <div className="cr-pay">
      <button type="button" className={`btn small${pay === 'resources' ? ' primary' : ''}`} onClick={() => setPay('resources')}><WoodIc /><OreIc /> {t('crusher.payRes')}</button>
      <button type="button" className={`btn small${pay === 'scales' ? ' primary' : ''}`} onClick={() => setPay('scales')}><ScaleIc s /> {t('crusher.payScales', { p: pct })}</button>
    </div>
  );
}

// ───────── CRUSHER-FUEL: «Топка» дробилки и «Подкинуть в топку» (Олег 02.12.2026) ─────────
// Все траты дробилки деревом и рудой — только из топки (st.fuel); рацион (st.feed) кормит василисков.
// Перенос — только из рациона в топку. Быстрые кнопки кладут дерево и руду поровну (топливо 1:1 на всех обликах).
const STOKE_STEPS = [100000, 1000000];
const fuelOf = (st) => st?.fuel || { wood: 0, ore: 0 };
function FuelPair({ w, o }) {
  return <span className="cr-price"><span><WoodIc />{fmtK(w)}</span><span><OreIc />{fmtK(o)}</span></span>;
}
function FuelBox({ st, act, busy, need }) {
  const fu = fuelOf(st), fd = st.feed || { wood: 0, ore: 0 };
  const [sure, setSure] = useState(false);
  useEffect(() => { if (!sure) return undefined; const i = setTimeout(() => setSure(false), 4000); return () => clearTimeout(i); }, [sure]);
  const fw = Math.floor(fd.wood || 0), fo = Math.floor(fd.ore || 0);
  const n = st.crusher?.fuelEggs;
  const lack = need ? (fu.wood < need.wood || fu.ore < need.ore) : (n != null && n < 1);
  const stoke = (v) => {
    if (busy || !act) return;
    if (v === 'all') { if (!sure) { setSure(true); return; } setSure(false); act('/stoke', { wood: 'all', ore: 'all' }); return; }
    act('/stoke', { wood: Math.min(v, fw), ore: Math.min(v, fo) });
  };
  return (
    <div className={`farm-bar cr-fuel cr-stoke${lack ? ' cr-stoke--lack' : ''}`}>
      <div className="cr-fuel__row"><b>{t('crusher.fuel.in')} <Tip id="cr_fuel" /></b> <FuelPair w={fu.wood} o={fu.ore} /> <span className="cr-dim cr-stoke__eggs">{t('crusher.fuel.eggs', { n: n == null ? '∞' : fmt(n) })}</span></div>
      <div className="cr-fuel__row cr-dim"><span>{t('crusher.fuel.feed')}</span> <FuelPair w={fw} o={fo} /></div>
      {lack && <div className="cr-stoke__hint cr-warn">{t(fw + fo < 1 ? 'crusher.stoke.feedEmpty' : 'crusher.stoke.hint')}</div>}
      <div className="cr-stoke__row">
        <span className="cr-stoke__lbl">{t('crusher.stoke.title')}</span>
        {STOKE_STEPS.map((v) => (
          <button key={v} type="button" className={`btn small${lack ? ' primary' : ''}`} disabled={busy || Math.min(v, fw) + Math.min(v, fo) < 1} onClick={() => stoke(v)}>+{fmtK(v)}</button>
        ))}
        <button type="button" className={`btn small${sure ? ' primary cr-stoke__sure' : ''}`} disabled={busy || fw + fo < 1} onClick={() => stoke('all')}>{sure ? t('crusher.stoke.sure') : t('crusher.stoke.all')}</button>
      </div>
      <small className="cr-stoke__note">{t('crusher.stoke.note')}</small>
    </div>
  );
}

// ───────── вкладка «Играть» ─────────
function PlayTab({ st, setSt, busy, setBusy, setMsg, playing, setPlaying, act }) {
  const [pick, setPick] = useState(1);
  const [res, setRes] = useState(null);
  const startReq = useRef(null);
  const gain = useCountUp(res?.scales || 0);
  const have = st.goldenEggs, max = Math.min(st.cfg.maxEggsPerRun, have);
  const eggs = pick === 'all' ? max : Math.min(pick, max);
  const run = st.run;
  // топливо жерновов на партию: дерево — тепло, руда — уголь (по облику); нет ресурсов — чешуйками +30%
  const fpe = st.crusher.fuelPerEgg || { wood: 0, ore: 0 };
  const fuel = { wood: fpe.wood * eggs, ore: fpe.ore * eggs };
  const fuelScales = crEngine.substituteScales(fuel.wood, fuel.ore);
  // CRUSHER-FUEL: топливо партии — из топки; хватит рациона, чтобы подкинуть, — по умолчанию всё равно ресурсами
  const fu = fuelOf(st);
  const haveRes = fu.wood >= fuel.wood && fu.ore >= fuel.ore;
  const canStoke = fu.wood + Math.floor(st.feed?.wood || 0) >= fuel.wood && fu.ore + Math.floor(st.feed?.ore || 0) >= fuel.ore;
  const [payPick, setPay] = useState(null);
  const pay = payPick || (haveRes || canStoke ? 'resources' : 'scales');
  const canPay = pay === 'resources' ? haveRes : st.goldScales >= fuelScales;

  const start = async () => {
    if (busy || eggs < 1 || run || !canPay) return;
    crAudioUnlock();
    if (!startReq.current) startReq.current = { id: newReqId(), eggs, pay };
    setBusy(true); setMsg(''); setRes(null);
    try {
      const r = await post('/api/crusher/start', { eggs: startReq.current.eggs, reqId: startReq.current.id, payWith: startReq.current.pay });
      startReq.current = null; crHaptic('medium'); setSt(r); setPlaying(r.run?.sessionId || null);
    } catch (e) { startReq.current = null; crHaptic('error'); setMsg(errText(e)); if (e.payload?.run) setSt(e.payload); } finally { setBusy(false); }
  };
  const finish = async (sid, replay, local) => {
    setBusy(true);
    try {
      const r = await post('/api/crusher/finish', { sessionId: sid, replay });
      crHaptic(r.rejected ? 'warning' : 'success'); setSt(r); setRes({ ...r, local });
    } catch (e) { crHaptic('error'); setMsg(errText(e)); try { setSt(await call('GET', '/api/crusher')); } catch {} }
    finally { setBusy(false); setPlaying(null); }
  };

  if (playing && run && run.sessionId === playing) {
    return createPortal(
      <CrusherGame seed={run.seed} eggs={run.eggs} tier={st.crusher?.tier ?? 5} floor={run.floor ?? st.crusher?.floor}
        onFinish={({ replay, local }) => finish(run.sessionId, replay, local)}
        onQuit={() => finish(run.sessionId, [], null)} />,
      document.body,
    );
  }

  if (res) {
    return (
      <div className="cr-playtab">
        <div className="card accent cr-res">
          <div className="section-title">{t('crusher.resCaught', { n: res.caught, m: res.useful || 100 })}</div>
          <div className="cr-res__big">+{c2(gain)} <ScaleIc /></div>
          <div className="farm-bar cr-res__bar">
            <div className="fb-item"><span>{t('crusher.resPerEgg', { n: cr(res.perEgg), e: res.eggs })}</span></div>
            <div className="fb-sep" />
            <div className="fb-item cr-burn"><span>{t('crusher.resBurned', { n: cr(res.burned) })}</span></div>
          </div>
          {!res.rejected && res.floorBy && res.perEgg > res.caught && <div className="cr-res__row cr-run">{t(res.floorBy === 'auto' ? 'crusher.resByAuto' : 'crusher.resByMin', { c: res.caught, n: cr(res.perEgg) })}</div>}
          <div className="cr-res__row">{t('crusher.resScore', { n: fmt(res.score), c: res.maxCombo })}</div>
          {res.weekRecord ? <div className="cr-res__rec">{t('crusher.resNewRecord')}</div>
            : st.week?.me ? <div className="cr-res__row cr-dim">{t('crusher.resRecord', { n: fmt(st.week.me.score), p: st.week.me.place })}</div> : null}
          {res.rejected && <div className="cr-res__row cr-dim">{t('crusher.resFloor', { n: cr(res.perEgg) })}</div>}
        </div>
        <button type="button" className="btn primary big" onClick={() => setRes(null)}>{t('crusher.again')}</button>
      </div>
    );
  }

  if (run) {
    const left = Math.max(0, run.abandonAt - st.now);
    return (
      <div className="card cr-col">
        <p>{t('crusher.unfinished', { n: run.eggs, m: cr(run.floor ?? st.cfg.floor), t: hm(left) })}</p>
        <button type="button" className="btn" disabled={busy} onClick={() => finish(run.sessionId, [], null)}>{t('crusher.unfinishedClose')}</button>
      </div>
    );
  }

  return (
    <div className="cr-playtab">
      <div className="card cr-rules">
        <div className="section-title">{t('crusher.rulesTitle')} <Tip id="cr_rules" vars={{ min: c2(st.crusher.floor ?? st.cfg.floor), nom: c2(st.cfg.floor + st.cfg.span) }} /></div>
        <ul>
          <li>{t('crusher.rule1')}</li>
          <li><span className="cr-rune-dot" /> {t('crusher.rule2')}</li>
          <li><span className="cr-slag-dot" /> {t('crusher.rule3')}</li>
          <li>{t('crusher.rule4')}</li>
        </ul>
        <small>{t('crusher.yieldHint', { a: c2(st.crusher.floor ?? st.cfg.floor), b: c2(st.cfg.floor + st.cfg.span) })}</small>
      </div>
      {have < 1 ? (
        <div className="card cr-col cr-empty"><Img className="cr-empty__egg" srcs={[CR_ART.egg]} /><p>{t('crusher.empty')}</p></div>
      ) : (
        <>
          <div className="cr-pick">
            <span>{t('crusher.put')}</span>
            <div className="cr-pick__row">
              {[1, 10, 'all'].map((v) => (
                <button key={v} type="button" className={`btn small${pick === v ? ' primary' : ''}`} disabled={busy || (v !== 'all' && v > Math.max(1, max))}
                  onClick={() => setPick(v)}>{v === 'all' ? `${t('crusher.all')} (${max})` : v}</button>
              ))}
            </div>
          </div>
          {eggs > 0 && (
            <div className="farm-bar cr-fuel">
              <div className="cr-fuel__row"><b>{t('crusher.fuelTitle')}</b> {pay === 'resources' ? <PriceTag p={{ ...fuel, scales: 0 }} /> : <PriceTag p={{ scales: fuelScales }} />}</div>
            </div>
          )}
          {eggs > 0 && pay === 'resources' && <FuelBox st={st} act={act} busy={busy} need={fuel} />}
          {eggs > 0 && (!haveRes || payPick) && <PaySwitch pay={pay} setPay={setPay} pct={st.cfg.premiumPct} />}
          <button type="button" className="btn primary big cr-start" disabled={busy || eggs < 1 || !canPay} onClick={start}>{t('crusher.start', { n: eggs })}</button>
          <p className="cr-note-s">{t('crusher.fuelNote')}</p>
        </>
      )}
      <div className="card cr-week">
        <div className="section-title">{t('crusher.weekTop')}</div>
        <small className="cr-dim cr-center">{t('crusher.weekNote')}</small>
        {st.week?.top?.length ? (
          <ol>{st.week.top.slice(0, 5).map((r) => <li key={r.place} className={r.me ? 'me' : ''}><span>{r.place}. {r.name}</span><b>{fmt(r.score)}</b></li>)}</ol>
        ) : <p className="cr-dim cr-center">{t('crusher.weekEmpty')}</p>}
      </div>
    </div>
  );
}

// ───────── вкладка «Авто-дробилка» ─────────
function AutoTab({ st, act, busy }) {
  const c = st.crusher;
  const [now, setNow] = useState(Date.now());
  useEffect(() => { const i = setInterval(() => setNow(Date.now()), 30000); return () => clearInterval(i); }, []);
  // часы клиента не влияют: от серверного now + сколько прошло локально с ответа
  const base = useRef({ s: st.now, l: Date.now() });
  if (base.current.s !== st.now) base.current = { s: st.now, l: Date.now() };
  const left = Math.max(0, c.eta.runsUntil - (st.now + (now - base.current.l)));
  const free = c.hopperCap - c.hopper;
  const canLoad = Math.min(free, st.goldenEggs);
  return (
    <div className="cr-auto">
      <div className="feed-block cr-feed">
        <div className="feed-head"><b><img className="feed-hic" src={CR_ART.crusher} alt="" />{t('crusher.autoHopper')} <Tip id="cr_auto" vars={{ h: st.cfg.offlineMaxHours }} /></b><span className="cr-hopper-n">{c.hopper}/{c.hopperCap}</span></div>
        <div className="cr-hopper">
          <Crowned place={c.crown}><Img className="cr-hopper__img" srcs={[CR_ART.crusher]} /></Crowned>
          <div>
            <span>{t('crusher.autoSpeed', { n: c.speed })} · {t('crusher.autoYield', { n: cr(c.master) })}</span>
            <span className={c.hopper > 0 && left > 0 && !c.outOfFuel ? 'cr-run' : 'cr-dim'}>{c.hopper > 0 && left > 0 && !c.outOfFuel /* CRUSHER-FUEL: без топлива не «мелет» */ ? t('crusher.autoRuns', { t: hm(left) }) : t('crusher.autoStopped')}</span>
          </div>
        </div>
        <div className="farm-bar cr-pending">
          <div className="fb-item"><ScaleIc s /><span><b>{c2(c.pending)}</b> {t('crusher.autoPending', { n: '' }).replace(/[:：]\s*$/, '')}</span></div>
          <div className="fb-spacer" />
          <button type="button" className="fb-exp" disabled={busy || c.pending < 1} onClick={() => act('/collect', {})}>{t('crusher.autoCollect')}</button>
        </div>
        {/* CRUSHER-FUEL: авто жжёт только топку */}
        <FuelBox st={st} act={act} busy={busy} need={c.hopper > 0 ? c.fuelPerEgg : null} />
        <div className="cr-have"><span>{t('crusher.fuel.perEgg')}</span> <PriceTag p={{ wood: c.fuelPerEgg.wood, ore: c.fuelPerEgg.ore }} /></div>
        {c.outOfFuel ? <div className="cr-note cr-note--err">{t('crusher.fuel.outOfFuel')}</div> : <p className="cr-note-s cr-warn">{t('crusher.fuel.autoWarn')}</p>}
        <div className="cr-btns">
          <button type="button" className="btn primary" disabled={busy || canLoad < 1} onClick={() => act('/hopper/load', { count: canLoad })}>{t('crusher.autoLoad', { n: Math.max(0, canLoad) })}</button>
          <button type="button" className="btn" disabled={busy || c.hopper < 1} onClick={() => act('/hopper/unload', {})}>{t('crusher.autoUnload')}</button>
        </div>
      </div>
      <p className="cr-note-s">{t('crusher.autoNote', { a: cr(st.cfg.nominalPerEgg), b: cr(c.master), h: st.cfg.offlineMaxHours })}</p>
    </div>
  );
}

// ───────── вкладка «Прокачка» ─────────
const UI = (n) => `/assets/ui/${n}.webp?v=6`;
const UP_IC = { speed: UI('i-potion'), hopper: UI('i-eggs'), master: UI('icon-glory') };
const BR = [['speed', 'crusher.upSpeed', 'crusher.upSpeedU'], ['hopper', 'crusher.upHopper', 'crusher.upHopperU'], ['master', 'crusher.upMaster', 'crusher.upMasterU']];
const affordable = (st, p) => !!p && st.goldScales >= (p.scales || 0) && fuelOf(st).wood >= (p.wood || 0) && fuelOf(st).ore >= (p.ore || 0);   // CRUSHER-FUEL: из топки
function UpTab({ st, act, busy }) {
  const c = st.crusher, up = c.upgrades, nt = c.nextTier;
  const [pay, setPay] = useState('resources');
  const rp = nt ? nt.price[pay] : null;
  return (
    <div className="cr-up">
      <div className="card cr-tier">
        <div className="section-title">{t('crusher.tierTitle', { name: tierName(c.tier), cap: c.cap })} <Tip id="cr_tier" /></div>
        <div className="cr-tier__row">
          <Crowned place={c.crown}><img className="cr-tier__img" src={tierBodySrc(c.tier)} alt="" /></Crowned>
          {nt ? (
            <>
              <span className="cr-tier__arrow">→</span>
              <img className="cr-tier__img cr-tier__next" src={tierBodySrc(nt.id)} alt="" />
              <div className="cr-tier__txt">
                <b>{tierName(nt.id)}</b>
                <small>{t('crusher.tierNext', { cap: nt.cap })}</small>
                <PriceTag p={rp} />
              </div>
            </>
          ) : <div className="cr-tier__txt"><b>{t('crusher.tierMax')}</b></div>}
        </div>
        {nt && <button type="button" className={`btn${affordable(st, rp) ? ' primary' : ''}`} disabled={busy || !affordable(st, rp)} onClick={() => act('/rebuild', { payWith: pay })}>{t('crusher.rebuild')}</button>}
      </div>
      <PaySwitch pay={pay} setPay={setPay} pct={st.cfg.premiumPct} />
      {pay === 'resources' && <FuelBox st={st} act={act} busy={busy} />}   {/* CRUSHER-FUEL */}
      {BR.map(([b, name, unit]) => {
        const u = up[b], p = u.price ? u.price[pay] : null, ok = !u.capped && affordable(st, p);
        return (
          <div className="card cr-up__row" key={b}>
            <img className="cr-up__ic" src={UP_IC[b]} alt="" />
            <div className="cr-up__txt">
              <b>{t(name)} <span className="cr-lvl">{t('crusher.upLevel', { n: u.level, m: c.cap })}</span></b>
              <small>{t(unit, { n: b === 'master' ? cr(u.value) : u.value })}{u.next != null ? <> → <em>{t(unit, { n: b === 'master' ? cr(u.next) : u.next })}</em></> : ''}</small>
              {u.capped && <small className="cr-warn">{t('crusher.tierCap')}</small>}
            </div>
            <button type="button" className={`btn small cr-up__buy${ok ? ' primary' : ''}`} disabled={busy || u.cost == null || !ok} onClick={() => act('/upgrade', { branch: b, payWith: pay })}>
              {u.cost == null ? t('crusher.upMax') : <>↑ <PriceTag p={p} /></>}
            </button>
          </div>
        );
      })}
      <p className="cr-note-s">{t('crusher.upNote')}</p>
      <p className="cr-note-s">{t('crusher.fuel.source')}</p>
    </div>
  );
}

// ───────── вкладка «Собрать яйцо» ─────────
function AsmTab({ st, act, busy }) {
  const cost = st.cfg.assembleCost;
  const can = Math.min(st.cfg.maxEggsPerRun, Math.floor(st.oldScales / cost));   // COINS-2212: только старые чешуйки
  return (
    <div className="card cr-col cr-asm">
      <div className="section-title">{t('crusher.assembleTitle')} <Tip id="cr_assemble" vars={{ n: fmt(cost), pct: Math.round(st.cfg.assembleFeePct * 100) }} /></div>
      <small>{t('crusher.oldNote', { n: fmt(st.oldScales), c: cr(st.oldScales), d: new Date(st.scalesUntil).toISOString().slice(5, 10).split('-').reverse().join('.') })}</small>
      <div className="cr-asm__eq"><span><OldIc /> {fmt(cost)}</span><b>=</b><span><Img className="cr-asm__egg" srcs={[CR_ART.egg]} /> 1</span></div>
      <small>{t('crusher.assembleCost', { n: fmt(cost), pct: Math.round(st.cfg.assembleFeePct * 100) })}</small>
      <div className="cr-btns">
        <button type="button" className="btn primary" disabled={busy || can < 1} onClick={() => act('/assemble', { count: 1 })}>{t('crusher.assembleBtn')}</button>
        {can > 1 && <button type="button" className="btn" disabled={busy} onClick={() => act('/assemble', { count: can })}>{t('crusher.assembleAll', { n: can })}</button>}
      </div>
      {can < 1 && <small className="cr-dim">{t('crusher.needScales', { n: fmt(cost - (st.oldScales % cost)) })}</small>}
    </div>
  );
}

// ───────── CRUSHER-RATING: «Лучшие дробилки» и корона «Мастер Жерновов» ─────────
// 1-е место — золото, 2-е — серебро, 3-е — бронза; изумруд в короне — как у жерновов.
const CROWN_C = { 1: ['#fff4b0', '#f2b83a', '#9a6412'], 2: ['#ffffff', '#c7cfd8', '#66727f'], 3: ['#ffd8ae', '#c9773a', '#6e3a12'] };
function CrownIc({ place, className = '' }) {
  const k = CROWN_C[place] ? place : 1, [a, b, c] = CROWN_C[k], g = 'crg' + k;
  return (
    <svg className={`cr-crown ${className}`} viewBox="0 0 32 26" aria-hidden="true">
      <defs><linearGradient id={g} x1="0" y1="0" x2="0" y2="1"><stop offset="0" stopColor={a} /><stop offset=".5" stopColor={b} /><stop offset="1" stopColor={c} /></linearGradient></defs>
      <path d="M3 9 L9.5 15 L16 4 L22.5 15 L29 9 L26.6 20.5 H5.4 Z" fill={`url(#${g})`} stroke="#2a1606" strokeWidth="1.3" strokeLinejoin="round" />
      <rect x="5" y="20" width="22" height="4" rx="1.2" fill={`url(#${g})`} stroke="#2a1606" strokeWidth="1.1" />
      <circle cx="16" cy="3.6" r="2.2" fill={a} stroke="#2a1606" strokeWidth=".9" />
      <circle cx="3" cy="8.6" r="1.9" fill={a} stroke="#2a1606" strokeWidth=".9" />
      <circle cx="29" cy="8.6" r="1.9" fill={a} stroke="#2a1606" strokeWidth=".9" />
      <ellipse cx="16" cy="15.4" rx="2.3" ry="2.7" fill="#36d98a" stroke="#0c3d22" strokeWidth=".8" />
    </svg>
  );
}
// корона над жерлом дробилки владельца
function Crowned({ place, children }) {
  if (!place) return children;
  return <span className={`cr-crowned cr-crowned--${place}`} title={t('crusher.top.youCrown', { p: place })}>{children}<CrownIc place={place} className="cr-crowned__crown" /></span>;
}
const dhm = (ms) => { const h = Math.max(0, Math.floor(ms / 3600000)); return t('crusher.top.dh', { d: Math.floor(h / 24), h: h % 24 }); };
const TOP_BR = ['speed', 'hopper', 'master'];
function TopRow({ r }) {
  return (
    <li className={`cr-toprow${r.me ? ' me' : ''}${r.crown ? ' cr-toprow--c' + r.crown : ''}`}>
      <span className="cr-toprow__pl">{r.place}</span>
      <img className="cr-toprow__tier" src={tierBodySrc(r.tier)} alt="" title={tierName(r.tier)} />
      <span className="cr-toprow__mid">
        <b className="cr-toprow__nm"><span>{r.name || t('crusher.top.anon')}</span>{r.crown ? <CrownIc place={r.crown} className="cr-toprow__crown" /> : null}</b>
        <small className="cr-toprow__lv">{TOP_BR.map((b) => <span key={b}><img src={UP_IC[b]} alt="" />{r.levels?.[b] ?? 1}</span>)}</small>
      </span>
      <span className="cr-toprow__eggs"><b>{fmtK(r.eggs)}</b><small>{t('crusher.top.eggs')}</small></span>
    </li>
  );
}
function TopTab() {
  const [d, setD] = useState(null);
  const [err, setErr] = useState(false);
  const load = useCallback(() => { setErr(false); call('GET', '/api/crusher/top').then((r) => setD(r)).catch(() => setErr(true)); }, []);
  useEffect(() => { load(); }, [load]);
  const pinned = d && d.me && d.me.place > d.top.length;
  return (
    <div className="cr-topt">
      <div className="card cr-topcard">
        <div className="section-title">{t('crusher.top.title')}</div>
        <small className="cr-dim cr-center">{t('crusher.top.note')}</small>
        <small className="cr-toplegend">{TOP_BR.map((b, i) => <span key={b}><img src={UP_IC[b]} alt="" />{t(BR[i][1])}</span>)}</small>
        {err && <div className="cr-note cr-note--err">{t('crusher.err')} <button type="button" onClick={load}>↻</button></div>}
        {!d && !err && <p className="cr-dim cr-center">…</p>}
        {d && (d.top.length ? <ol className="cr-toplist">{d.top.map((r) => <TopRow key={r.place} r={r} />)}</ol>
          : <p className="cr-dim cr-center">{t('crusher.top.empty')}</p>)}
        {d && <small className="cr-dim cr-center cr-toptotal">{t('crusher.top.total', { n: fmt(d.total) })}</small>}
      </div>
      <div className="card cr-crownnote">
        <div className="cr-crownnote__ics">{[1, 2, 3].map((n) => <CrownIc key={n} place={n} />)}</div>
        <div className="cr-crownnote__txt">
          <b>{t('crusher.top.master')}</b>
          <small>{t('crusher.top.crownNote')}</small>
          {d && d.nextCrownAt ? <small className="cr-crownnote__next">{t('crusher.top.next', { t: dhm(d.nextCrownAt - d.now) })}</small> : null}
        </div>
      </div>
      {d && !d.me && <p className="cr-note-s">{t('crusher.top.notIn')}</p>}
      {pinned && (
        <div className="cr-topme">
          <small>{t('crusher.top.me')}</small>
          <ol className="cr-toplist"><TopRow r={{ ...d.me, me: true }} /></ol>
        </div>
      )}
    </div>
  );
}
// ───────── /CRUSHER-RATING ─────────

function CrusherScreen({ onClose }) {
  const [st, setSt] = useState(null);
  const [tab, setTab] = useState('play');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');
  const [loadErr, setLoadErr] = useState(false);
  const [playing, setPlaying] = useState(null);
  const actLock = useRef(false);   // CRUSHER-FUEL: двойной клик не шлёт второй запрос
  const load = useCallback(() => call('GET', '/api/crusher').then((s) => { setSt(s); setLoadErr(false); }).catch(() => setLoadErr(true)), []);
  useEffect(() => { load(); }, [load]);

  const act = async (path, body) => {
    if (busy || actLock.current) return;
    actLock.current = true;
    setBusy(true); setMsg('');
    try {
      const r = await post('/api/crusher' + path, { ...body, reqId: newReqId() });
      crHaptic('success'); setSt(r);
      if (r.got != null) setMsg(t('crusher.collected', { n: cr(r.got) }));
      if (r.assembled != null) setMsg(t('crusher.assembled', { n: r.assembled }));
      if (path === '/rebuild' && r.tier) setMsg(t('crusher.rebuilt', { name: tierName(r.tier) }));
      if (path === '/stoke' && r.stoked) setMsg(t('crusher.stoke.done', { w: fmtK(r.stoked.wood), o: fmtK(r.stoked.ore) }));   // CRUSHER-FUEL
    } catch (e) { crHaptic('error'); setMsg(errText(e)); } finally { setBusy(false); actLock.current = false; }
  };

  // иконки вкладок — из набора иконок игры (/assets/ui), плитки — как в нижнем меню (tabbtn)
  const tabs = [['play', 'crusher.tabPlay', UI('i-gold-egg')], ['auto', 'crusher.tabAuto', UI('icon-nest')], ['up', 'crusher.tabUp', UI('icon-glory')], ...(st?.oldScales > 0 ? [['asm', 'crusher.tabAsm', UI('icon-egg-gold')]] : [])];   // COINS-2212: сборка — только пока есть старые чешуйки
  return (
    <div className="cr-overlay" role="dialog" aria-label={t('crusher.title')}>
      <div className="cr-top">
        <div className="tut-bar in-modal cr-head"><Img className="tut-ic" srcs={[CR_ART.crusher]} /><span>{t('crusher.title')}</span></div>
        <button type="button" className="help-btn cr-x" aria-label={t('crusher.close')} onClick={onClose}>✕</button>
      </div>
      <div className="farm-bar cr-bal">
        <div className="fb-item" title={t('crusher.golden')}><img className="icn" src={UI('i-gold-egg')} alt="" /><span><b>{st ? fmt(st.goldenEggs) : '…'}</b> <small>{t('crusher.golden')}</small></span></div>
        <div className="fb-sep" />
        <div className="fb-item" title={t('crusher.scales')}><ScaleIc s /><span><b>{st ? c2(st.goldScales) : '…'}</b> <small>{t('crusher.scales')}</small></span><Tip id="cr_scales" /></div>
      </div>
      <div className="cr-tabs" role="tablist" style={{ gridTemplateColumns: `repeat(${tabs.length}, 1fr)` }}>
        {tabs.map(([k, l, ic]) => (
          <button key={k} type="button" role="tab" aria-selected={tab === k} className={`tabbtn${tab === k ? ' active' : ''}`} onClick={() => { setTab(k); setMsg(''); }}>
            <img className="ti-img" src={ic} alt="" /><span className="tl">{t(l)}</span>
          </button>
        ))}
      </div>
      {/* CRUSHER-RATING: полоса «Лучшие дробилки» под вкладками — не теснит 4 плитки на 390 px */}
      <button type="button" className={`farm-bar cr-topbar${tab === 'top' ? ' active' : ''}`} onClick={() => { setTab('top'); setMsg(''); }}>
        {st?.crusher?.crown ? <CrownIc place={st.crusher.crown} className="cr-topbar__ic" /> : <img className="cr-topbar__ic" src={tierBodySrc(st?.crusher?.tier || 1)} alt="" />}
        <span className="cr-topbar__txt"><b>{t('crusher.top.title')}</b><small>{st?.crusher?.crown ? t('crusher.top.youCrown', { p: st.crusher.crown }) : t('crusher.top.sub')}</small></span>
        <span className="cr-topbar__go">▶</span>
      </button>
      {loadErr && <div className="cr-note cr-note--err">{t('crusher.err')} <button type="button" onClick={load}>↻</button></div>}
      {msg && <div className="cr-note">{msg}</div>}
      {st && tab === 'play' && <PlayTab st={st} setSt={setSt} busy={busy} setBusy={setBusy} setMsg={setMsg} playing={playing} setPlaying={setPlaying} act={act} />}
      {st && tab === 'auto' && <AutoTab st={st} act={act} busy={busy} />}
      {st && tab === 'up' && <UpTab st={st} act={act} busy={busy} />}
      {st && tab === 'asm' && st.oldScales > 0 && <AsmTab st={st} act={act} busy={busy} />}
      {st && tab === 'asm' && st.sw1212?.scalesMarket && <button type="button" className="btn" style={{ width: '100%', marginTop: 8 }} onClick={() => { onClose?.(); window.dispatchEvent(new CustomEvent('bsk-go-market', { detail: 'scales' })); }}>{t('smk.sellLink')}</button>}   {/* SCALES-MKT */}
      {tab === 'top' && <TopTab />}   {/* CRUSHER-RATING */}
      <div className="cr-fine">
        <p>{t('crusher.burnNote', { a: cr(st?.crusher?.floor ?? CR_CFG.active.floor), b: cr(CR_CFG.nominalPerEgg), m: cr(CR_CFG.active.floor) })}</p>
        <p>{t('crusher.noTrade', { n: CR_CFG.assemble.totalCost })}</p>
        <p className="cr-soon">{st?.sw1212?.on ? t('sw.taxiNow') : t('crusher.soon')}</p>{/* PKG-1212 */}
      </div>
    </div>
  );
}

export default function Crusher({ player, onClose }) {
  const [open, setOpen] = useState(false);
  const hasBack = !!(tg?.BackButton && tg.isVersionAtLeast?.('6.1'));
  const close = useCallback(() => { setOpen(false); try { onClose?.(); } catch {} }, [onClose]);
  useEffect(() => {
    if (!open) return undefined;
    let swipesWere = null;
    try {
      if (tg && typeof tg.isVerticalSwipesEnabled === 'boolean') swipesWere = tg.isVerticalSwipesEnabled;
      tg?.disableVerticalSwipes?.();
    } catch {}
    const onBack = () => close();
    try { if (hasBack) { tg.BackButton.onClick(onBack); tg.BackButton.show(); } } catch {}
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      try { if (hasBack) { tg.BackButton.offClick(onBack); tg.BackButton.hide(); } } catch {}
      document.body.style.overflow = prevOverflow;
      try { if (swipesWere === true) tg?.enableVerticalSwipes?.(); } catch {}
    };
  }, [open, close, hasBack]);
  const g = Math.floor(player?.goldenEggs || 0), s = (Number(player?.crown) || 0).toFixed(2);   // COINS-2212
  return (
    <>
      <button type="button" className="share-bar eggs-bar crusher-bar" onClick={() => { crHaptic('light'); crAudioUnlock(); setOpen(true); }}>
        <Img className="share-bar__ic" srcs={[CR_ART.crusher, CR_ART.egg]} />
        <span className="share-bar__txt"><b>{t('crusher.title')} <Tip id="crusher_bar" /></b><small>{t('crusher.sub', { g: fmt(g), s })}</small></span>
        <span className="share-bar__go">{t('crusher.go')} ▶</span>
      </button>
      {open && createPortal(<CrusherScreen onClose={close} />, document.body)}
    </>
  );
}
