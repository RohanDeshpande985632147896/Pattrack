const nodemailer = require('nodemailer');

function getSmtpConfig() {
  const host = (process.env.SMTP_HOST || '').trim();
  const port = parseInt(process.env.SMTP_PORT || '587', 10);
  const secureRaw = (process.env.SMTP_SECURE || '').trim().toLowerCase();
  const secure = secureRaw ? secureRaw === 'true' : port === 465;
  const requireAuth = (process.env.SMTP_REQUIRE_AUTH || 'true').trim().toLowerCase() !== 'false';
  const user = (process.env.SMTP_USER || '').trim();
  const pass = process.env.SMTP_PASS || '';
  const from = (process.env.SMTP_FROM || user || '').trim();

  return {
    host,
    port,
    secure,
    requireAuth,
    user,
    pass,
    from,
    allowSelfSigned: (process.env.SMTP_ALLOW_SELF_SIGNED || 'false').trim().toLowerCase() === 'true'
  };
}

function isSmtpConfigured() {
  const cfg = getSmtpConfig();
  if (!cfg.host || !Number.isFinite(cfg.port) || cfg.port <= 0) {
    return false;
  }
  if (cfg.requireAuth && (!cfg.user || !cfg.pass)) {
    return false;
  }
  if (!cfg.from) {
    return false;
  }
  return true;
}

function createTransporter() {
  const cfg = getSmtpConfig();
  if (!isSmtpConfigured()) {
    const err = new Error(
      'Email delivery is not configured on the server. Set SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS, and SMTP_FROM.'
    );
    err.code = 'SMTP_NOT_CONFIGURED';
    throw err;
  }

  const transportOptions = {
    host: cfg.host,
    port: cfg.port,
    secure: cfg.secure,
    connectionTimeout: 10000,
    greetingTimeout: 10000,
    socketTimeout: 15000
  };

  if (cfg.user || cfg.pass) {
    transportOptions.auth = { user: cfg.user, pass: cfg.pass };
  }
  if (cfg.allowSelfSigned) {
    transportOptions.tls = { rejectUnauthorized: false };
  }

  return { transporter: nodemailer.createTransport(transportOptions), from: cfg.from };
}

/**
 * Send RTO password reset OTP and link.
 * Security: never logs raw token, OTP, or SMTP secrets.
 */
async function sendRtoPasswordResetEmail({ toEmail, recipientName, officeLabel, resetUrl, otpCode, expiresMinutes = 15 }) {
  const { transporter, from } = createTransporter();

  const safeName = recipientName || 'RTO Officer';
  const safeOffice = officeLabel || 'Pattrack RTO Portal';
  const subject = 'Pattrack RTO Portal — Password Reset Request';

  const text = [
    `Hello ${safeName},`,
    '',
    `A password reset was requested for your authorized account on ${safeOffice}.`,
    '',
    `One-Time Verification Code (OTP): ${otpCode}`,
    `Or reset directly using this secure link: ${resetUrl}`,
    '',
    `This verification code and link expire in ${expiresMinutes} minutes and can only be used once.`,
    'If you did not request this reset, please ignore this email and contact your RTO Administrator or Super Admin.'
  ].join('\n');

  const html = `
    <div style="font-family: Arial, sans-serif; max-width: 560px; margin: 0 auto; color: #0f172a;">
      <h2 style="color: #1e293b;">Pattrack RTO Portal — Password Reset</h2>
      <p>Hello <strong>${escapeHtml(safeName)}</strong>,</p>
      <p>A password reset was requested for your authorized account on <strong>${escapeHtml(safeOffice)}</strong>.</p>
      <div style="background: #f1f5f9; border: 1px solid #cbd5e1; border-radius: 8px; padding: 14px; margin: 16px 0;">
        <div style="font-size: 12px; color: #475569; margin-bottom: 4px;">ONE-TIME RESET CODE (OTP)</div>
        <div style="font-size: 24px; font-weight: bold; letter-spacing: 4px; color: #0f172a;">${escapeHtml(otpCode)}</div>
      </div>
      <p>Or use the direct reset link below:</p>
      <p><a href="${escapeHtml(resetUrl)}" style="display: inline-block; background: #2563eb; color: #ffffff; padding: 10px 16px; border-radius: 6px; text-decoration: none; font-weight: bold;">Reset RTO Password</a></p>
      <p style="font-size: 12px; color: #64748b;">Or copy link: ${escapeHtml(resetUrl)}</p>
      <p style="font-size: 12px; color: #64748b;">This link and code expire in ${expiresMinutes} minutes and become invalid immediately after single use. If you did not request this reset, no change has been made to your password.</p>
    </div>
  `;

  const info = await transporter.sendMail({
    from,
    to: toEmail,
    subject,
    text,
    html
  });

  return { delivered: true, messageId: info.messageId };
}

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Send RTO application decision notification email when SMTP is configured.
 */
async function sendRtoApplicationDecisionEmail({
  toEmail,
  recipientName,
  officeLabel,
  applicationRef,
  decision,
  assignedRoleLabel,
  notes
}) {
  if (!isSmtpConfigured()) return { delivered: false, skipped: true };
  const { transporter, from } = createTransporter();

  const safeName = recipientName || 'RTO Officer';
  const subject = `Pattrack RTO Portal Registration ${applicationRef || ''} — ${String(decision).toUpperCase()}`;
  const text = [
    `Hello ${safeName},`,
    '',
    `Your Pattrack RTO Portal registration (${applicationRef || 'N/A'}) for ${officeLabel || 'RTO Coordination'} is now: ${String(decision).toUpperCase()}.`,
    assignedRoleLabel ? `Assigned Role: ${assignedRoleLabel}` : null,
    notes ? `Notes: ${notes}` : null
  ].filter(Boolean).join('\n');

  const html = `
    <div style="font-family: Arial, sans-serif; max-width: 560px; margin: 0 auto; color: #0f172a;">
      <h2>Pattrack RTO Portal — Account Status Update</h2>
      <p>Hello <strong>${escapeHtml(safeName)}</strong>,</p>
      <p>Application Reference: <strong>${escapeHtml(applicationRef || 'N/A')}</strong> (${escapeHtml(officeLabel || 'RTO Coordination')})</p>
      <p>Status: <strong>${escapeHtml(String(decision).toUpperCase())}</strong></p>
      ${assignedRoleLabel ? `<p>Role: <strong>${escapeHtml(assignedRoleLabel)}</strong></p>` : ''}
      ${notes ? `<p>Notes: ${escapeHtml(notes)}</p>` : ''}
    </div>
  `;

  const info = await transporter.sendMail({ from, to: toEmail, subject, text, html });
  return { delivered: true, messageId: info.messageId };
}

module.exports = {
  getSmtpConfig,
  isSmtpConfigured,
  createTransporter,
  sendRtoPasswordResetEmail,
  sendRtoApplicationDecisionEmail
};
