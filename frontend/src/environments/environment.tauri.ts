/**
 * Environment for the packaged Tauri desktop app (`npm run app:build` /
 * `tauri dev` — see the "tauri" configuration in angular.json).
 *
 * The desktop app is fully self-contained: IPTV/EPG, radio, podcasts, RSS and
 * the OTA tuner pipeline are all served by the Rust shell (bundled catalogs,
 * the local guide store and the LAN gateway). There is no central API — the
 * old thedorey.com/api catalog service and the thedoreyclient DVR jar are both
 * retired.
 */
export const environment = {
  production: true,
  translation: {
    myMemoryDeveloperEmail: 'maintainer@example.com',
  },
  debug: {
    translationLogs: false,
  },
  youtubeApiKey: '',
};
