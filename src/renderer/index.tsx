import React from 'react';
import { createRoot } from 'react-dom/client';
import '@fontsource-variable/inter';
import '@fontsource-variable/noto-sans-sc';
import { App } from './App';
import { AndroidTransferProvider } from './AndroidTransfer';
import './styles.css';

import { serveScoreboardRenders } from './scoreboard-renderer-page';

if (window.location.hash === '#scoreboard-renderer') serveScoreboardRenders();
else createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <AndroidTransferProvider enabled={window.ttcut.platform === 'darwin' || window.ttcut.platform === 'win32'}>
      <App />
    </AndroidTransferProvider>
  </React.StrictMode>,
);
