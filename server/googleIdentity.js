const { OAuth2Client } = require('google-auth-library');

const NETWORK_ERROR_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'EAI_AGAIN',
  'ENOTFOUND',
  'ETIMEDOUT',
]);

const httpError = (status, message) => Object.assign(new Error(message), { status });

function createGoogleIdentityVerifier({ clientId = process.env.GOOGLE_CLIENT_ID, oauthClient } = {}) {
  const client = oauthClient || (clientId ? new OAuth2Client(clientId) : null);

  return async function verifyGoogleIdentity(credential) {
    if (!clientId || !client) {
      throw httpError(503, 'Google sign-in is not configured. Please contact the administrator.');
    }
    if (typeof credential !== 'string' || !credential.trim() || credential.length > 8192) {
      throw httpError(400, 'A valid Google credential is required.');
    }

    let ticket;
    try {
      ticket = await client.verifyIdToken({ idToken: credential, audience: clientId });
    } catch (error) {
      if (NETWORK_ERROR_CODES.has(error.code) || Number(error.response?.status) >= 500) throw error;
      throw httpError(401, 'Google sign-in could not be verified. Please try again.');
    }

    const payload = ticket.getPayload();
    if (!payload?.sub || !payload.email || payload.email_verified !== true) {
      throw httpError(401, 'Google sign-in requires a verified email address.');
    }

    return {
      sub: payload.sub,
      email: payload.email.trim().toLowerCase(),
      name: payload.name || payload.email,
    };
  };
}

module.exports = { createGoogleIdentityVerifier };
