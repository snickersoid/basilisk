// Browser polyfills for node-style globals that @ton/core (lazy-loaded for
// TonConnect deposits) expects. MUST be imported before anything else so the
// globals exist by the time any other module evaluates.
import { Buffer } from 'buffer';

if (typeof globalThis.global === 'undefined') globalThis.global = globalThis;
if (!globalThis.Buffer) globalThis.Buffer = Buffer;
if (!globalThis.process) globalThis.process = { env: {} };
