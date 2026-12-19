// TIPS (Олег 02.12.2026): «объяснялки» — маленькая кнопка «?» рядом с элементом,
// по нажатию окошко «что это и зачем». Тексты: tip.<id>.t (заголовок) и tip.<id>.b (текст, можно <b>).
// Места выбраны проходом критика по всей игре (/root/work/bsk-tips/critic.json).
import React, { useState } from 'react';
import { createPortal } from 'react-dom';
import { t, T } from './i18n.jsx';

export default function Tip({ id, vars, style }) {
  const [open, setOpen] = useState(false);
  const stop = (e) => { e.stopPropagation(); e.preventDefault(); };
  return (
    <>
      {/* span, а не button: «?» часто стоит внутри кнопок-полос (вложенная кнопка недопустима) */}
      <span role="button" tabIndex={0} className="tip-btn" style={style} aria-label={t(`tip.${id}.t`)}
        onClick={(e) => { stop(e); setOpen(true); }}>?</span>
      {open && createPortal(
        <div className="modal-overlay tip-overlay" onClick={(e) => { stop(e); setOpen(false); }}>
          <div className="modal tip-modal" onClick={e => e.stopPropagation()}>
            <div className="modal-head">
              <div className="modal-title">💡 {t(`tip.${id}.t`, vars)}</div>
              <button type="button" className="modal-x" onClick={() => setOpen(false)} aria-label={t('help.close')}>✕</button>
            </div>
            <div className="modal-body"><p><T k={`tip.${id}.b`} vars={vars} /></p></div>
            <button type="button" className="btn primary modal-cta" onClick={() => setOpen(false)}>{t('tip.ok')}</button>
          </div>
        </div>,
        document.body,
      )}
    </>
  );
}
