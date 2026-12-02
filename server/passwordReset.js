const { createHmac, randomBytes } = require('node:crypto');

const PASSWORD_RESET_TOKEN_TTL_MS = 10 * 60 * 1000;

function hashPasswordResetToken(token, secret) {
  return createHmac('sha256', secret).update(token).digest('hex');
}

function createPasswordResetToken(secret) {
  const token = randomBytes(32).toString('base64url');
  return {
    token,
    hash: hashPasswordResetToken(token, secret),
  };
}

module.exports = {
  PASSWORD_RESET_TOKEN_TTL_MS,
  createPasswordResetToken,
  hashPasswordResetToken,
};
