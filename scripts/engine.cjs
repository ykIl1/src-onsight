// Build the bundled, single Norn backend without installing a global server.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { execFileSync } = require('node:child_process');
const root = path.resolve(__dirname,'..');
const cwd = path.join(root,'engine');
if (process.platform !== 'win32' || process.arch !== 'x64') {
  throw new Error('This package builds for Windows x64. Use a Windows x64 build host.');
}
const env = {...process.env};
const stable=path.join(env.RUSTUP_HOME || path.join(os.homedir(),'.rustup'),'toolchains','stable-x86_64-pc-windows-msvc','bin');
if (fs.existsSync(path.join(stable,'cargo.exe'))) { env.PATH=stable+path.delimiter+process.env.PATH; }
const opts={cwd,env,windowsHide:true};
const build = { ...opts,stdio:'inherit'};
execFileSync('cargo',['build','--release','--locked','-p','si-cli'],build);
const info = JSON.parse(execFileSync('cargo',['metadata','--format-version','1','--locked','--no-deps'],opts));
fs.mkdirSync(path.join(root,'bin'),{recursive:true});
fs.copyFileSync(path.join(info.target_directory,'release','norn.exe'),path.join(root,'bin','source-onsight-engine.exe'));
execFileSync(process.execPath,[path.join(__dirname,'notices.cjs')],build);
