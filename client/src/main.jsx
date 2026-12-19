import './polyfills.js'; // MUST stay first — defines Buffer/process/global.
import React from 'react';
import { createRoot } from 'react-dom/client';
import { TonConnectUIProvider } from '@tonconnect/ui-react';
import App from './App.jsx';
import './styles.css';

const tg = window.Telegram?.WebApp;
if (tg) { try { tg.ready(); tg.expand(); } catch {} }

// iPad only (Дрон 2026-09-28, iPad Pro 11 M4): open the Mini App in true
// Telegram fullscreen. iPadOS 13+ reports as "Macintosh" + touch, so check both.
const isIPad = /iPad/.test(navigator.userAgent)
  || (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1);
if (tg && isIPad && typeof tg.requestFullscreen === 'function' && tg.isVersionAtLeast?.('8.0')) {
  try {
    document.documentElement.classList.add('ipad-fs');
    tg.requestFullscreen();
    try { tg.disableVerticalSwipes?.(); } catch {}
  } catch {}
}

const MANIFEST_URL = `${window.location.origin}/tonconnect-manifest.json`;

// Last-resort error screen: a render crash in Telegram WebView otherwise shows
// a pure black screen with no way to see what happened.
class ErrorBoundary extends React.Component {
  constructor(props) { super(props); this.state = { error: null }; }
  static getDerivedStateFromError(error) { return { error }; }
  render() {
    if (this.state.error) {
      return (
        <div style={{ padding: 24, color: '#fff', fontFamily: 'monospace', fontSize: 12 }}>
          <div style={{ fontSize: 16, marginBottom: 12 }}>⚠️ Something went wrong</div>
          <div style={{ whiteSpace: 'pre-wrap', opacity: .8 }}>{String(this.state.error?.message || this.state.error)}</div>
          <button style={{ marginTop: 16, padding: '10px 18px' }} onClick={() => window.location.reload()}>Reload</button>
        </div>
      );
    }
    return this.props.children;
  }
}

createRoot(document.getElementById('root')).render(
  <React.StrictMode>
    <ErrorBoundary>
      <TonConnectUIProvider manifestUrl={MANIFEST_URL} actionsConfiguration={{ twaReturnUrl: 'https://t.me/BasiliskCrownvilleBot', returnStrategy: 'back' }}>
        <App />
      </TonConnectUIProvider>
    </ErrorBoundary>
  </React.StrictMode>
);
