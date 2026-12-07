import * as SQLite from 'expo-sqlite';
import { Platform } from 'react-native';

class LocalDatabase {
  constructor() {
    this.db = null;
    this.isInitialized = false;
  }

  async init() {
    if (this.isInitialized) return;

    try {
      if (Platform.OS === 'web') {
        this.isInitialized = true;
        return;
      }

      this.db = await SQLite.openDatabaseAsync('pattrack_offline.db');

      await this.db.execAsync(`
        CREATE TABLE IF NOT EXISTS offline_patient_profile (
          id INTEGER PRIMARY KEY,
          user_id INTEGER,
          full_name TEXT,
          dob TEXT,
          age INTEGER,
          gender TEXT,
          blood_group TEXT,
          medical_allergies TEXT,
          medical_conditions TEXT,
          medical_medications TEXT,
          medical_history TEXT,
          special_instructions TEXT,
          emergency_contacts_json TEXT,
          permanent_address TEXT,
          cached_at TEXT
        );

        CREATE TABLE IF NOT EXISTS pending_sos_queue (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          patient_id INTEGER,
          latitude REAL,
          longitude REAL,
          accuracy_meters REAL,
          timestamp_captured TEXT,
          status TEXT DEFAULT 'pending_sync',
          attempts INTEGER DEFAULT 0,
          created_at TEXT,
          idempotency_key TEXT,
          original_created_at TEXT,
          location_timestamp TEXT,
          pickup_address TEXT,
          last_error TEXT,
          last_attempt_at TEXT,
          confirm_stale INTEGER DEFAULT 0
        );
      `);

      // Safe additive schema upgrade for existing SQLite databases
      const existingCols = await this.db.getAllAsync('PRAGMA table_info(pending_sos_queue)');
      const colNames = new Set((existingCols || []).map((c) => c.name));
      const additiveColumns = [
        ['idempotency_key', 'TEXT'],
        ['original_created_at', 'TEXT'],
        ['location_timestamp', 'TEXT'],
        ['pickup_address', 'TEXT'],
        ['last_error', 'TEXT'],
        ['last_attempt_at', 'TEXT'],
        ['confirm_stale', 'INTEGER DEFAULT 0']
      ];

      for (const [colName, colType] of additiveColumns) {
        if (!colNames.has(colName)) {
          await this.db.execAsync(`ALTER TABLE pending_sos_queue ADD COLUMN ${colName} ${colType};`);
        }
      }

      await this.db.execAsync(
        'CREATE UNIQUE INDEX IF NOT EXISTS idx_pending_sos_idempotency ON pending_sos_queue (idempotency_key);'
      );

      this.isInitialized = true;
      console.log('[SQLite] Local offline database initialized successfully.');
    } catch (err) {
      console.warn('[SQLite] Initialization warning:', err.message);
    }
  }

  /**
   * Cache patient profile locally for offline access
   */
  async cachePatientProfile(patientData) {
    if (!this.db) await this.init();
    if (!this.db) return;

    try {
      const addrObj = patientData.permanentAddress || patientData.address;
      const formattedAddress = addrObj
        ? [addrObj.house_flat, addrObj.street, addrObj.area, addrObj.city, addrObj.pincode].filter(Boolean).join(', ')
        : [patientData.house_flat, patientData.street, patientData.area, patientData.city, patientData.pincode]
            .filter(Boolean)
            .join(', ');

      await this.db.runAsync(
        `INSERT OR REPLACE INTO offline_patient_profile 
         (id, user_id, full_name, dob, age, gender, blood_group, medical_allergies, medical_conditions, medical_medications, medical_history, special_instructions, emergency_contacts_json, permanent_address, cached_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          patientData.id || 1,
          patientData.user_id,
          patientData.full_name,
          patientData.dob,
          patientData.age,
          patientData.gender,
          patientData.blood_group,
          patientData.medicalRecord?.allergies || patientData.medical?.allergies || '',
          patientData.medicalRecord?.existing_conditions || patientData.medical?.existing_conditions || '',
          patientData.medicalRecord?.current_medications || patientData.medical?.current_medications || '',
          patientData.medicalRecord?.important_history || patientData.medical?.important_history || '',
          patientData.medicalRecord?.special_instructions || patientData.medical?.special_instructions || '',
          JSON.stringify(patientData.emergencyContacts || patientData.contacts || []),
          formattedAddress,
          new Date().toISOString()
        ]
      );
    } catch (err) {
      console.warn('[SQLite] Error caching patient profile:', err);
    }
  }

  /**
   * Retrieve cached patient profile when offline
   */
  async getCachedPatientProfile() {
    if (!this.db) await this.init();
    if (!this.db) return null;

    try {
      const row = await this.db.getFirstAsync('SELECT * FROM offline_patient_profile LIMIT 1');
      if (!row) return null;

      return {
        ...row,
        emergencyContacts: row.emergency_contacts_json ? JSON.parse(row.emergency_contacts_json) : []
      };
    } catch (err) {
      console.warn('[SQLite] Error reading cached profile:', err);
      return null;
    }
  }

  /**
   * Queue an SOS request locally with a unique client-generated idempotency_key
   * and preserved original creation & location timestamps.
   */
  async enqueuePendingSOS({
    patientId,
    latitude,
    longitude,
    accuracy_meters,
    timestamp_captured,
    original_created_at,
    idempotency_key,
    pickup_address
  }) {
    if (!this.db) await this.init();
    if (!this.db) return null;

    const nowIso = new Date().toISOString();
    const createdIso = original_created_at || nowIso;
    const idemKey = idempotency_key || `sos-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;

    try {
      const result = await this.db.runAsync(
        `INSERT OR IGNORE INTO pending_sos_queue
         (patient_id, latitude, longitude, accuracy_meters, timestamp_captured, status, attempts, created_at,
          idempotency_key, original_created_at, location_timestamp, pickup_address, confirm_stale)
         VALUES (?, ?, ?, ?, ?, 'pending_sync', 0, ?, ?, ?, ?, ?, 0)`,
        [
          patientId,
          latitude,
          longitude,
          accuracy_meters || null,
          timestamp_captured || null,
          createdIso,
          idemKey,
          createdIso,
          timestamp_captured || null,
          pickup_address || null
        ]
      );
      return { id: result.lastInsertRowId, idempotency_key: idemKey, original_created_at: createdIso };
    } catch (err) {
      console.warn('[SQLite] Error enqueuing pending SOS:', err);
      return null;
    }
  }

  /**
   * Get all pending or previously failed SOS requests that still await sync
   */
  async getPendingSOSQueue(patientId = null) {
    if (!this.db) await this.init();
    if (!this.db) return [];

    try {
      if (patientId) {
        return await this.db.getAllAsync(
          "SELECT * FROM pending_sos_queue WHERE patient_id = ? AND status IN ('pending_sync', 'failed') ORDER BY id ASC",
          [patientId]
        );
      }
      return await this.db.getAllAsync(
        "SELECT * FROM pending_sos_queue WHERE status IN ('pending_sync', 'failed') ORDER BY id ASC"
      );
    } catch (err) {
      console.warn('[SQLite] Error reading pending SOS queue:', err);
      return [];
    }
  }

  async getLatestUnsyncedSOS(patientId) {
    if (!this.db) await this.init();
    if (!this.db) return null;

    try {
      return await this.db.getFirstAsync(
        "SELECT * FROM pending_sos_queue WHERE patient_id = ? AND status IN ('pending_sync', 'failed') ORDER BY id DESC LIMIT 1",
        [patientId]
      );
    } catch (err) {
      console.warn('[SQLite] Error reading latest unsynced SOS:', err);
      return null;
    }
  }

  async markSOSAttempt(queueId, attempts, lastError, newStatus = 'failed') {
    if (!this.db) return;
    try {
      await this.db.runAsync(
        'UPDATE pending_sos_queue SET attempts = ?, last_error = ?, last_attempt_at = ?, status = ? WHERE id = ?',
        [attempts, lastError || null, new Date().toISOString(), newStatus, queueId]
      );
    } catch (err) {
      console.warn('[SQLite] Error updating queue attempt:', err);
    }
  }

  async markSOSConfirmStale(queueId) {
    if (!this.db) return;
    try {
      await this.db.runAsync(
        "UPDATE pending_sos_queue SET confirm_stale = 1, status = 'pending_sync' WHERE id = ?",
        [queueId]
      );
    } catch (err) {
      console.warn('[SQLite] Error confirming stale SOS:', err);
    }
  }

  async markSOSExpired(queueId, reason = 'Expired due to age') {
    if (!this.db) return;
    try {
      await this.db.runAsync(
        "UPDATE pending_sos_queue SET status = 'expired_stale', last_error = ?, last_attempt_at = ? WHERE id = ?",
        [reason, new Date().toISOString(), queueId]
      );
    } catch (err) {
      console.warn('[SQLite] Error marking SOS expired:', err);
    }
  }

  /**
   * Mark pending SOS as synchronized ONLY after backend confirms creation
   */
  async markSOSSynchronized(queueId) {
    if (!this.db) return;
    try {
      await this.db.runAsync(
        "UPDATE pending_sos_queue SET status = 'synced', last_attempt_at = ? WHERE id = ?",
        [new Date().toISOString(), queueId]
      );
    } catch (err) {
      console.warn('[SQLite] Error marking SOS synchronized:', err);
    }
  }
}

export default new LocalDatabase();
