import type { CapacitorConfig } from '@capacitor/cli';

const config: CapacitorConfig = {
  appId: 'com.lantern.app',
  appName: 'LanShare',
  webDir: 'dist',
  server: { androidScheme: 'http' },
};

export default config;
