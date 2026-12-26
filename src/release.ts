import {createHash} from 'node:crypto';
import {get} from 'node:https';
import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fromBufferPromise} from 'yauzl';
import {gt, satisfies, valid} from 'semver';

const assetNames = (version: string) => [
  `source-onsight-win32-x64-${version}.vsix`,
  'source-onsight-win32-x64.vsix', // Releases created before versioned filenames.
];
const hosts = new Set(['api.github.com', 'github.com', 'release-assets.githubusercontent.com', 'objects.githubusercontent.com']);
const mb = 1024 * 1024;
export type Download = (url: string, limit: number, signal: AbortSignal) => Promise<Buffer>;

export function repository(input: string): string {
  const repo = input.trim().replace(/^https:\/\/github\.com\//i, '').replace(/\/$/, '').replace(/\.git$/i, '');
  if (!/^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9_.-]{1,100}$/.test(repo) || /\/\.{1,2}$/.test(repo)) {
    throw new Error('请输入 GitHub 公共仓库地址，例如 owner/source-onsight。');
  }
  return repo;
}

export function checkURL(url: URL) {
  if (url.protocol !== 'https:' || !hosts.has(url.hostname) || url.port || url.username || url.password) {
    throw new Error('更新链接不是受支持的 GitHub HTTPS 地址。');
  }
}

// Limit the full request, including redirects. Never send a user token or VS Code credentials.
export const download: Download = async (address, limit, signal) => {
  let url = new URL(address);
  for (let redirects = 0; redirects <= 5; redirects++) {
    checkURL(url);
    const response = await new Promise<import('node:http').IncomingMessage>((resolve, reject) => {
      const req = get(url, {signal, headers:{'User-Agent':'source-onsight-updater', Accept:'*/*'}}, resolve);
      req.on('error', reject);
      req.setTimeout(20000, () => req.destroy(new Error('GitHub 连接超时。')));
    });
    const code = response.statusCode ?? 0;
    if ([301,302,303,307,308].includes(code) && response.headers.location) {
      response.destroy();
      url = new URL(response.headers.location, url);
      continue;
    }
    if (code !== 200) {
      response.destroy();
      throw new Error(code === 404 ? '没有找到公开的稳定版或对应附件，请检查仓库地址。' :
        'GitHub 返回 HTTP ' + code + '。请检查网络或稍后再试。');
    }
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of response) {
      size += chunk.length;
      if (size > limit) { throw new Error('更新文件超过大小限制。'); }
      chunks.push(chunk);
    }
    if (!response.complete) { throw new Error('下载不完整。'); }
    return Buffer.concat(chunks, size);
  }
  throw new Error('GitHub 重定向次数过多。');
};

export interface Update {
  repo: string;
  version: string;
  page: string;
  asset: string;
  digest?: string;
}
interface Asset {name: string; digest?: string | null}
export async function latest(source: string, installed: string, signal: AbortSignal, read: Download = download): Promise<Update | undefined> {
  const repo = repository(source);
  const response = await read('https://api.github.com/repos/' + repo + '/releases/latest', 2 * mb, signal);
  const release = JSON.parse(response.toString('utf8'));
  const tag = release?.tag_name;
  if (release?.draft || release?.prerelease || typeof tag !== 'string' || !/^[vV]?\d+\.\d+\.\d+$/.test(tag)) {
    throw new Error('GitHub 最新发布不是受支持的稳定版。');
  }
  const version = valid(tag.replace(/^[vV]/, ''));
  if (!version) { throw new Error('无法识别版本号。'); }
  if (!gt(version, installed)) { return; }
  const assets: Asset[] = Array.isArray(release.assets) ? release.assets : [];
  const names = new Map(assets.map(asset => [asset.name, asset]));
  const filename = assetNames(version).find(name => names.has(name) && names.has(name + '.sha256'));
  if (!filename) {
    throw new Error('发布页缺少 Windows x64 安装包或 SHA-256 校验文件。');
  }
  // Derive URLs from the trusted source and validated tag, never from release notes.
  const base = 'https://github.com/' + repo + '/releases/';
  return {repo, version, page:base+'tag/'+tag, asset:base+'download/'+tag+'/'+filename,
    digest:names.get(filename)?.digest ?? undefined};
}

export async function verify(bytes: Buffer, checksum: string, update: Update, extensionId: string, editorVersion: string) {
  const match = /^([0-9a-f]{64})[ \t]+\*?(\S+)$/i.exec(checksum.trim());
  const digest = createHash('sha256').update(bytes).digest('hex');
  if (!match || !assetNames(update.version).includes(match[2]) || !update.asset.endsWith('/' + match[2]) ||
      digest !== match[1].toLowerCase() ||
      (update.digest !== undefined && update.digest !== 'sha256:' + digest)) {
    throw new Error('SHA-256 校验失败，已取消安装。');
  }
  const zip = await fromBufferPromise(bytes, {lazyEntries:true,strictFileNames:true});
  const entries = new Set<string>();
  const manifests = new Map<string,string>();
  try {
    let total = 0;
    for await (const entry of zip.eachEntry()) {
      const name = entry.fileName.toLowerCase();
      total += entry.uncompressedSize;
      if (entries.has(name) || entries.size >= 500 || total > 256*mb || entry.isEncrypted() ||
          name.includes(':') || name.split('/').some(p => p.endsWith('.') || p.endsWith(' '))) {
        throw new Error('VSIX 目录异常。');
      }
      entries.add(name);
      if (name !== 'extension/package.json' && name !== 'extension.vsixmanifest') { continue; }
      if (entry.uncompressedSize > mb) { throw new Error('VSIX 清单过大。'); }
      const stream = await zip.openReadStreamPromise(entry);
      const chunks: Buffer[] = [];
      for await (const data of stream) { chunks.push(data); }
      manifests.set(name, Buffer.concat(chunks).toString('utf8'));
    }
  } finally { zip.close(); }
  const pkg = JSON.parse(manifests.get('extension/package.json') ?? '{}');
  const identity = manifests.get('extension.vsixmanifest')?.match(/<Identity\b[^>]*>/)?.[0] ?? '';
  const attr = (key:string) => new RegExp('\\s' + key + '="([^"]*)"').exec(identity)?.[1];
  if (pkg.publisher + '.' + pkg.name !== extensionId || pkg.version !== update.version ||
      attr('Id') !== pkg.name || attr('Publisher') !== pkg.publisher || attr('Version') !== pkg.version ||
      attr('TargetPlatform') !== 'win32-x64' || !entries.has('extension/bin/source-onsight-engine.exe') ||
      !entries.has('extension/dist/extension.js')) {
    throw new Error('安装包身份、版本、平台或组件不匹配。');
  }
  if (!satisfies(editorVersion, pkg.engines?.vscode ?? 'invalid', {includePrerelease:true})) {
    throw new Error('当前 VS Code 版本不符合新版插件要求。');
  }
}

export async function installUpdate(update: Update, id: string, editor: string, signal: AbortSignal,
    install: (path: string) => PromiseLike<unknown>, read: Download = download) {
  const checksum = await read(update.asset+'.sha256', 4096, signal);
  const bytes = await read(update.asset, 64*mb, signal);
  await verify(bytes, checksum.toString('utf8'), update, id, editor);
  signal.throwIfAborted();
  const dir = await mkdtemp(join(tmpdir(), 'source-onsight-update-'));
  const file = join(dir, 'update.vsix');
  try {
    await writeFile(file, bytes, {flag:'wx', mode:0o600, signal});
    signal.throwIfAborted();
    await install(file);
  } finally {
    await rm(dir, {recursive:true,force:true,maxRetries:3}).catch(() => undefined);
  }
}
