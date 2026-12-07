# PATTRACK: Emergency Ambulance & Patient Assistance Application
## Architecture & Technical Specification

### 1. Project Overview & Core Philosophy
Pattrack is an independent, mission-critical emergency ambulance service system designed with one foundational principle:
> **The patient must not have to enter any information during an emergency.**

With just **ONE tap on the SOS button**, the application:
1. Captures real-time device GPS coordinates with high accuracy (with saved permanent address fallback).
2. Transmits the emergency payload to the backend.
3. Automatically identifies eligible, verified, and available ambulance drivers within a 4–5 km initial radius.
4. Broadcasts real-time alerts to nearby drivers (Rapido-style request stream).
5. Ensures **atomic assignment** through database transactions (`SELECT ... FOR UPDATE`) so only the first accepting driver is assigned.
6. Streams live ambulance telemetry to the patient and launches turn-by-turn Google Maps navigation for the driver.
7. Guides the driver to the best-suited hospital based on distance, trauma tier (Level 1, Level 2), and ICU/Cardiac capabilities.

---

### 2. High-Level System Architecture

```mermaid
flowchart TD
    subgraph Mobile ["React Native Mobile App (Android-First)"]
        direction TB
        P_UI["Patient Module\n- 1-Tap SOS\n- Zero-Input GPS\n- Live Ambulance Radar\n- Offline SQLite Queue"]
        D_UI["Driver Module\n- Online/Offline Toggle\n- Incoming Dispatch Alert\n- Google Maps Turn-by-Turn\n- Hospital Matcher"]
        LOC["Location Services (expo-location)\nHigh-Accuracy GPS"]
        SQL["Offline SQLite DB (expo-sqlite)\nPatient Cache & Pending SOS Queue"]
        SOCK_C["Socket.IO Client\nReal-Time Telemetry"]
    end

    subgraph Backend ["Node.js / Express.js Backend Server (:5000)"]
        direction TB
        API["REST API Router\n(/api/auth, /api/emergency, /api/hospitals)"]
        SOCK_S["Socket.IO Server\nRoom Management & Dispatcher"]
        DISPATCH["Dispatch & Haversine Engine\n(Nearby Driver Discovery)"]
        ATOMIC["Atomic Assignment Lock\n(Transaction + FOR UPDATE)"]
        HOSP_ENGINE["Hospital Recommendation\n(Trauma + Distance Ranking)"]
    end

    subgraph DB ["MySQL Central Database (pattrack_db)"]
        direction TB
        USERS["users"]
        PATIENTS["patients"]
        CONTACTS["emergency_contacts"]
        MEDICAL["medical_records"]
        ADDR["patient_addresses"]
        DRIVERS["drivers"]
        AMB["ambulances"]
        REQ["emergency_requests"]
        DLOC["driver_locations"]
        LOCHIST["location_history"]
        HOSP["hospitals"]
        TRIP["trip_history"]
        NOTIF["notifications"]
        REQHIST["request_status_history"]
    end

    P_UI --> LOC
    P_UI --> SQL
    P_UI --> API
    P_UI --> SOCK_C
    D_UI --> LOC
    D_UI --> SOCK_C

    API --> DISPATCH
    API --> ATOMIC
    API --> HOSP_ENGINE

    SOCK_S <--> SOCK_C

    DISPATCH --> DB
    ATOMIC --> REQ
    HOSP_ENGINE --> HOSP
```

---

### 3. Database Schema (15 Normalized Tables)

1. **`users`**: Central authentication table (`id`, `email`, `phone`, `password_hash`, `role`, `fcm_token`, `is_active`, timestamps).
2. **`patients`**: Patient personal info (`id`, `user_id`, `full_name`, `dob`, `age`, `gender`, `blood_group`, `profile_photo`).
3. **`emergency_contacts`**: Multiple family contacts (`id`, `patient_id`, `full_name`, `relationship`, `phone_number`, `alt_phone_number`, `email`, `is_primary`).
4. **`medical_records`**: Medical details (`id`, `patient_id`, `blood_group`, `allergies`, `existing_conditions`, `current_medications`, `previous_surgeries`, `special_instructions`).
5. **`patient_addresses`**: Permanent fallback address (`id`, `patient_id`, `house_flat`, `street`, `area`, `city`, `state`, `pincode`, `latitude`, `longitude`, `is_permanent`).
6. **`drivers`**: Ambulance pilot details (`id`, `user_id`, `full_name`, `phone_number`, `driving_license_no`, `service_area`, `verification_status`, `is_online`, `current_latitude`, `current_longitude`).
7. **`ambulances`**: Ambulance equipment (`id`, `driver_id`, `registration_number`, `ambulance_type`, `identification_details`, `equipment_details`).
8. **`driver_documents`**: Driver credentials verification (`id`, `driver_id`, `document_type`, `document_url`, `verification_status`).
9. **`emergency_requests`**: Core SOS dispatch records (`id`, `request_code`, `patient_id`, `assigned_driver_id`, `status`, `pickup_latitude`, `pickup_longitude`, `pickup_address`, `accuracy_meters`, `search_radius_km`, `accepted_at`, `arrived_at`, `picked_up_at`, `completed_at`).
10. **`driver_locations`**: Latest coordinates & telemetry (`id`, `driver_id`, `latitude`, `longitude`, `heading`, `speed`, `accuracy`).
11. **`location_history`**: Tracking breadcrumbs during emergency response.
12. **`hospitals`**: Emergency hospitals (`id`, `name`, `address`, `latitude`, `longitude`, `contact_number`, `trauma_level`, `has_icu`, `has_cardiac`, `has_burn_unit`, `has_pediatric`).
13. **`trip_history`**: Completed ambulance runs (`id`, `emergency_request_id`, `patient_id`, `driver_id`, `hospital_id`, `pickup_time`, `arrival_time`, `destination_arrival_time`, `total_distance_km`, `status`, `notes`).
14. **`notifications`**: Push & in-app alerts (`id`, `user_id`, `title`, `body`, `notification_type`, `data_payload`, `is_read`).
15. **`request_status_history`**: Audit trail of every milestone status transition.

---

### 4. Emergency SOS & Atomic Assignment Sequence

```mermaid
sequenceDiagram
    autonumber
    actor Patient as Patient (Mobile)
    participant LocalDB as SQLite (Offline Queue)
    participant Backend as Node.js Backend API
    participant DB as MySQL (InnoDB)
    participant Socket as Socket.IO Hub
    actor Driver1 as Driver 1 (Nearby)
    actor Driver2 as Driver 2 (Nearby)

    Patient->>Patient: 1-Tap on SOS Button
    Patient->>Patient: Acquire GPS Coordinates
    alt Network Disconnected
        Patient->>LocalDB: Store in pending_sos_queue
        Patient->>Patient: Show Offline Dialog & Call 108 Button
    else Network Connected
        Patient->>Backend: POST /api/emergency/sos (GPS lat, lng, accuracy)
        Backend->>DB: INSERT INTO emergency_requests (status='searching')
        Backend->>DB: Find verified & online drivers within 5km radius
        Backend->>Socket: Emit emergency:incoming_request to Driver 1 & Driver 2
        Socket->>Driver1: Pop-up Rapido-style alert with patient distance
        Socket->>Driver2: Pop-up Rapido-style alert with patient distance
        
        Driver1->>Backend: POST /api/emergency/accept (Driver 1)
        Backend->>DB: BEGIN TRANSACTION & SELECT ... FOR UPDATE
        Backend->>DB: UPDATE status='accepted', assigned_driver_id=Driver1
        Backend->>DB: COMMIT TRANSACTION
        Backend->>Socket: emergency:accepted -> Patient
        Backend->>Socket: emergency:request_claimed -> Driver 2 (Dismisses alert)
        
        Driver2->>Backend: POST /api/emergency/accept (Driver 2)
        Backend-->>Driver2: 409 Conflict: Already accepted by another driver!
        
        loop Real-time Telemetry
            Driver1->>Socket: driver:location_update (lat, lng, heading)
            Socket->>Patient: emergency:ambulance_location (Live Radar)
        end
        
        Driver1->>Backend: Status: arrived -> picked_up -> hospital_selected -> completed
        Backend->>Socket: Broadcast status updates to Patient
    end
```

---

### 5. Google Maps Navigation Integration
- **To Patient Pickup**: The mobile application utilizes the native Android intent `google.navigation:q=lat,lng&mode=d` to open Google Maps in turn-by-turn driving navigation mode. On other platforms, it seamlessly falls back to `https://www.google.com/maps/dir/?api=1&destination=lat,lng`.
- **To Destination Hospital**: Once the patient is onboard, the driver is presented with ranked nearby hospitals with Level 1/2 trauma and ICU capability badges. Tapping the selected hospital directly opens Google Maps driving directions to the emergency admission gate.
