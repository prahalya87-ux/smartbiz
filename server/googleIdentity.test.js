const assert = require('node:assert/strict');
const { describe, it } = require('node:test');
const { createGoogleIdentityVerifier } = require('./googleIdentity');

describe('Google identity verification', () => {
  it('verifies the credential for the configured audience and normalizes its profile', async () => {
    let verificationOptions;
    const verify = createGoogleIdentityVerifier({
      clientId: 'smartbiz-client-id',
      oauthClient: {
        async verifyIdToken(options) {
          verificationOptions = options;
          return {
            getPayload: () => ({
              sub: 'google-subject',
              email: 'OWNER@EXAMPLE.TEST',
              email_verified: true,
              name: 'Shop Owner',
            }),
          };
        },
      },
    });

    assert.deepEqual(await verify('google-credential'), {
      sub: 'google-subject',
      email: 'owner@example.test',
      name: 'Shop Owner',
    });
    assert.deepEqual(verificationOptions, {
      idToken: 'google-credential',
      audience: 'smartbiz-client-id',
    });
  });

  it('rejects credentials without a verified email', async () => {
    const verify = createGoogleIdentityVerifier({
      clientId: 'smartbiz-client-id',
      oauthClient: {
        async verifyIdToken() {
          return { getPayload: () => ({ sub: 'google-subject', email: 'owner@example.test' }) };
        },
      },
    });

    await assert.rejects(verify('google-credential'), (error) => error.status === 401);
  });

  it('reports missing OAuth configuration explicitly', async () => {
    const verify = createGoogleIdentityVerifier({ clientId: '' });
    await assert.rejects(verify('google-credential'), (error) => error.status === 503);
  });
});
