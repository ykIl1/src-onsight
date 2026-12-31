// Source Onsight adaptation of prvlI (MIT). See licenses/prvlI.txt.
import type { SourceLocation } from './protocol';
import type { Location } from './projectIndex';
import type { LocationLink } from 'vscode-languageclient/node';

/** Settings used to filter or bound both Norn and clangd relation queries. */
export const RELATION_QUERY_SETTINGS = ['maxReferences', 'maxRelationNodes', 'excludeMacros', 'excludedSymbols'] as const;

// Normalize both LSP definition shapes before a location can enter a
// transient overlay or be returned to VS Code as a navigation result.
export function asSymbolLocation(value:unknown): Location | undefined {
  if (!value || typeof value!=='object') { return; }
  const item=value as Location|LocationLink;
  const loc='targetUri' in item ? {uri:item.targetUri,range:item.targetSelectionRange} : item;
  const start=loc.range?.start,end=loc.range?.end;
  if (typeof loc.uri!=='string' || !loc.uri || !start || !end || start.line!==end.line ||
      end.character<=start.character || ![start.line,start.character,end.character].every(n=>Number.isSafeInteger(n) && n>=0)) { return; }
  return loc;
}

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

