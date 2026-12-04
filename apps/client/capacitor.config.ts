import type { CapacitorConfig } from '@capacitor/cli';

const config: CapacitorConfig = {
  appId: 'com.lantern.app',
  appName: 'Lantern',
  webDir: 'dist',
  server: { androidScheme: 'http' },
};

export default config;
