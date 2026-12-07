# Pattrack — First RTO Officer Onboarding & Initial Office Activation Runbook

Pattrack isolates every Regional Transport Office (`rto_offices`) so an office begins with **zero active officer accounts**. Public registrations via the RTO Officer Portal create inactive pending applications (`users.is_active = 0`, `rto_users.approval_status = 'pending'`) paired with an uploaded official ID document in `backend/secure_uploads/`.

An unverified applicant can never sign in or self-approve. The Pattrack owner/operator performs **Initial Officer Activation** for each new RTO office via the private server-side CLI (`backend/scripts/verifyRtoOfficer.js`) after independently verifying the officer's identity and uploaded document outside the public web flow.

---

## 1. Check Registered RTO Offices & Bootstrap Status

```powershell
cd d:\pattrack\backend
node scripts/verifyRtoOfficer.js --offices
```

Each office displays:
- `approved_officers`: active verified officers currently able to sign in.
- `pending_officers`: awaiting review.
- `bootstrap_status`:
  - `NEEDS_FIRST_OFFICER_CLI`: Office has `0` approved officers; initial activation **must** be performed by the Pattrack operator via CLI.
  - `ACTIVE_PEER_VERIFICATION`: Office has at least one active officer; subsequent colleagues in that same office can be verified in the RTO Portal (or via CLI).

---

## 2. Optional: Onboard a Brand-New Customer RTO Office

If a new city/RTO customer office is not yet in `rto_offices`:

```powershell
node scripts/verifyRtoOfficer.js --add-office `
  --rto-code "MH-12" `
  --office-name "Pune RTO" `
  --city "Pune" `
  --district "Pune" `
  --state "Maharashtra" `
  --address "Sangamwadi, Pune, Maharashtra" `
  --lat 18.5362 `
  --lng 73.8739
```

Officers from that new office can now select `MH-12` in the RTO Portal **Officer Registration** tab.

---

## 3. Officer Submits Public Registration

The legitimate first officer opens the **Officer Registration** tab in the RTO Officer Portal, fills in their full name, official email, phone, assigned RTO office, designation, badge/employee ID, password, and uploads their official ID proof (`.jpg`, `.jpeg`, `.png`, `.webp`, or `.pdf`).

Until activated:
- Login returns HTTP `403` (`RTO_ACCOUNT_PENDING`) with `"Account pending initial office activation for <RTO_CODE>..."`.
- Self-approval and all protected RTO endpoints fail with `401` / `403`.

---

## 4. Operator Offline Verification (`--list` & `--inspect`)

List pending registrations (optionally filtered by `--rto-code`):

```powershell
node scripts/verifyRtoOfficer.js --list --rto-code MH-05 --status pending
```

Inspect the exact applicant record, posting notes, office active-officer count, and resolved ID document path on disk:

```powershell
node scripts/verifyRtoOfficer.js --inspect --email "<officer-email>" --rto-code MH-05
# Or inspect by application reference:
node scripts/verifyRtoOfficer.js --inspect --application-ref "RTO-MH05-2026-..."
```

Open and visually verify the file at the printed `diskPath` (inside `d:\pattrack\backend\secure_uploads\`) and confirm:
- `existsOnDisk: true` and `magicBytesValid: true`
- The official's badge/employee ID and government department identity match the posting/office records independently offline.

---

## 5. Operator Initial Activation Command (`--approve`) or Rejection (`--reject`)

To activate an officer **strictly for their assigned `--rto-code` office**:

```powershell
node scripts/verifyRtoOfficer.js --approve `
  --rto-code "<RTO_CODE>" `
  --email "<officer-email>" `
  --notes "Verified official ID card and posting order offline"
```

You can also target by `--application-ref "<APPLICATION_REF>"` or `--id <RTO_USER_ID>`.

Security checks enforced automatically by `--approve`:
- `--rto-code <CODE>` is mandatory and must match the applicant's registered office (prevents accidental cross-office activation).
- Refuses activation if zero uploaded documents exist, or if any uploaded document file is missing on disk or fails magic-byte header verification.
- Logs `first_officer_activated_cli` (or `officer_approved_cli`) in `rto_access_logs` without storing hardcoded credentials or promoting patients/drivers.

If the application is invalid or unverified:

```powershell
node scripts/verifyRtoOfficer.js --reject `
  --rto-code "<RTO_CODE>" `
  --email "<officer-email>" `
  --reason "Uploaded ID card did not match badge records"
```

---

## 6. Post-Activation Flow (No Further Operator CLI Needed for Same Office)

Once activated:
1. The first officer signs in normally at the **Officer Login** page (`email` + `password`).
2. Inside the portal, that officer can:
   - Review uploaded Driving Licences & Vehicle RC files and approve/reject **drivers strictly within their RTO office**.
   - Inspect ID proofs and approve/reject **additional colleague officers strictly within the same RTO office**.
   - Manage emergency alerts, road clearance corridors, live GPS tracking, audit logs, and history scoped strictly to their single office (`HTTP 403` for any cross-office access).

---

## 7. Production Safety Rules

- Never run `--approve` against `pattrack_db` without inspecting the actual ID file in `secure_uploads/` and receiving explicit authorization.
- Keep `DB_NAME=pattrack_test_db` isolated for automated test scripts (`npm run test:rto-redesign`, `npm run test:phase2`).
