// Words that would reveal where the person recording is: their country, city,
// currency, and so on. Kept out of git: list them one per line in
// tools/demo/private-words.txt (ignored), or comma-separated in GH_DEMO_PRIVATE.
// Recorders refuse to write a GIF when one of them, or an IP address, is visible.
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const FILE = join(dirname(fileURLToPath(import.meta.url)), 'private-words.txt');
const IPV4 = String.raw`\b(?!127\.)(?:\d{1,3}\.){3}\d{1,3}\b`;

export function privateWords() {
  const fromFile = existsSync(FILE) ? readFileSync(FILE, 'utf8').split('\n') : [];
  const fromEnv = (process.env.GH_DEMO_PRIVATE || '').split(',');
  return [...fromFile, ...fromEnv].map((w) => w.trim()).filter((w) => w && !w.startsWith('#'));
}

// One case-insensitive pattern: the private words (as whole words where possible) or an IPv4 address.
export function leakPattern() {
  const escape = (w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const words = privateWords().map((w) => (/^\w+$/.test(w) ? `\\b${escape(w)}\\b` : escape(w)));
  return new RegExp([...words, IPV4].join('|'), 'i');
}
