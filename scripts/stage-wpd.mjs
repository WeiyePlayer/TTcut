import path from 'node:path';
import { mkdir } from 'node:fs/promises';
import { compileWindows } from './windows-compiler.mjs';

if (process.platform !== 'win32') process.exit(0);
const root = path.resolve(import.meta.dirname, '..');
const dir = path.join(root, '.runtime/windows');
await mkdir(dir, { recursive: true });
compileWindows(dir, [path.join(root, 'windows/WPDHelper/main.cpp'), '/Fe:ttcut-wpd-helper.exe',
  '/Fo:' + path.join(root, '.runtime/ttcut-wpd-helper.obj'), '/link', 'PortableDeviceGuids.lib', 'ole32.lib', 'oleaut32.lib', 'propsys.lib']);
