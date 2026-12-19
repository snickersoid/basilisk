// ADX 26.11: подсказка цены в форме объявления и строка отчёта в «Моих объявлениях».
import React, { useEffect, useState } from 'react';
import { api } from './api.js';
import { LANG } from './i18n.jsx';

const TX = {
  ru: { near: 'Похожие по цене набирались на {p}%', per: ', за сутки ≈ {n}', good: 'Хорошо набираются при цене около {v}', use: 'Поставить', done: 'Выполнили: {n}', stayed: 'остались подписаны: {s}, ушли: {l}' },
  en: { near: 'Similarly priced ads filled {p}%', per: ', about {n} in 24h', good: 'Ads fill well at about {v}', use: 'Use', done: 'Completed: {n}', stayed: 'still subscribed: {s}, left: {l}' },
  es: { near: 'Anuncios de precio similar se completaron al {p}%', per: ', unos {n} en 24 h', good: 'Se completan bien a unos {v}', use: 'Usar', done: 'Completados: {n}', stayed: 'siguen suscritos: {s}, se fueron: {l}' },
  zh: { near: '价格相近的任务完成度 {p}%', per: '，24小时约 {n} 次', good: '价格约 {v} 时完成情况好', use: '采用', done: '已完成：{n}', stayed: '仍订阅：{s}，已退出：{l}' },
  fr: { near: 'Les annonces à prix proche ont été remplies à {p} %', per: ', environ {n} en 24 h', good: 'Bon remplissage vers {v}', use: 'Choisir', done: 'Réalisées : {n}', stayed: 'toujours abonnés : {s}, partis : {l}' },
  de: { near: 'Ähnlich bepreiste Anzeigen wurden zu {p}% erfüllt', per: ', etwa {n} in 24 Std.', good: 'Gute Erfüllung bei etwa {v}', use: 'Übernehmen', done: 'Erledigt: {n}', stayed: 'noch abonniert: {s}, gegangen: {l}' },
  ko: { near: '비슷한 가격의 광고 달성률 {p}%', per: ', 24시간에 약 {n}건', good: '약 {v}에서 잘 채워집니다', use: '적용', done: '완료: {n}', stayed: '구독 유지: {s}, 이탈: {l}' },
  ar: { near: 'الإعلانات بسعر مشابه اكتملت بنسبة {p}%', per: '، نحو {n} خلال 24 ساعة', good: 'يكتمل جيدًا بسعر نحو {v}', use: 'استخدم', done: 'المنفذون: {n}', stayed: 'ما زالوا مشتركين: {s}، غادروا: {l}' },
};
const tx = (k, v = {}) => Object.entries(v).reduce((s, [a, b]) => s.replace('{' + a + '}', b), (TX[LANG] || TX.en)[k]);

export function PriceHint({ type, currency, price, sym, onUse }) {
  const [h, setH] = useState(null);
  useEffect(() => {
    let alive = true;
    const id = setTimeout(() => {
      api.priceHint(type, currency, price).then((r) => { if (alive) setH(r); }).catch(() => { if (alive) setH(null); });
    }, 500);
    return () => { alive = false; clearTimeout(id); };
  }, [type, currency, price]);
  if (!h || (!h.near && !h.goodPrice)) return null;
  return (
    <div className="muted" style={{ fontSize: 11, margin: '2px 0 6px' }}>
      {h.near && <div>{tx('near', { p: h.near.fillPct })}{h.near.per24h != null ? tx('per', { n: h.near.per24h }) : ''}</div>}
      {h.goodPrice != null && (
        <div>
          {tx('good', { v: h.goodPrice })}{sym}{' '}
          <button type="button" className="btn small ghost" onClick={() => onUse(String(h.goodPrice))}>{tx('use')}</button>
        </div>
      )}
    </div>
  );
}

export function AdReport({ report }) {
  if (!report || !report.done) return null;
  return (
    <div style={{ fontSize: 11, opacity: 0.8 }}>
      {tx('done', { n: report.done })}
      {report.stayed != null ? ' · ' + tx('stayed', { s: report.stayed, l: report.left }) : ''}
    </div>
  );
}
