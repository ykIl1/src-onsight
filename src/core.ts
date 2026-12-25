// Source Onsight adaptation of prvlI (MIT). See licenses/prvlI.txt.
import type { SourceLocation } from './protocol';

/** Pure helpers kept free of the `vscode` module so they can be unit tested. */
export function getPathFromUri(uri: string): string {
  try {
    const parsed = new URL(uri);
    return decodeURIComponent(parsed.pathname).replace(/\//g, '\\');
  } catch {
    return uri;
  }
}

export function fileNameFromUri(uri: string): string {
  const path = getPathFromUri(uri).replace(/[\\/]+$/, '');
  const name = path.split(/[\\/]/).pop();
  return name && name.length > 0 ? name : uri;
}

export function normalizeUriForComparison(uri: string): string {
  try {
    const parsed = new URL(uri);
    let path = decodeURIComponent(parsed.pathname).replace(/\\/g, '/');
    let host = parsed.host;
    if (process.platform === 'win32') {
      path = path.toLowerCase();
      host = host.toLowerCase();
    }
    return `${parsed.protocol}//${host}${path}`;
  } catch {
    return uri;
  }
}

export function locationKey(location: SourceLocation): string {
  return [
    normalizeUriForComparison(location.uri),
    location.startLine,
    location.startCharacter,
    location.endLine,
    location.endCharacter,
  ].join(':');
}

export function locationsEqual(a: SourceLocation, b: SourceLocation): boolean {
  return locationKey(a) === locationKey(b);
}

