import { execFileSync } from 'node:child_process';
import path from 'node:path';

export function compileWindows(cwd, args) {
  const vswhere = path.join(process.env['ProgramFiles(x86)'] ?? 'C:/Program Files (x86)', 'Microsoft Visual Studio/Installer/vswhere.exe');
  const vs = execFileSync(vswhere, ['-latest', '-products', '*', '-requires', 'Microsoft.VisualStudio.Component.VC.Tools.x86.x64', '-property', 'installationPath'], { encoding: 'utf8', windowsHide: true }).trim();
  if (!vs) throw new Error('Visual Studio C++ x64 Build Tools are required');
  const vcvars = path.join(vs, 'VC/Auxiliary/Build/vcvars64.bat');
  const envText = execFileSync(process.env.ComSpec ?? 'cmd.exe', ['/d', '/s', '/c', `""${vcvars}" >nul && set"`], { encoding: 'utf8', windowsHide: true, windowsVerbatimArguments: true });
  const env = { ...process.env };
  for (const line of envText.split(/\r?\n/)) { const index = line.indexOf('='); if (index > 0) env[line.slice(0, index)] = line.slice(index + 1); }
  const compiler = path.join(env.VCToolsInstallDir, 'bin/Hostx64/x64/cl.exe');
  execFileSync(compiler, ['/nologo', '/std:c++17', '/EHsc', '/O2', '/MT', '/utf-8', '/DUNICODE', '/D_UNICODE', ...args, '/DYNAMICBASE', '/NXCOMPAT'], { cwd, env, stdio: 'inherit', windowsHide: true });
}
