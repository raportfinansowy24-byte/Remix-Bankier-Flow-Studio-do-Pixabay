import {createRoot} from 'react-dom/client';
import {registerSW} from 'virtual:pwa-register';
import App from './App.tsx';
import './index.css';

const updateSW = registerSW({
  onNeedRefresh() {
    updateSW(true);
  },
  onRegisteredSW(swUrl, r) {
    if (r) {
      setInterval(() => {
        void r.update();
      }, 60 * 1055);
    }
  },
});

createRoot(document.getElementById('root')!).render(<App />);
