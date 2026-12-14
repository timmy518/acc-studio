'use strict';
// Build the Windows installer preview with the .NET Framework compiler.
// No installer or MSI is invoked. Only the dialog and its translation table
// are linked. Reject language mistakes before a PNG reaches the docs tree.
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { execFileSync } = require('node:child_process');
const scan = require('./lang-scan');
const { icon } = require('../../desktop/artwork');
const { version } = require('../../desktop/release.json');
const root = path.resolve(__dirname, '../..');

module.exports = function captureSetup(lang, stage) {
  if (process.platform !== 'win32') throw Error('The native setup dialog requires Windows');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acc-setup-shots-'));
  try {
    fs.writeFileSync(path.join(dir,'studio.ico'), icon());
    fs.writeFileSync(path.join(dir,'Version.cs'), '[assembly: System.Reflection.AssemblyVersion("' + version + '.0")]\n');
    const compiler = path.join(process.env.SystemRoot, 'Microsoft.NET/Framework64/v4.0.30319/csc.exe');
    const options = { cwd: dir, windowsHide: true, timeout: 45000, encoding: 'utf8' };
    execFileSync(compiler, ['/nologo','/platform:x64','/codepage:65001','/utf8output','/target:exe',
      '/out:Preview.exe','/win32icon:studio.ico','/reference:System.Windows.Forms.dll,System.Drawing.dll,System.Web.Extensions.dll',
      '/resource:' + path.join(root,'web/i18n/en.json') + ',strings.json',
      'Version.cs',path.join(root,'desktop/setup/Dialog.cs'),path.join(__dirname,'SetupPreview.cs')], options);
    const data = JSON.parse(execFileSync(path.join(dir,'Preview.exe'), [lang,stage], options));
    if (data.texts.length < 12 || (lang === 'ko' && !data.texts.some(scan.hasHangul)))
      throw Error('The Windows dialog did not expose all visible labels');
    const hits = data.texts.filter(s => scan.hasHangul(s) && !scan.ALWAYS_ALLOWED.includes(s))
      .map(text => ({ text, at: 'Windows setup' }));
    const problems = scan.verdict(lang, { lang: data.lang, scanned: data.texts.length, hits });
    if (problems.length) throw Error(problems.join('\n'));
    return Buffer.from(data.png,'base64');
  } finally {
    if (path.dirname(dir) !== os.tmpdir() || !path.basename(dir).startsWith('acc-setup-shots-') ||
        fs.lstatSync(dir).isSymbolicLink()) throw Error('Unexpected preview directory');
    fs.rmSync(dir, { recursive: true, maxRetries: 10, retryDelay: 200 });
  }
};
