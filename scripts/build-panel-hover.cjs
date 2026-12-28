// The Windows extension runs this helper out of process: UI Automation calls
// can block, and the extension host must remain responsive.
if (process.platform === 'win32') {
  const {execFileSync} = require('node:child_process');
  const {mkdirSync} = require('node:fs');
  const {join} = require('node:path');
  const framework = join(process.env.SystemRoot, 'Microsoft.NET', 'Framework64', 'v4.0.30319');
  mkdirSync('bin', {recursive:true});
  execFileSync(join(framework,'csc.exe'), [
    '/nologo', '/optimize+', '/platform:x64', '/out:' + join('bin', 'panel-hover.exe'),
    ...['WindowsBase', 'UIAutomationClient', 'UIAutomationTypes'].map(name =>
      '/reference:' + join(framework, 'WPF', name + '.dll')),
    join('src', 'PanelHover.cs'),
  ], {stdio:'inherit',windowsHide:true});
}
