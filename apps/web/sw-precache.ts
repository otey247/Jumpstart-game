// The files the service worker keeps for offline use, worked out from a production build (vite.config.ts fills
// the list into src/sw.ts).

/** One entry of Vite's build manifest: a built file, and the styles and other files it brings. */
export interface ManifestChunk {
  file: string;
  css?: string[];
  assets?: string[];
}

/**
 * A compressed copy of a built file (app.js.br, app.js.gz). The server answers with one when a browser accepts it,
 * under the file's own address; nothing asks for a copy by name, so the service worker never keeps one.
 */
export const isCompressedCopy = (name: string): boolean => /\.(?:br|gz)$/i.test(name);

/**
 * The addresses the service worker keeps: the app shell ("/"), the web app manifest, every file in Vite's build
 * manifest (each page's chunk and the chunks they share, so any page opens offline after one visit), the fonts and
 * brand files among the build's own files, and the icons. Sorted, so the same build always gives the same list.
 */
export function precacheList(
  manifest: Readonly<Record<string, ManifestChunk>>,
  bundleNames: Iterable<string>,
  iconNames: Iterable<string>,
): string[] {
  const files = new Set<string>();
  for (const chunk of Object.values(manifest)) {
    files.add(chunk.file);
    for (const f of chunk.css ?? []) files.add(f);
    for (const f of chunk.assets ?? []) files.add(f);
  }
  for (const name of bundleNames) {
    if (/^(?:fonts|brand)\/[A-Za-z0-9._-]+\.(?:woff2|png|svg)$/.test(name)) files.add(name);
  }
  for (const name of iconNames) {
    if (/^[A-Za-z0-9._-]+\.(?:png|svg)$/.test(name)) files.add(`icons/${name}`);
  }
  const kept = [...files].filter((f) => !isCompressedCopy(f)).sort();
  return ["/", "/manifest.webmanifest", ...kept.map((f) => `/${f}`)];
}
