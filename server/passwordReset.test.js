const assert = require('node:assert/strict');
const { describe, it } = require('node:test');
const {
  PASSWORD_RESET_TOKEN_TTL_MS,
  createPasswordResetToken,
  hashPasswordResetToken,
} = require('./passwordReset');

describe('password reset tokens', () => {
  it('creates high-entropy URL-safe tokens and keyed hashes', () => {
    const secret = 'test-secret';
    const reset = createPasswordResetToken(secret);
    assert.match(reset.token, /^[A-Za-z0-9_-]{43}$/);
    assert.match(reset.hash, /^[a-f0-9]{64}$/);
    assert.equal(reset.hash, hashPasswordResetToken(reset.token, secret));
    assert.notEqual(reset.hash, hashPasswordResetToken(reset.token, 'different-secret'));
  });

  it('uses a short expiration window', () => {
    assert.equal(PASSWORD_RESET_TOKEN_TTL_MS, 10 * 60 * 1000);
  });
});
