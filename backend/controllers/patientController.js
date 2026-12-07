const { query, getTransactionConnection } = require('../config/db');
const { calculateAge } = require('./authController');

const PRIVILEGED_PATIENT_FIELDS = ['id', 'userId', 'user_id', 'role', 'roles', 'isActive', 'is_active'];

function assertNoPrivilegedFields(body) {
  if (!body || typeof body !== 'object') return null;
  for (const field of PRIVILEGED_PATIENT_FIELDS) {
    if (Object.prototype.hasOwnProperty.call(body, field)) {
      return field;
    }
  }
  return null;
}

async function getPatientProfile(req, res) {
  try {
    const patientId = req.user.patientId;
    if (!patientId) {
      return res.status(404).json({ success: false, message: 'Patient profile not found' });
    }

    const patients = await query(
      `SELECT p.*, u.email, u.phone
       FROM patients p
       JOIN users u ON p.user_id = u.id
       WHERE p.id = $1`,
      [patientId]
    );
    if (patients.length === 0) {
      return res.status(404).json({ success: false, message: 'Patient not found' });
    }

    const patient = patients[0];
    const contacts = await query('SELECT * FROM emergency_contacts WHERE patient_id = $1 ORDER BY is_primary DESC, id ASC', [patientId]);
    const medical = await query('SELECT * FROM medical_records WHERE patient_id = $1', [patientId]);
    const address = await query('SELECT * FROM patient_addresses WHERE patient_id = $1 AND is_permanent = TRUE', [patientId]);

    return res.json({
      success: true,
      account: {
        id: req.user.id,
        email: patient.email,
        phone: patient.phone,
        role: req.user.role,
        activeRole: req.user.role,
        roles: req.user.roles || [req.user.role]
      },
      patient: {
        ...patient,
        emergencyContacts: contacts,
        medicalRecord: medical.length > 0 ? medical[0] : null,
        permanentAddress: address.length > 0 ? address[0] : null
      }
    });
  } catch (err) {
    console.error('Get Patient Profile Error:', err);
    return res.status(500).json({ success: false, message: 'Server error retrieving patient profile' });
  }
}

async function updatePatientProfile(req, res) {
  const rejectedField = assertNoPrivilegedFields(req.body);
  if (rejectedField) {
    return res.status(403).json({
      success: false,
      message: `Protected account field "${rejectedField}" cannot be modified from profile settings.`
    });
  }

  const conn = await getTransactionConnection();
  try {
    const patientId = req.user.patientId;
    if (!patientId) {
      await conn.rollback();
      return res.status(404).json({ success: false, message: 'Patient profile not found' });
    }

    const pRows = await conn.query('SELECT * FROM patients WHERE id = $1 FOR UPDATE', [patientId]);
    if (pRows.length === 0) {
      await conn.rollback();
      return res.status(404).json({ success: false, message: 'Patient not found' });
    }
    const existing = pRows[0];

    const {
      fullName,
      phone,
      dob,
      gender,
      bloodGroup,
      permanentAddress,
      medicalRecord
    } = req.body;

    if (phone !== undefined) {
      const cleanPhone = String(phone || '').trim();
      if (!cleanPhone) {
        await conn.rollback();
        return res.status(400).json({ success: false, message: 'Phone number cannot be empty.' });
      }
      const phoneConflict = await conn.query(
        'SELECT id FROM users WHERE phone = $1 AND id != $2 LIMIT 1',
        [cleanPhone, req.user.id]
      );
      if (phoneConflict.length > 0) {
        await conn.rollback();
        return res.status(409).json({ success: false, message: 'Phone number is already registered with another account.' });
      }
      await conn.query('UPDATE users SET phone = $1, updated_at = NOW() WHERE id = $2', [cleanPhone, req.user.id]);
    }

    const nextFullName = fullName !== undefined ? String(fullName).trim() : existing.full_name;
    const nextDob = dob !== undefined ? dob : existing.dob;
    const nextAge = dob !== undefined ? calculateAge(nextDob) : existing.age;
    const nextGender = gender !== undefined ? gender : existing.gender;
    const nextBloodGroup = bloodGroup !== undefined ? String(bloodGroup).trim() : existing.blood_group;

    if (!nextFullName || !nextBloodGroup) {
      await conn.rollback();
      return res.status(400).json({ success: false, message: 'Full name and blood group are required.' });
    }

    await conn.query(
      `UPDATE patients
       SET full_name = $1, dob = $2, age = $3, gender = $4, blood_group = $5, updated_at = NOW()
       WHERE id = $6`,
      [nextFullName, nextDob, nextAge, nextGender, nextBloodGroup, patientId]
    );

    if (bloodGroup !== undefined || medicalRecord) {
      const med = medicalRecord || {};
      const existingMed = await conn.query('SELECT * FROM medical_records WHERE patient_id = $1 LIMIT 1', [patientId]);
      const prevMed = existingMed[0] || {};
      await conn.query(
        `INSERT INTO medical_records
         (patient_id, blood_group, allergies, existing_conditions, current_medications, previous_surgeries, important_history, special_instructions)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         ON CONFLICT (patient_id) DO UPDATE SET
           blood_group = EXCLUDED.blood_group,
           allergies = EXCLUDED.allergies,
           existing_conditions = EXCLUDED.existing_conditions,
           current_medications = EXCLUDED.current_medications,
           previous_surgeries = EXCLUDED.previous_surgeries,
           important_history = EXCLUDED.important_history,
           special_instructions = EXCLUDED.special_instructions,
           updated_at = NOW()`,
        [
          patientId,
          nextBloodGroup,
          med.allergies !== undefined ? (med.allergies || null) : (prevMed.allergies || null),
          med.existingConditions !== undefined ? (med.existingConditions || null) : (prevMed.existing_conditions || null),
          med.currentMedications !== undefined ? (med.currentMedications || null) : (prevMed.current_medications || null),
          med.previousSurgeries !== undefined ? (med.previousSurgeries || null) : (prevMed.previous_surgeries || null),
          med.importantHistory !== undefined ? (med.importantHistory || null) : (prevMed.important_history || null),
          med.specialInstructions !== undefined ? (med.specialInstructions || null) : (prevMed.special_instructions || null)
        ]
      );
    }

    if (permanentAddress && typeof permanentAddress === 'object') {
      const existingAddr = await conn.query(
        'SELECT * FROM patient_addresses WHERE patient_id = $1 AND is_permanent = TRUE LIMIT 1',
        [patientId]
      );
      if (existingAddr.length > 0) {
        const prevAddr = existingAddr[0];
        await conn.query(
          `UPDATE patient_addresses
           SET house_flat = $1, street = $2, area = $3, city = $4, state = $5, pincode = $6, landmark = $7
           WHERE id = $8`,
          [
            permanentAddress.houseFlat !== undefined ? permanentAddress.houseFlat : prevAddr.house_flat,
            permanentAddress.street !== undefined ? permanentAddress.street : prevAddr.street,
            permanentAddress.area !== undefined ? (permanentAddress.area || '') : prevAddr.area,
            permanentAddress.city !== undefined ? permanentAddress.city : prevAddr.city,
            permanentAddress.state !== undefined ? (permanentAddress.state || '') : prevAddr.state,
            permanentAddress.pincode !== undefined ? permanentAddress.pincode : prevAddr.pincode,
            permanentAddress.landmark !== undefined ? (permanentAddress.landmark || null) : prevAddr.landmark,
            prevAddr.id
          ]
        );
      } else if (permanentAddress.houseFlat && permanentAddress.street && permanentAddress.city && permanentAddress.pincode) {
        await conn.query(
          `INSERT INTO patient_addresses
           (patient_id, house_flat, street, area, city, state, pincode, landmark, is_permanent)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, TRUE)`,
          [
            patientId,
            permanentAddress.houseFlat,
            permanentAddress.street,
            permanentAddress.area || '',
            permanentAddress.city,
            permanentAddress.state || '',
            permanentAddress.pincode,
            permanentAddress.landmark || null
          ]
        );
      }
    }

    await conn.commit();

    // Return refreshed profile
    return getPatientProfile(req, res);
  } catch (err) {
    await conn.rollback();
    console.error('Update Patient Profile Error:', err);
    return res.status(500).json({ success: false, message: 'Server error updating patient profile' });
  } finally {
    conn.release();
  }
}

async function updateMedicalRecords(req, res) {
  try {
    const patientId = req.user.patientId;
    const {
      bloodGroup,
      allergies,
      existingConditions,
      currentMedications,
      previousSurgeries,
      importantHistory,
      specialInstructions
    } = req.body;

    await query(
      `INSERT INTO medical_records
       (patient_id, blood_group, allergies, existing_conditions, current_medications, previous_surgeries, important_history, special_instructions)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       ON CONFLICT (patient_id) DO UPDATE SET
        blood_group = EXCLUDED.blood_group,
        allergies = EXCLUDED.allergies,
        existing_conditions = EXCLUDED.existing_conditions,
        current_medications = EXCLUDED.current_medications,
        previous_surgeries = EXCLUDED.previous_surgeries,
        important_history = EXCLUDED.important_history,
        special_instructions = EXCLUDED.special_instructions,
        updated_at = NOW()`,
      [
        patientId,
        bloodGroup || 'Unknown',
        allergies || null,
        existingConditions || null,
        currentMedications || null,
        previousSurgeries || null,
        importantHistory || null,
        specialInstructions || null
      ]
    );

    if (bloodGroup) {
      await query('UPDATE patients SET blood_group = $1 WHERE id = $2', [bloodGroup, patientId]);
    }

    return res.json({ success: true, message: 'Medical records updated successfully' });
  } catch (err) {
    console.error('Update Medical Records Error:', err);
    return res.status(500).json({ success: false, message: 'Server error updating medical records' });
  }
}

async function addEmergencyContact(req, res) {
  try {
    const patientId = req.user.patientId;
    const { fullName, relationship, phoneNumber, altPhoneNumber, email, isPrimary } = req.body;

    if (!fullName || !relationship || !phoneNumber) {
      return res.status(400).json({ success: false, message: 'Full name, relationship, and phone number are required' });
    }

    if (isPrimary) {
      await query('UPDATE emergency_contacts SET is_primary = FALSE WHERE patient_id = $1', [patientId]);
    }

    const result = await query(
      `INSERT INTO emergency_contacts (patient_id, full_name, relationship, phone_number, alt_phone_number, email, is_primary)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       RETURNING id`,
      [patientId, fullName, relationship, phoneNumber, altPhoneNumber || null, email || null, Boolean(isPrimary)]
    );

    return res.status(201).json({ success: true, message: 'Emergency contact added', contactId: result[0]?.id });
  } catch (err) {
    console.error('Add Contact Error:', err);
    return res.status(500).json({ success: false, message: 'Server error adding contact' });
  }
}

async function updateEmergencyContact(req, res) {
  const conn = await getTransactionConnection();
  try {
    const patientId = req.user.patientId;
    const contactId = Number(req.params.contactId);
    const { fullName, relationship, phoneNumber, altPhoneNumber, email, isPrimary } = req.body;

    if (!fullName || !relationship || !phoneNumber) {
      await conn.rollback();
      return res.status(400).json({ success: false, message: 'Full name, relationship, and phone number are required.' });
    }

    const existing = await conn.query(
      'SELECT id FROM emergency_contacts WHERE id = $1 AND patient_id = $2 LIMIT 1',
      [contactId, patientId]
    );
    if (existing.length === 0) {
      await conn.rollback();
      return res.status(404).json({ success: false, message: 'Emergency contact not found.' });
    }

    if (isPrimary) {
      await conn.query('UPDATE emergency_contacts SET is_primary = FALSE WHERE patient_id = $1', [patientId]);
    }

    await conn.query(
      `UPDATE emergency_contacts
       SET full_name = $1, relationship = $2, phone_number = $3, alt_phone_number = $4, email = $5, is_primary = $6, updated_at = NOW()
       WHERE id = $7 AND patient_id = $8`,
      [fullName.trim(), relationship.trim(), phoneNumber.trim(), altPhoneNumber || null, email || null, Boolean(isPrimary), contactId, patientId]
    );

    await conn.commit();
    return res.json({ success: true, message: 'Emergency contact updated successfully.' });
  } catch (err) {
    await conn.rollback();
    console.error('Update Contact Error:', err);
    return res.status(500).json({ success: false, message: 'Server error updating emergency contact' });
  } finally {
    conn.release();
  }
}

async function deleteEmergencyContact(req, res) {
  const conn = await getTransactionConnection();
  try {
    const patientId = req.user.patientId;
    const contactId = Number(req.params.contactId);

    const contacts = await conn.query(
      'SELECT id FROM emergency_contacts WHERE patient_id = $1 FOR UPDATE',
      [patientId]
    );

    if (!contacts.some((c) => Number(c.id) === contactId)) {
      await conn.rollback();
      return res.status(404).json({ success: false, message: 'Emergency contact not found.' });
    }

    if (contacts.length <= 1) {
      await conn.rollback();
      return res.status(400).json({
        success: false,
        message: 'At least one emergency contact must remain on your medical profile.'
      });
    }

    await conn.query('DELETE FROM emergency_contacts WHERE id = $1 AND patient_id = $2', [contactId, patientId]);
    await conn.commit();
    return res.json({ success: true, message: 'Emergency contact deleted.' });
  } catch (err) {
    await conn.rollback();
    console.error('Delete Contact Error:', err);
    return res.status(500).json({ success: false, message: 'Server error deleting emergency contact' });
  } finally {
    conn.release();
  }
}

module.exports = {
  getPatientProfile,
  updatePatientProfile,
  updateMedicalRecords,
  addEmergencyContact,
  updateEmergencyContact,
  deleteEmergencyContact
};
