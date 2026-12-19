import React from 'react';

// Tier art (Midjourney renders, transparent PNGs in /public/art).
// ?v bump busts Telegram WebView's aggressive static cache after art updates.
const V = '5';
const TIER_IMG = [
  `/art/common.png?v=${V}`,
  `/art/silver.png?v=${V}`,
  `/art/gold.png?v=${V}`,
  `/art/platinum.png?v=${V}`,
];

// Drop-in art component. `tier` (0..3) picks the creature; `level` is kept for
// API compatibility (the tier label already shows I/II/III in the UI).
export default function Basilisk({ tier = 0, level = 1, className = '' }) {
  const src = TIER_IMG[tier] || TIER_IMG[0];
  return <img className={className} src={src} alt="basilisk" loading="lazy" draggable="false" />;
}
