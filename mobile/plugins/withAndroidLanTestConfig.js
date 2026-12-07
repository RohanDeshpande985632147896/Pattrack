const fs = require('fs');
const path = require('path');
const { withAppBuildGradle, withDangerousMod } = require('expo/config-plugins');

const LAN_HOST = (process.env.EXPO_PUBLIC_LAN_HOST || '192.168.10.9').trim();

const RELEASE_MANIFEST = `<manifest xmlns:android="http://schemas.android.com/apk/res/android">
  <application
      android:usesCleartextTraffic="false"
      android:networkSecurityConfig="@xml/network_security_config" />
</manifest>
`;

const RELEASE_NSC = `<?xml version="1.0" encoding="utf-8"?>
<network-security-config>
  <!-- Strict HTTPS-only policy for all production release builds -->
  <base-config cleartextTrafficPermitted="false" />
</network-security-config>
`;

const LAN_MANIFEST = `<manifest xmlns:android="http://schemas.android.com/apk/res/android">
  <application android:networkSecurityConfig="@xml/network_security_config" />
</manifest>
`;

const LAN_NSC = `<?xml version="1.0" encoding="utf-8"?>
<network-security-config>
  <!-- Keep external internet connections HTTPS-only even in LAN-testing builds -->
  <base-config cleartextTrafficPermitted="false" />
  <!-- Permit HTTP only for local LAN backend and Android emulator loopback -->
  <domain-config cleartextTrafficPermitted="true">
    <domain includeSubdomains="false">${LAN_HOST}</domain>
    <domain includeSubdomains="false">10.0.2.2</domain>
    <domain includeSubdomains="false">localhost</domain>
    <domain includeSubdomains="false">127.0.0.1</domain>
  </domain-config>
</network-security-config>
`;

function ensureFile(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf8');
}

module.exports = function withAndroidLanTestConfig(config) {
  config = withAppBuildGradle(config, (mod) => {
    if (!mod.modResults.contents.includes('lanTest {')) {
      mod.modResults.contents = mod.modResults.contents.replace(
        /(\s*crunchPngs\s+enablePngCrunchInRelease\.toBoolean\(\)\s*\})/,
        `$1\n        lanTest {\n            initWith release\n            matchingFallbacks = ['release']\n            signingConfig signingConfigs.debug\n        }`
      );
    }
    return mod;
  });

  config = withDangerousMod(config, [
    'android',
    async (mod) => {
      const appSrc = path.join(mod.modRequest.platformProjectRoot, 'app', 'src');
      ensureFile(path.join(appSrc, 'release', 'AndroidManifest.xml'), RELEASE_MANIFEST);
      ensureFile(path.join(appSrc, 'release', 'res', 'xml', 'network_security_config.xml'), RELEASE_NSC);
      ensureFile(path.join(appSrc, 'lanTest', 'AndroidManifest.xml'), LAN_MANIFEST);
      ensureFile(path.join(appSrc, 'lanTest', 'res', 'xml', 'network_security_config.xml'), LAN_NSC);
      return mod;
    },
  ]);

  return config;
};
