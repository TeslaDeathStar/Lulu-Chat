import { createRoot } from 'react-dom/client';
import App from './App.tsx';
import './index.css';
import { initAppearanceOnBoot } from './lib/theme';
import {bindMobileViewport} from './lib/mobileViewport';

initAppearanceOnBoot();
bindMobileViewport();

createRoot(document.getElementById('root')!).render(<App />);
