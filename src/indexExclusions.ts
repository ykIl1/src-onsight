import defaults from '../engine/crates/si-core/src/exclusions.json';

const fontSource = new RegExp(defaults.generatedFontPattern, 'i');

function strings(value: unknown, fallback: string[]): string[] {
  if (!Array.isArray(value) || !value.every(item => typeof item === 'string')) { return fallback; }
  return value;
}

// Normalize once per folder. The native server receives literal values, never
// user-supplied regular expressions or a second interpretation of the globs.
export function indexExclusions(directories?: unknown, suffixes?: unknown, fonts?: unknown) {
  const names = new Set<string>(), paths = new Set<string>(), endings = new Set<string>();
  for (const item of strings(directories, defaults.directories)) {
    const rule = item.trim().replace(/\\/g, '/').toLowerCase();
    const anywhere = rule.startsWith('**/');
    const path = rule.replace(/^(?:\*\*|\.)\//, '').replace(/\/(?:\*\*)?$/, '');
    if (!path || /[*?:]/.test(path) || path.split('/').some(p => !p || p === '.' || p === '..')) { continue; }
    if (anywhere && path.includes('/')) { continue; }
    if (anywhere || !rule.includes('/')) { names.add(path); }
    else { paths.add(path); }
  }
  for (const item of strings(suffixes, defaults.fileSuffixes)) {
    const rule = item.trim().toLowerCase().replace(/^\*\*\//, '');
    const suffix = rule.replace(/^\*/, '');
    if (!suffix || suffix === '.' || /[\\/*?:]/.test(suffix)) { continue; }
    endings.add(/^[*._-]/.test(rule) ? suffix : '.' + suffix);
  }
  const generatedFonts = typeof fonts === 'boolean' ? fonts : defaults.generatedFonts;
  const options = { directories: [...names], paths: [...paths], fileSuffixes: [...endings], generatedFonts };
  function ignores(relative: string) {
    const parts = relative.replace(/\\/g, '/').toLowerCase().split('/');
    const file = parts.pop() ?? '';
    if (options.fileSuffixes.some(s => file.endsWith(s)) || (generatedFonts && fontSource.test(file))) { return true; }
    let prefix = '';
    for (const part of parts) {
      prefix = prefix ? `${prefix}/${part}` : part;
      if (names.has(part) || paths.has(prefix)) { return true; }
    }
    return false;
  }
  return { options, ignores };
}
