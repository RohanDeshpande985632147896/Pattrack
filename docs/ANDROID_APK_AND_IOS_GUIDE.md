# Pattrack — Standalone Android APK & iOS Build Guide

## 1. Configured EAS Build Profiles (`mobile/eas.json`)
Four profiles are configured in `mobile/eas.json`:
1. `development` — Internal development client APK / iOS Simulator build.
2. `preview` — Standalone internal installable **Android APK** (`buildType: "apk"`) with `EXPO_PUBLIC_API_URL`.
3. `production-apk` — Standalone signed release **Android APK** (`buildType: "apk"`) for direct pilot distribution without Metro or Expo Go.
4. `production` — Play Store **Android AAB** (`buildType: "app-bundle"`) and App Store iOS build.

## 2. Building Standalone Android APK via EAS Cloud (Recommended 3-Day Target)
1. Set your hosted backend HTTPS URL in `mobile/eas.json` -> `build.preview.env.EXPO_PUBLIC_API_URL` and `build.production-apk.env.EXPO_PUBLIC_API_URL`.
2. Authenticate with Expo:
   ```bash
   cd mobile
   npx eas login
   npx eas build:configure
   ```
3. Generate standalone installable APK (no Expo Go / QR / Metro required):
   ```bash
   npx eas build -p android --profile production-apk
   ```
   EAS will generate/manage your Android keystore and output a direct `.apk` download URL.

## 3. Local Android Gradle APK Build Option
When Android SDK (`ANDROID_HOME`) + Java JDK 17/21 + Android NDK are installed locally:
```bash
cd mobile
npx expo prebuild --platform android
cd android
.\gradlew assembleRelease
```
Output path when local Gradle succeeds: `mobile/android/app/build/outputs/apk/release/app-release.apk`.

## 4. iOS Preparation & Honest Verification Status
- `mobile/app.json` configures `ios.bundleIdentifier` (`com.pattrack.emergency`), `NSLocationWhenInUseUsageDescription`, `NSLocationAlwaysAndWhenInUseUsageDescription`, and `UIBackgroundModes` (`["location", "remote-notification"]`).
- **Remaining requirements for iPhone testing/release**: Active Apple Developer Program account, provisioning profile & distribution certificate (via `npx eas build -p ios --profile production` on EAS or Xcode on macOS), and physical iPhone device verification.
- Push notifications (`expo-notifications` + backend `/api/auth/push-token`) are prepared in code and must only be marked verified after real device notification delivery tests with FCM/APNs credentials configured.
