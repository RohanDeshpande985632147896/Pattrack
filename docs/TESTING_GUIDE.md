# PATTRACK: Comprehensive Testing & Execution Guide

## 1. Quick Verification & Running

### A. Backend Server
The backend is already running on port 5000:
- **Health Check**: `http://localhost:5000/api/health`
- **Start Backend manually** (if needed):
  ```bash
  cd d:\pattrack\backend
  node server.js
  ```
- **Re-initialize & Seed Database**:
  ```bash
  cd d:\pattrack\backend
  node scripts/initDatabase.js
  node scripts/seedDatabase.js
  ```

---

### B. Automated End-to-End Workflow Test
To run the automated test that verifies 1-tap SOS, atomic driver assignment, 409 Conflict race-condition prevention, and navigation status updates:
```bash
cd d:\pattrack\backend
node scripts/testEmergencyWorkflow.js
```

Expected output:
```
1. Testing Patient Login... Status: 200 (Rohan Sharma, O+)
2. Testing Driver 1 Login... Status: 200 (Vikram Singh, MH-01-AB-1008)
3. Testing Driver 2 Login... Status: 200 (Rajesh Kumar)
4. Patient presses 1-Tap SOS button... Status: 201 (Nearby drivers: 3)
5. Driver 1 accepts the emergency request... Status: 200
6. Concurrency Check: Driver 2 tries to accept the already-claimed request... Status: 409 Conflict (Expected)
7. Driver 1 updates status to "arrived"... Status: arrived
8. Driver 1 confirms patient "picked_up"... Status: picked_up
9. Fetching recommended emergency hospitals... Found 4 Level-1/Level-2 trauma hospitals
10. Driver selects hospital and completes emergency transport... Status: completed
11. Testing Driver Availability switch... Status switched to OFFLINE
✅ ALL WORKFLOW & CONCURRENCY TESTS PASSED FLAWLESSLY!
```

---

### C. Running the Mobile Application

The React Native application has been bundled and verified:
```bash
cd d:\pattrack\mobile
npx expo start
```
- Press `a` to open in Android Emulator / Device.
- Press `w` to open in Web browser.

---

## 2. Pre-Seeded Test Credentials

| Role | Email / Phone | Password | Key Data |
| :--- | :--- | :--- | :--- |
| **Patient** | `patient@pattrack.com` / `9876500000` | `password123` | Name: Rohan Sharma, Blood Group: O+, Asthma/Hypertension, Fallback Address |
| **Driver 1** | `driver1@pattrack.com` / `9876500001` | `password123` | Pilot: Vikram Singh, Ambulance: MH-01-AB-1008 (ALS) |
| **Driver 2** | `driver2@pattrack.com` / `9876500002` | `password123` | Pilot: Rajesh Kumar, Ambulance: MH-02-CD-2009 (BLS) |
| **Driver 3** | `driver3@pattrack.com` / `9876500003` | `password123` | Pilot: Amit Shinde, Ambulance: MH-03-EF-3010 (Neonatal) |

*Tip: The Login Screen provides one-tap demo buttons (`👤 Patient Demo` and `🚑 Driver Demo`) for immediate testing.*

---

## 3. Manual Testing Guide

### Scenario 1: One-Tap Patient SOS
1. Log in as Patient (or click `👤 Patient Demo`).
2. The Dashboard displays:
   - Live GPS acquisition badge with coordinates.
   - Patient Medical Summary (Blood Group O+, Allergies).
   - Saved Address Fallback.
   - Family Emergency Contacts with direct 1-tap call buttons.
3. Tap the giant red **SOS** button.
4. Confirm the prompt:
   - Application captures real-time high-accuracy GPS coordinates.
   - Status changes to **Locating nearby ambulances (4-5 km)...**.
   - No data entry required!

### Scenario 2: Driver Acceptance & Google Maps Navigation
1. In another session, log in as Driver 1 (`driver1@pattrack.com`).
2. Toggle the **Online** switch.
3. When the Patient triggers SOS, Driver 1 receives the **Rapido-style Incoming Emergency Alert**:
   - Patient Name, Blood Group, Medical Alert, and Distance in km.
4. Driver taps **ACCEPT EMERGENCY**:
   - Backend atomically locks the request.
   - Patient screen immediately updates to show assigned driver, ambulance plate, and live telemetry.
   - Driver navigation screen opens.
5. Driver taps **START GOOGLE MAPS NAVIGATION**:
   - Opens turn-by-turn driving route directly to the patient's GPS coordinates.
6. Driver taps **I HAVE ARRIVED** → Patient is notified.
7. Driver taps **CONFIRM PATIENT ONBOARD** → Opens Hospital Selection.

### Scenario 3: Hospital Selection & Trip Completion
1. The driver sees a ranked list of nearby hospitals with Level 1/2 trauma badges and ICU/Cardiac availability.
2. Select target hospital (e.g. Apollo Emergency & Trauma Center).
3. Tap **NAVIGATE TO HOSPITAL (GOOGLE MAPS)**.
4. Tap **ARRIVED AT HOSPITAL – COMPLETE EMERGENCY TRIP**.
5. Trip is saved to history and driver is freed for new dispatches.

### Scenario 4: Concurrency Safety Test (Section 8)
1. Trigger an SOS from the Patient module.
2. Open Driver 1 and Driver 2 simultaneously.
3. Driver 1 accepts the request.
4. When Driver 2 attempts to accept, the backend returns **HTTP 409 Conflict: Request already accepted by another ambulance driver**, and Driver 2's alert modal is dismissed.

### Scenario 5: Offline Reliability (Section 11)
1. Turn off device Wi-Fi/cellular.
2. Press SOS.
3. The app detects offline mode, logs the pending SOS in the local **SQLite database**, informs the patient clearly, and immediately presents the **Call 108 Ambulance** and family emergency contact buttons.
