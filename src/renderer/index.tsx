import React from 'react';
import { createRoot } from 'react-dom/client';
import '@fontsource-variable/inter';
import '@fontsource-variable/noto-sans-sc';
import { App } from './App';
import { AndroidTransferProvider } from './AndroidTransfer';
import './styles.css';

createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    {/* Phone transfer is wired on macOS; Windows waits for its WPD helper. */}
    <AndroidTransferProvider enabled={window.ttcut.platform === 'darwin'}>
      <App />
    </AndroidTransferProvider>
  </React.StrictMode>,
);
