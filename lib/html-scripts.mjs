// Finds local module and classic scripts referenced by HTML pages.
import { posix } from 'node:path';

/**
 * The local scripts of HTML pages, such as the `index.html` module script that starts a Vite renderer. A `/` path starts at
 * the folder of the page (the Vite root), then at the repository root. Commented tags and URLs with a scheme are skipped.
 */
export function htmlScripts(texts, known) {
  const entries = [];
  for (const [path, text] of texts) if (/\.html?$/.test(path)) {
    for (const match of text.replace(/<!--[\s\S]*?-->/g, '').matchAll(/<script\b[^>]*?\bsrc\s*=\s*["']([^"'?#]+)/gi)) {
      const src = match[1].trim();
      if (!src || /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(src)) continue;
      const local = src.replace(/^\/+/, ''), candidates = [posix.join(posix.dirname(path), local), ...(src.startsWith('/') ? [posix.normalize(local)] : [])];
      const found = candidates.find((candidate) => known.has(candidate));
      if (found) entries.push({ path: found, via: path, reason: 'html-script' });
    }
  }
  return entries;
}
