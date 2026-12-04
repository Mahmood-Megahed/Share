import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { LanternStorage } from './android-plugins';
import { LanternShare, LanternNativeUi } from './android-native-plugins';
import { createAndroidHistoryAdapter } from './android-history';
import { currentPlatform } from './platform';
import { ClientRuntime } from './runtime';
import './styles.css';

const runtime = new ClientRuntime();
const platformAdapter = createAndroidHistoryAdapter();
const androidBridge = currentPlatform() === 'android'
  ? { share: LanternShare, storage: LanternStorage, ui: LanternNativeUi }
  : undefined;
createRoot(document.getElementById('root')!).render(
  <StrictMode><App runtime={runtime} {...(platformAdapter ? { platformAdapter } : {})} {...(androidBridge ? { androidBridge } : {})} /></StrictMode>
);
