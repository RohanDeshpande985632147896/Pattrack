import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  apiRequest,
  isNonHttpsInProduction,
  isProductionConfigMissing,
  saveAuth
} from '../services/api';
import StateRtoSelector from './StateRtoSelector';

function extractResetTokenFromUrl() {
  if (typeof window === 'undefined') return '';
  return new URLSearchParams(window.location.search).get('resetToken') || '';
}

export default function AuthPortal({ onAuthenticated }) {
  const initialResetToken = extractResetTokenFromUrl();
  const [mode, setMode] = useState(initialResetToken ? 'reset' : 'login'); // login | register | status | platformLogin | forgot | reset
  const [busy, setBusy] = useState(false);
  const submittingRef = useRef(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  // Admin portal setup / direct login state
  const [adminSetup, setAdminSetup] = useState({
    loading: false,
    adminExists: true,
    allowInitialSetup: false,
    checked: false
  });
  const [adminSubMode, setAdminSubMode] = useState('auto'); // auto | signup | login
  const [adminFullName, setAdminFullName] = useState('');
  const [adminEmail, setAdminEmail] = useState('');
  const [adminPhone, setAdminPhone] = useState('');
  const [adminPassword, setAdminPassword] = useState('');
  const [adminConfirmPassword, setAdminConfirmPassword] = useState('');
  const [showAdminPw, setShowAdminPw] = useState(false);

  // Officer Login fields
  const [loginEmail, setLoginEmail] = useState('');
  const [loginPassword, setLoginPassword] = useState('');
  const [showLoginPw, setShowLoginPw] = useState(false);

  // Officer Registration fields
  const [fullName, setFullName] = useState('');
  const [regEmail, setRegEmail] = useState('');
  const [phone, setPhone] = useState('');
  const [selectedRto, setSelectedRto] = useState({
    stateCode: '',
    stateName: '',
    rtoCode: '',
    rtoName: '',
    rtoOfficeId: null
  });
  const [designation, setDesignation] = useState('');
  const [department, setDepartment] = useState('');
  const [badgeNumber, setBadgeNumber] = useState('');
  const [regPassword, setRegPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [showRegPw, setShowRegPw] = useState(false);
  const [idProofFile, setIdProofFile] = useState(null);
  const [appointmentOrderFile, setAppointmentOrderFile] = useState(null);
  const [postingOrderFile, setPostingOrderFile] = useState(null);
  const [verificationNotes, setVerificationNotes] = useState('');
  const [receipt, setReceipt] = useState(null);

  // Registration status & document resubmission fields
  const [statusEmail, setStatusEmail] = useState('');
  const [statusPassword, setStatusPassword] = useState('');
  const [statusRef, setStatusRef] = useState('');
  const [statusResult, setStatusResult] = useState(null);
  const [resubmitGovIdFile, setResubmitGovIdFile] = useState(null);
  const [resubmitAppOrderFile, setResubmitAppOrderFile] = useState(null);
  const [resubmitPostingFile, setResubmitPostingFile] = useState(null);
  const [resubmitNotes, setResubmitNotes] = useState('');
  const [resubmitBusy, setResubmitBusy] = useState(false);

  // Forgot / Reset password fields
  const [recoveryEmail, setRecoveryEmail] = useState('');
  const [resetToken, setResetToken] = useState(initialResetToken);
  const [resetOtp, setResetOtp] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmNewPassword, setConfirmNewPassword] = useState('');

  const loadAdminSetupStatus = useCallback(async () => {
    setAdminSetup((prev) => ({ ...prev, loading: true }));
    try {
      const res = await apiRequest('/rto/platform/auth/setup-status');
      const allowInitialSetup = Boolean(res.allowInitialSetup);
      const adminExists = Boolean(res.adminExists);
      setAdminSetup({
        loading: false,
        adminExists,
        allowInitialSetup,
        checked: true
      });
      if (adminExists) {
        setAdminSubMode('login');
      } else {
        setAdminSubMode((prev) => (prev === 'login' ? 'login' : 'signup'));
      }
    } catch {
      setAdminSetup((prev) => ({ ...prev, loading: false, checked: true }));
    }
  }, []);

  useEffect(() => {
    if (mode === 'platformLogin') {
      loadAdminSetupStatus();
    }
  }, [mode, loadAdminSetupStatus]);

  const switchMode = (nextMode) => {
    setMode(nextMode);
    setError('');
    setNotice('');
  };

  const handleLogin = async (e) => {
    e.preventDefault();
    if (submittingRef.current || busy) return;
    setError('');
    setNotice('');
    submittingRef.current = true;
    setBusy(true);
    try {
      const res = await apiRequest('/rto/auth/login', {
        method: 'POST',
        body: { loginId: loginEmail.trim().toLowerCase(), password: loginPassword }
      });
      saveAuth({
        accessToken: res.accessToken || res.token,
        refreshToken: res.refreshToken,
        user: res.user
      });
      onAuthenticated(res.user);
    } catch (err) {
      setError(err.message);
    } finally {
      submittingRef.current = false;
      setBusy(false);
    }
  };

  const handleInitialAdminSignup = async (e) => {
    e.preventDefault();
    if (submittingRef.current || busy) return;
    setError('');
    setNotice('');

    if (adminPassword !== adminConfirmPassword) {
      setError('Password and Confirm Password do not match.');
      return;
    }

    submittingRef.current = true;
    setBusy(true);
    try {
      const res = await apiRequest('/rto/platform/auth/register', {
        method: 'POST',
        body: {
          fullName: adminFullName.trim(),
          email: adminEmail.trim().toLowerCase(),
          phone: adminPhone.trim(),
          password: adminPassword
        }
      });
      saveAuth({
        accessToken: res.accessToken || res.token,
        refreshToken: res.refreshToken,
        user: res.user
      });
      onAuthenticated(res.user);
    } catch (err) {
      setError(err.message);
      if (err.code === 'INITIAL_ADMIN_ALREADY_EXISTS') {
        await loadAdminSetupStatus();
      }
    } finally {
      submittingRef.current = false;
      setBusy(false);
    }
  };

  const handlePlatformAdminLogin = async (e) => {
    e.preventDefault();
    if (submittingRef.current || busy) return;
    setError('');
    setNotice('');
    submittingRef.current = true;
    setBusy(true);
    try {
      const res = await apiRequest('/rto/platform/auth/login', {
        method: 'POST',
        body: { loginId: adminEmail.trim().toLowerCase(), password: adminPassword }
      });
      saveAuth({
        accessToken: res.accessToken || res.token,
        refreshToken: res.refreshToken,
        user: res.user
      });
      onAuthenticated(res.user);
    } catch (err) {
      setError(err.message);
    } finally {
      submittingRef.current = false;
      setBusy(false);
    }
  };

  const handleRegister = async (e) => {
    e.preventDefault();
    if (submittingRef.current || busy) return;
    setError('');
    setNotice('');

    if (!selectedRto.stateCode || !selectedRto.rtoCode) {
      setError('Please select both your State / Union Territory and RTO Office.');
      return;
    }
    if (regPassword !== confirmPassword) {
      setError('Password and Confirm Password do not match.');
      return;
    }
    if (!idProofFile) {
      setError('Government Identity Document / Official ID Proof upload is required.');
      return;
    }

    submittingRef.current = true;
    setBusy(true);
    try {
      const fd = new FormData();
      fd.append('fullName', fullName.trim());
      fd.append('email', regEmail.trim().toLowerCase());
      fd.append('phone', phone.trim());
      fd.append('stateCode', selectedRto.stateCode);
      fd.append('rtoCode', selectedRto.rtoCode);
      if (selectedRto.rtoOfficeId) {
        fd.append('rtoOfficeId', String(selectedRto.rtoOfficeId));
      }
      fd.append('designation', designation.trim());
      if (department.trim()) fd.append('department', department.trim());
      fd.append('badgeNumber', badgeNumber.trim());
      fd.append('password', regPassword);
      if (verificationNotes.trim()) fd.append('verificationNotes', verificationNotes.trim());
      fd.append('governmentIdDocument', idProofFile);
      if (appointmentOrderFile) fd.append('appointmentOrderDocument', appointmentOrderFile);
      if (postingOrderFile) fd.append('postingOrderDocument', postingOrderFile);

      const res = await apiRequest('/rto/auth/register', { method: 'POST', body: fd });
      setReceipt(res);
      setStatusEmail(regEmail.trim().toLowerCase());
      setStatusRef(res.applicationRef || '');
      setNotice(res.message);
      setRegPassword('');
      setConfirmPassword('');
      setIdProofFile(null);
      setAppointmentOrderFile(null);
      setPostingOrderFile(null);
    } catch (err) {
      setError(err.message);
    } finally {
      submittingRef.current = false;
      setBusy(false);
    }
  };

  const handleResubmitDocuments = async (e) => {
    e.preventDefault();
    setError('');
    setNotice('');
    if (!resubmitGovIdFile && !resubmitAppOrderFile && !resubmitPostingFile) {
      setError('Attach at least one corrected official verification document to resubmit.');
      return;
    }
    setResubmitBusy(true);
    try {
      const fd = new FormData();
      fd.append('email', statusEmail.trim().toLowerCase());
      fd.append('password', statusPassword);
      if (statusRef.trim()) fd.append('applicationRef', statusRef.trim());
      if (resubmitNotes.trim()) fd.append('verificationNotes', resubmitNotes.trim());
      if (resubmitGovIdFile) fd.append('governmentIdDocument', resubmitGovIdFile);
      if (resubmitAppOrderFile) fd.append('appointmentOrderDocument', resubmitAppOrderFile);
      if (resubmitPostingFile) fd.append('postingOrderDocument', resubmitPostingFile);

      const res = await apiRequest('/rto/applications/resubmit', { method: 'POST', body: fd });
      setNotice(res.message);
      setResubmitGovIdFile(null);
      setResubmitAppOrderFile(null);
      setResubmitPostingFile(null);
      setResubmitNotes('');

      const refreshed = await apiRequest('/rto/applications/status', {
        method: 'POST',
        body: {
          email: statusEmail.trim().toLowerCase(),
          password: statusPassword,
          applicationRef: statusRef.trim() || undefined
        }
      });
      setStatusResult(refreshed.application);
    } catch (err) {
      setError(err.message);
    } finally {
      setResubmitBusy(false);
    }
  };

  const handleCheckStatus = async (e) => {
    e.preventDefault();
    setError('');
    setNotice('');
    setBusy(true);
    try {
      const res = await apiRequest('/rto/applications/status', {
        method: 'POST',
        body: {
          email: statusEmail.trim().toLowerCase(),
          password: statusPassword,
          applicationRef: statusRef.trim() || undefined
        }
      });
      setStatusResult(res.application);
    } catch (err) {
      setStatusResult(null);
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  const handleForgotPassword = async (e) => {
    e.preventDefault();
    setError('');
    setNotice('');
    setBusy(true);
    try {
      const res = await apiRequest('/rto/auth/forgot-password', {
        method: 'POST',
        body: { email: recoveryEmail.trim().toLowerCase() }
      });
      setNotice(res.message);
      setMode('reset');
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  const handleResetPassword = async (e) => {
    e.preventDefault();
    setError('');
    setNotice('');
    if (newPassword !== confirmNewPassword) {
      setError('New passwords do not match.');
      return;
    }
    setBusy(true);
    try {
      const res = await apiRequest('/rto/auth/reset-password', {
        method: 'POST',
        body: {
          token: resetToken.trim() || undefined,
          email: recoveryEmail.trim().toLowerCase() || undefined,
          otp: resetOtp.trim() || undefined,
          newPassword
        }
      });
      if (typeof window !== 'undefined' && window.location.search.includes('resetToken=')) {
        window.history.replaceState({}, document.title, window.location.pathname);
      }
      setResetToken('');
      setResetOtp('');
      setNewPassword('');
      setConfirmNewPassword('');
      setNotice(res.message);
      setMode('login');
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  const showInitialAdminSignup = adminSetup.allowInitialSetup && !adminSetup.adminExists && adminSubMode !== 'login';

  return (
    <div className="auth-wrapper">
      <div className="auth-card">
        <div className="auth-header">
          <div className="brand-badge">PATTRACK ADMIN &amp; RTO PORTAL</div>
          <h1>Admin &amp; RTO Operations Portal</h1>
          <p>Pattrack Super Admin Officer Approvals, Assigned RTO Jurisdiction &amp; Ambulance Verification</p>
        </div>

        {isProductionConfigMissing() && (
          <div className="alert-banner red" role="alert">
            Missing <code>VITE_API_BASE_URL</code> in production build. Configure backend API URL cleanly before deployment.
          </div>
        )}
        {isNonHttpsInProduction() && (
          <div className="alert-banner amber" role="status">
            Backend connection is using non-HTTPS protocol in production mode.
          </div>
        )}

        <nav className="auth-nav" aria-label="Portal Authentication Views">
          <button
            type="button"
            className={`tab-btn ${mode === 'login' ? 'active' : ''}`}
            onClick={() => switchMode('login')}
          >
            Officer Login
          </button>
          <button
            type="button"
            className={`tab-btn ${mode === 'register' ? 'active' : ''}`}
            onClick={() => switchMode('register')}
          >
            Officer Signup
          </button>
          <button
            type="button"
            className={`tab-btn ${mode === 'status' ? 'active' : ''}`}
            onClick={() => switchMode('status')}
          >
            Application Status
          </button>
          <button
            type="button"
            className={`tab-btn ${mode === 'platformLogin' ? 'active' : ''}`}
            onClick={() => switchMode('platformLogin')}
          >
            Admin Portal
          </button>
          <button
            type="button"
            className={`tab-btn ${mode === 'forgot' || mode === 'reset' ? 'active' : ''}`}
            onClick={() => switchMode('forgot')}
          >
            Forgot Password
          </button>
        </nav>

        {error && (
          <div className="alert-banner red" role="alert" aria-live="assertive">
            {error}
          </div>
        )}
        {notice && (
          <div className="alert-banner green" role="status" aria-live="polite">
            {notice}
          </div>
        )}

        {mode === 'login' && (
          <form onSubmit={handleLogin} aria-labelledby="login-heading">
            <h2 id="login-heading" className="form-title">RTO Officer Sign In</h2>
            <p className="field-hint" style={{ marginBottom: 12 }}>
              Approved RTO Officers log in directly to their assigned RTO office and driver review queue.
            </p>

            <div className="form-group">
              <label htmlFor="login-email">Official Email <span aria-hidden="true">*</span></label>
              <input
                id="login-email"
                name="email"
                type="email"
                className="input"
                autoComplete="email"
                autoCorrect="off"
                autoCapitalize="none"
                spellCheck={false}
                placeholder="officer@rto-office.org"
                value={loginEmail}
                onChange={(e) => setLoginEmail(e.target.value)}
                required
              />
            </div>

            <div className="form-group">
              <label htmlFor="login-password">Password <span aria-hidden="true">*</span></label>
              <div className="password-row">
                <input
                  id="login-password"
                  name="password"
                  type={showLoginPw ? 'text' : 'password'}
                  className="input"
                  autoComplete="current-password"
                  placeholder="Enter your password"
                  value={loginPassword}
                  onChange={(e) => setLoginPassword(e.target.value)}
                  required
                />
                <button
                  type="button"
                  className="btn secondary"
                  aria-pressed={showLoginPw}
                  onClick={() => setShowLoginPw((v) => !v)}
                >
                  {showLoginPw ? 'Hide' : 'Show'}
                </button>
              </div>
            </div>

            <div className="row-between" style={{ marginTop: 8, flexWrap: 'wrap', gap: 10 }}>
              <button type="submit" className="btn" disabled={busy}>
                {busy ? 'Signing In...' : 'Login as RTO Officer'}
              </button>
              <button type="button" className="btn-link" onClick={() => switchMode('forgot')}>
                Forgot Password?
              </button>
            </div>
          </form>
        )}

        {mode === 'platformLogin' && (
          <div>
            {adminSetup.allowInitialSetup && !adminSetup.adminExists && (
              <div style={{ display: 'flex', gap: 8, marginBottom: 14, flexWrap: 'wrap' }}>
                <button
                  type="button"
                  className={`tab-btn ${showInitialAdminSignup ? 'active' : ''}`}
                  onClick={() => {
                    setAdminSubMode('signup');
                    setError('');
                  }}
                >
                  Initial Super Admin Setup
                </button>
                <button
                  type="button"
                  className={`tab-btn ${!showInitialAdminSignup ? 'active' : ''}`}
                  onClick={() => {
                    setAdminSubMode('login');
                    setError('');
                  }}
                >
                  Admin Sign In
                </button>
              </div>
            )}

            {adminSetup.loading && !adminSetup.checked ? (
              <p className="field-hint">Checking Pattrack Admin setup status...</p>
            ) : showInitialAdminSignup ? (
              <form onSubmit={handleInitialAdminSignup} aria-labelledby="super-admin-setup-heading">
                <h2 id="super-admin-setup-heading" className="form-title">
                  Create Initial Super Admin Account
                </h2>
                <div className="alert-banner green" role="status">
                  No Pattrack Admin exists yet. Create the first Super Admin directly — no extra approval step is required. Public admin signup permanently locks after this one-time registration.
                </div>

                <div className="form-grid-2">
                  <div className="form-group">
                    <label htmlFor="admin-reg-name">Full Name <span aria-hidden="true">*</span></label>
                    <input
                      id="admin-reg-name"
                      name="fullName"
                      type="text"
                      className="input"
                      autoComplete="name"
                      placeholder="Pattrack Super Admin"
                      value={adminFullName}
                      onChange={(e) => setAdminFullName(e.target.value)}
                      required
                    />
                  </div>
                  <div className="form-group">
                    <label htmlFor="admin-reg-phone">Phone Number <span aria-hidden="true">*</span></label>
                    <input
                      id="admin-reg-phone"
                      name="phone"
                      type="tel"
                      className="input"
                      autoComplete="tel"
                      inputMode="tel"
                      placeholder="9876543210"
                      value={adminPhone}
                      onChange={(e) => setAdminPhone(e.target.value)}
                      required
                    />
                  </div>
                </div>

                <div className="form-group">
                  <label htmlFor="admin-reg-email">Administrator Email <span aria-hidden="true">*</span></label>
                  <input
                    id="admin-reg-email"
                    name="email"
                    type="email"
                    className="input"
                    autoComplete="email"
                    autoCorrect="off"
                    autoCapitalize="none"
                    spellCheck={false}
                    placeholder="admin@pattrack.org"
                    value={adminEmail}
                    onChange={(e) => setAdminEmail(e.target.value)}
                    required
                  />
                </div>

                <div className="form-grid-2">
                  <div className="form-group">
                    <label htmlFor="admin-reg-pw">Password <span aria-hidden="true">*</span></label>
                    <span id="admin-pw-rules" className="field-hint">
                      Minimum 8 characters with at least one letter and one number.
                    </span>
                    <div className="password-row">
                      <input
                        id="admin-reg-pw"
                        name="password"
                        type={showAdminPw ? 'text' : 'password'}
                        className="input"
                        autoComplete="new-password"
                        minLength={8}
                        pattern="(?=.*[A-Za-z])(?=.*\d).{8,}"
                        aria-describedby="admin-pw-rules"
                        value={adminPassword}
                        onChange={(e) => setAdminPassword(e.target.value)}
                        required
                      />
                      <button
                        type="button"
                        className="btn secondary"
                        aria-pressed={showAdminPw}
                        onClick={() => setShowAdminPw((v) => !v)}
                      >
                        {showAdminPw ? 'Hide' : 'Show'}
                      </button>
                    </div>
                  </div>
                  <div className="form-group">
                    <label htmlFor="admin-reg-pw2">Confirm Password <span aria-hidden="true">*</span></label>
                    <span className="field-hint">Re-enter the same password cleanly.</span>
                    <input
                      id="admin-reg-pw2"
                      name="confirmPassword"
                      type={showAdminPw ? 'text' : 'password'}
                      className="input"
                      autoComplete="new-password"
                      minLength={8}
                      value={adminConfirmPassword}
                      onChange={(e) => setAdminConfirmPassword(e.target.value)}
                      required
                    />
                  </div>
                </div>

                <button type="submit" className="btn green" disabled={busy}>
                  {busy ? 'Creating Super Admin...' : 'Create Initial Super Admin'}
                </button>
              </form>
            ) : (
              <form onSubmit={handlePlatformAdminLogin} aria-labelledby="platform-login-heading">
                <h2 id="platform-login-heading" className="form-title">Pattrack Admin Sign In</h2>
                <div className="disclaimer-banner" style={{ marginBottom: 12 }}>
                  Direct Admin authentication for reviewing RTO Officer applications and managing verified RTO offices.
                  {adminSetup.adminExists ? ' Public Super Admin registration is locked.' : ''}
                </div>
                <div className="form-group">
                  <label htmlFor="plat-email">Administrator Email <span aria-hidden="true">*</span></label>
                  <input
                    id="plat-email"
                    name="email"
                    type="email"
                    className="input"
                    autoComplete="email"
                    autoCorrect="off"
                    autoCapitalize="none"
                    spellCheck={false}
                    placeholder="admin@pattrack.org"
                    value={adminEmail}
                    onChange={(e) => setAdminEmail(e.target.value)}
                    required
                  />
                </div>
                <div className="form-group">
                  <label htmlFor="plat-pw">Password <span aria-hidden="true">*</span></label>
                  <div className="password-row">
                    <input
                      id="plat-pw"
                      name="password"
                      type={showAdminPw ? 'text' : 'password'}
                      className="input"
                      autoComplete="current-password"
                      placeholder="Enter Admin password"
                      value={adminPassword}
                      onChange={(e) => setAdminPassword(e.target.value)}
                      required
                    />
                    <button
                      type="button"
                      className="btn secondary"
                      aria-pressed={showAdminPw}
                      onClick={() => setShowAdminPw((v) => !v)}
                    >
                      {showAdminPw ? 'Hide' : 'Show'}
                    </button>
                  </div>
                </div>
                <button type="submit" className="btn" disabled={busy}>
                  {busy ? 'Signing In...' : 'Login as Admin'}
                </button>
              </form>
            )}
          </div>
        )}

        {mode === 'register' && (
          <div>
            {receipt && (
              <div className="receipt-box" role="status">
                <div className="row-between">
                  <strong>Officer Application Recorded</strong>
                  <span className="badge amber">STATUS: PENDING</span>
                </div>
                <p style={{ margin: '8px 0 4px', fontSize: 13 }}>
                  Reference ID: <code>{receipt.applicationRef}</code> •{' '}
                  {receipt.office?.state ? (
                    <>
                      State: <b>{receipt.office.state}</b> •{' '}
                    </>
                  ) : null}
                  Office: <b>{receipt.office?.rto_code} — {receipt.office?.office_name}</b>
                </p>
                <p className="field-hint" style={{ margin: 0 }}>
                  Portal access remains locked until Pattrack Admin reviews and approves your submitted identity and employment documents.
                </p>
              </div>
            )}

            <form onSubmit={handleRegister} aria-labelledby="register-heading">
              <h2 id="register-heading" className="form-title">RTO Officer Signup Request</h2>
              <div className="disclaimer-banner">
                Submitting registration keeps your account pending until Pattrack Admin inspects your identity and official employment documents and approves access to your selected RTO office.
              </div>

              <div className="form-grid-2">
                <div className="form-group">
                  <label htmlFor="reg-name">Full Name <span aria-hidden="true">*</span></label>
                  <input
                    id="reg-name"
                    name="fullName"
                    type="text"
                    className="input"
                    autoComplete="name"
                    value={fullName}
                    onChange={(e) => setFullName(e.target.value)}
                    required
                  />
                </div>
                <div className="form-group">
                  <label htmlFor="reg-email">Official Email <span aria-hidden="true">*</span></label>
                  <input
                    id="reg-email"
                    name="email"
                    type="email"
                    className="input"
                    autoComplete="email"
                    autoCorrect="off"
                    autoCapitalize="none"
                    spellCheck={false}
                    value={regEmail}
                    onChange={(e) => setRegEmail(e.target.value)}
                    required
                  />
                </div>
              </div>

              <div className="form-group">
                <label htmlFor="reg-phone">Official Phone <span aria-hidden="true">*</span></label>
                <input
                  id="reg-phone"
                  name="phone"
                  type="tel"
                  className="input"
                  autoComplete="tel"
                  inputMode="tel"
                  value={phone}
                  onChange={(e) => setPhone(e.target.value)}
                  required
                />
              </div>

              <StateRtoSelector
                value={selectedRto}
                onChange={setSelectedRto}
                stateLabel="Select State / Union Territory"
                rtoLabel="Requested RTO Office"
                required
              />

              <div className="form-grid-2">
                <div className="form-group">
                  <label htmlFor="reg-designation">Official Designation <span aria-hidden="true">*</span></label>
                  <input
                    id="reg-designation"
                    name="designation"
                    type="text"
                    className="input"
                    placeholder="e.g. Motor Vehicle Inspector / Duty Officer"
                    value={designation}
                    onChange={(e) => setDesignation(e.target.value)}
                    required
                  />
                </div>
                <div className="form-group">
                  <label htmlFor="reg-badge">Badge / Employee ID <span aria-hidden="true">*</span></label>
                  <input
                    id="reg-badge"
                    name="badgeNumber"
                    type="text"
                    className="input"
                    autoCorrect="off"
                    autoCapitalize="characters"
                    spellCheck={false}
                    placeholder="e.g. MH-05-MVI-201"
                    value={badgeNumber}
                    onChange={(e) => setBadgeNumber(e.target.value)}
                    required
                  />
                </div>
              </div>

              <div className="form-grid-2">
                <div className="form-group">
                  <label htmlFor="reg-dept">Department (Optional)</label>
                  <input
                    id="reg-dept"
                    name="department"
                    type="text"
                    className="input"
                    placeholder="e.g. Traffic Control Coordination"
                    value={department}
                    onChange={(e) => setDepartment(e.target.value)}
                  />
                </div>
                <div className="form-group">
                  <label htmlFor="reg-doc">Identity Document / Official ID Card <span aria-hidden="true">*</span></label>
                  <input
                    id="reg-doc"
                    name="governmentIdDocument"
                    type="file"
                    className="input"
                    accept=".jpg,.jpeg,.png,.webp,.pdf"
                    onChange={(e) => setIdProofFile(e.target.files?.[0] || null)}
                    required
                  />
                  <span className="field-hint">JPEG, PNG, WebP, or PDF up to 10 MB.</span>
                </div>
              </div>

              <div className="form-grid-2">
                <div className="form-group">
                  <label htmlFor="reg-app-order">Official Employment / Appointment Order (Recommended)</label>
                  <input
                    id="reg-app-order"
                    name="appointmentOrderDocument"
                    type="file"
                    className="input"
                    accept=".jpg,.jpeg,.png,.webp,.pdf"
                    onChange={(e) => setAppointmentOrderFile(e.target.files?.[0] || null)}
                  />
                </div>
                <div className="form-group">
                  <label htmlFor="reg-post-order">Current Posting / Transfer Order (Optional)</label>
                  <input
                    id="reg-post-order"
                    name="postingOrderDocument"
                    type="file"
                    className="input"
                    accept=".jpg,.jpeg,.png,.webp,.pdf"
                    onChange={(e) => setPostingOrderFile(e.target.files?.[0] || null)}
                  />
                </div>
              </div>

              <div className="form-group">
                <label htmlFor="reg-notes">Posting Reference / Remarks (Optional)</label>
                <input
                  id="reg-notes"
                  name="verificationNotes"
                  type="text"
                  className="input"
                  value={verificationNotes}
                  onChange={(e) => setVerificationNotes(e.target.value)}
                />
              </div>

              <div className="form-grid-2">
                <div className="form-group">
                  <label htmlFor="reg-pw">Password <span aria-hidden="true">*</span></label>
                  <span id="officer-pw-rules" className="field-hint">
                    Minimum 8 characters with at least one letter and one number.
                  </span>
                  <div className="password-row">
                    <input
                      id="reg-pw"
                      name="password"
                      type={showRegPw ? 'text' : 'password'}
                      className="input"
                      autoComplete="new-password"
                      minLength={8}
                      pattern="(?=.*[A-Za-z])(?=.*\d).{8,}"
                      aria-describedby="officer-pw-rules"
                      value={regPassword}
                      onChange={(e) => setRegPassword(e.target.value)}
                      required
                    />
                    <button
                      type="button"
                      className="btn secondary"
                      aria-pressed={showRegPw}
                      onClick={() => setShowRegPw((v) => !v)}
                    >
                      {showRegPw ? 'Hide' : 'Show'}
                    </button>
                  </div>
                </div>
                <div className="form-group">
                  <label htmlFor="reg-pw2">Confirm Password <span aria-hidden="true">*</span></label>
                  <span className="field-hint">Re-enter the same password cleanly.</span>
                  <input
                    id="reg-pw2"
                    name="confirmPassword"
                    type={showRegPw ? 'text' : 'password'}
                    className="input"
                    autoComplete="new-password"
                    minLength={8}
                    value={confirmPassword}
                    onChange={(e) => setConfirmPassword(e.target.value)}
                    required
                  />
                </div>
              </div>

              <button type="submit" className="btn green" disabled={busy}>
                {busy ? 'Submitting Officer Application...' : 'Submit Officer Registration'}
              </button>
            </form>
          </div>
        )}

        {mode === 'status' && (
          <div>
            <form onSubmit={handleCheckStatus} aria-labelledby="status-heading">
              <h2 id="status-heading" className="form-title">Check Officer Application Status</h2>
              <div className="form-grid-2">
                <div className="form-group">
                  <label htmlFor="st-email">Registered Official Email <span aria-hidden="true">*</span></label>
                  <input
                    id="st-email"
                    name="email"
                    type="email"
                    className="input"
                    autoComplete="email"
                    autoCorrect="off"
                    autoCapitalize="none"
                    spellCheck={false}
                    value={statusEmail}
                    onChange={(e) => setStatusEmail(e.target.value)}
                    required
                  />
                </div>
                <div className="form-group">
                  <label htmlFor="st-pw">Password <span aria-hidden="true">*</span></label>
                  <input
                    id="st-pw"
                    name="password"
                    type="password"
                    className="input"
                    autoComplete="current-password"
                    value={statusPassword}
                    onChange={(e) => setStatusPassword(e.target.value)}
                    required
                  />
                </div>
              </div>
              <div className="form-group">
                <label htmlFor="st-ref">Application Reference (Optional)</label>
                <input
                  id="st-ref"
                  name="applicationRef"
                  type="text"
                  className="input"
                  placeholder="e.g. RTO-MH05-2026-..."
                  value={statusRef}
                  onChange={(e) => setStatusRef(e.target.value)}
                />
              </div>
              <button type="submit" className="btn" disabled={busy}>
                {busy ? 'Checking...' : 'Check Status'}
              </button>

              {statusResult && (
                <div className="receipt-box" style={{ marginTop: 14 }}>
                  <div className="row-between">
                    <strong>{statusResult.fullName} ({statusResult.applicationRef})</strong>
                    <span
                      className={`badge ${
                        statusResult.approvalStatus === 'approved'
                          ? 'green'
                          : statusResult.approvalStatus === 'rejected'
                          ? 'red'
                          : 'amber'
                      }`}
                    >
                      {statusResult.approvalStatus}
                    </span>
                  </div>
                  <p style={{ fontSize: 13, margin: '8px 0 4px' }}>
                    {statusResult.state ? (
                      <>
                        State: <b>{statusResult.state}</b> •{' '}
                      </>
                    ) : null}
                    Office: <b>{statusResult.office}</b> • Badge: <b>{statusResult.badgeNumber}</b> • Designation: {statusResult.designation}
                  </p>
                  {statusResult.approvalStatus === 'pending' && (
                    <p className="field-hint" style={{ margin: '4px 0' }}>
                      Status: Pending document verification and approval by Pattrack Admin.
                    </p>
                  )}
                  {statusResult.approvalStatus === 'approved' && (
                    <p style={{ fontSize: 13, color: '#86efac', margin: '4px 0' }}>
                      Approved: You may now sign in on the Officer Login tab for {statusResult.rtoCode || 'your office'}.
                    </p>
                  )}
                  {statusResult.rejectionReason && (
                    <p style={{ fontSize: 13, color: '#fca5a5', margin: '4px 0' }}>
                      Rejection Reason: {statusResult.rejectionReason}
                    </p>
                  )}
                  {statusResult.resubmissionReason && (
                    <p style={{ fontSize: 13, color: '#fde68a', margin: '4px 0' }}>
                      Resubmission Instructions: {statusResult.resubmissionReason}
                    </p>
                  )}
                  {(statusResult.documents || []).length > 0 && (
                    <div style={{ fontSize: 12, color: '#94a3b8', marginTop: 6 }}>
                      Uploaded Documents:{' '}
                      {statusResult.documents.map((d) => `${d.file_name} (${d.verification_status})`).join(', ')}
                    </div>
                  )}
                </div>
              )}
            </form>

            {statusResult?.canResubmitDocuments && (
              <form onSubmit={handleResubmitDocuments} className="receipt-box" style={{ marginTop: 14 }}>
                <h3 style={{ marginTop: 0, fontSize: 15 }}>Upload Corrected Verification Documents</h3>
                <p className="field-hint" style={{ marginBottom: 10 }}>
                  Submit updated official documents to return your application to pending Admin verification review.
                </p>
                <div className="form-grid-2">
                  <div className="form-group">
                    <label htmlFor="resub-gov">Updated Government ID</label>
                    <input
                      id="resub-gov"
                      type="file"
                      className="input"
                      accept=".jpg,.jpeg,.png,.webp,.pdf"
                      onChange={(e) => setResubmitGovIdFile(e.target.files?.[0] || null)}
                    />
                  </div>
                  <div className="form-group">
                    <label htmlFor="resub-app">Updated Employment / Appointment Order</label>
                    <input
                      id="resub-app"
                      type="file"
                      className="input"
                      accept=".jpg,.jpeg,.png,.webp,.pdf"
                      onChange={(e) => setResubmitAppOrderFile(e.target.files?.[0] || null)}
                    />
                  </div>
                </div>
                <div className="form-grid-2">
                  <div className="form-group">
                    <label htmlFor="resub-post">Updated Posting / Transfer Order</label>
                    <input
                      id="resub-post"
                      type="file"
                      className="input"
                      accept=".jpg,.jpeg,.png,.webp,.pdf"
                      onChange={(e) => setResubmitPostingFile(e.target.files?.[0] || null)}
                    />
                  </div>
                  <div className="form-group">
                    <label htmlFor="resub-notes">Remarks for Admin Reviewer</label>
                    <input
                      id="resub-notes"
                      type="text"
                      className="input"
                      value={resubmitNotes}
                      onChange={(e) => setResubmitNotes(e.target.value)}
                      placeholder="Clarify updated document upload..."
                    />
                  </div>
                </div>
                <button type="submit" className="btn amber" disabled={resubmitBusy}>
                  {resubmitBusy ? 'Uploading...' : 'Submit Updated Documents'}
                </button>
              </form>
            )}
          </div>
        )}

        {mode === 'forgot' && (
          <form onSubmit={handleForgotPassword} aria-labelledby="forgot-heading">
            <h2 id="forgot-heading" className="form-title">Forgot Password</h2>
            <p className="field-hint" style={{ marginBottom: 12 }}>
              Enter your approved official email address to receive a single-use password reset link and 6-digit verification code.
            </p>
            <div className="form-group">
              <label htmlFor="fg-email">Registered Official Email <span aria-hidden="true">*</span></label>
              <input
                id="fg-email"
                name="email"
                type="email"
                className="input"
                autoComplete="email"
                value={recoveryEmail}
                onChange={(e) => setRecoveryEmail(e.target.value)}
                required
              />
            </div>
            <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
              <button type="submit" className="btn" disabled={busy}>
                {busy ? 'Sending Reset Email...' : 'Send Reset Instructions'}
              </button>
              <button type="button" className="btn secondary" onClick={() => switchMode('reset')}>
                Already Have OTP / Reset Token?
              </button>
            </div>
          </form>
        )}

        {mode === 'reset' && (
          <form onSubmit={handleResetPassword} aria-labelledby="reset-heading">
            <h2 id="reset-heading" className="form-title">Set New Password</h2>
            {!resetToken && (
              <div className="form-grid-2">
                <div className="form-group">
                  <label htmlFor="rs-email">Official Email <span aria-hidden="true">*</span></label>
                  <input
                    id="rs-email"
                    name="email"
                    type="email"
                    className="input"
                    autoComplete="email"
                    value={recoveryEmail}
                    onChange={(e) => setRecoveryEmail(e.target.value)}
                    required={!resetToken}
                  />
                </div>
                <div className="form-group">
                  <label htmlFor="rs-otp">6-Digit OTP <span aria-hidden="true">*</span></label>
                  <input
                    id="rs-otp"
                    name="otp"
                    type="text"
                    className="input"
                    inputMode="numeric"
                    autoComplete="one-time-code"
                    value={resetOtp}
                    onChange={(e) => setResetOtp(e.target.value)}
                    required={!resetToken}
                  />
                </div>
              </div>
            )}
            <div className="form-grid-2">
              <div className="form-group">
                <label htmlFor="rs-pw1">New Password <span aria-hidden="true">*</span></label>
                <input
                  id="rs-pw1"
                  name="newPassword"
                  type="password"
                  className="input"
                  autoComplete="new-password"
                  minLength={8}
                  value={newPassword}
                  onChange={(e) => setNewPassword(e.target.value)}
                  required
                />
              </div>
              <div className="form-group">
                <label htmlFor="rs-pw2">Confirm New Password <span aria-hidden="true">*</span></label>
                <input
                  id="rs-pw2"
                  name="confirmNewPassword"
                  type="password"
                  className="input"
                  autoComplete="new-password"
                  minLength={8}
                  value={confirmNewPassword}
                  onChange={(e) => setConfirmNewPassword(e.target.value)}
                  required
                />
              </div>
            </div>
            <div style={{ display: 'flex', gap: 10 }}>
              <button type="submit" className="btn green" disabled={busy}>
                {busy ? 'Resetting...' : 'Reset Password'}
              </button>
              <button type="button" className="btn secondary" onClick={() => switchMode('login')}>
                Back to Login
              </button>
            </div>
          </form>
        )}
      </div>
    </div>
  );
}
