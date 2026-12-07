# Pattrack — Required External Credentials & API Setup

Pattrack is designed cleanly with interchangeable provider adapters so **zero secret keys are embedded in mobile source code** and **no fake external API results are ever fabricated**.

| Credential / Account | Environment Variable / Location | Required For | Fallback Behavior When Missing |
| --- | --- | --- | --- |
| **Google Maps Platform Server Key** | `backend/.env` -> `GOOGLE_MAPS_API_KEY` | Traffic-aware Google Directions (`departure_time=now`), Google Distance Matrix road sorting, and Google Places Nearby hospital discovery | Uses OpenStreetMap (OSRM routing + Overpass API) when reachable (`ENABLE_OSM_FALLBACK=true`), otherwise local verified DB hospitals & honest `road_routing_unavailable` / Haversine reference without fabricated ETA |
| **Supabase PostgreSQL + PostGIS Credentials** | `backend/.env` (`DATABASE_URL`, `DIRECT_DATABASE_URL`, `TEST_DATABASE_URL`) | Authoritative cloud PostgreSQL + PostGIS database (`dviujztsicnrvsjurxgg` in `ap-south-1` Mumbai) + isolated local `pattrack_pg_test` | Legacy MySQL `pattrack_db` left untouched as offline archive |
| **Supabase Storage Service Role (Backend-Only)** | `backend/.env` (`SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, `STORAGE_PROVIDER=supabase`) | Private document storage across `patient-documents`, `driver-documents`, `rto-documents`, `platform-admin-records` with short-lived signed URLs (`<= 300s`) | Local private test vault ONLY when running isolated offline unit/integration suites (`STORAGE_PROVIDER=local`) |
| **JWT Signing Secrets** | `backend/.env` (`JWT_SECRET`, `REFRESH_SECRET`) | Access token (`15m`) + rotating refresh token (`30d`) security in production | Development defaults exist; **MUST replace** with unique distinct 64-byte random strings before production |
| **Hosted HTTPS Backend URL** | `mobile/eas.json` (`EXPO_PUBLIC_API_URL`) & `rto-portal/.env` (`VITE_API_BASE_URL`, `VITE_SOCKET_BASE_URL`) | Standalone Play Store AAB/APK and hosted RTO portal connecting over public HTTPS | `lanTest` APK variant preserves physical LAN testing when configured |
| **Android Release Upload Keystore** | `mobile/android/keystore.properties` (gitignored) + `.signing/pattrack-upload.jks` or `PATTRACK_UPLOAD_*` env vars | Signing Play Store `.aab` (`bundleRelease`) and standalone `.apk` (`assembleRelease`) | Never committed to Git; `lanTest` uses `debug.keystore` only for local testing |
| **Apple Developer Program (`$99/yr`)** | App Store Connect + EAS iOS credentials | Building & testing `.ipa` on physical iPhones and App Store distribution | Configuration prepared in `mobile/app.json` and `mobile/eas.json`; requires macOS/Xcode or EAS cloud build + physical iPhone verification |

## Minimum Google Cloud Restrictions for `GOOGLE_MAPS_API_KEY`
1. Enable **Directions API** (or Routes API), **Distance Matrix API**, and **Places API**.
2. Restrict the key by **Server IP Address** (`IP addresses`), **never** expose it inside `mobile/src/`.
