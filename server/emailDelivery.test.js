const assert = require('node:assert/strict');
const { describe, it } = require('node:test');
const { createEmailSender, hasEmailDelivery } = require('./emailDelivery');

describe('email delivery', () => {
  it('sends through Resend over HTTPS when an API key is configured', async () => {
    let request;
    const sendEmail = createEmailSender({
      resendApiKey: 'test-api-key',
      from: 'SmartBiz <noreply@example.com>',
      mailTransport: { sendMail: () => assert.fail('SMTP should not be used') },
      fetchImpl: async (url, options) => {
        request = { url, options };
        return { ok: true, json: async () => ({ id: 'email-id' }) };
      },
    });

    await sendEmail({
      to: 'user@example.com',
      subject: 'Reset your password',
      text: 'Reset link',
      html: '<p>Reset link</p>',
    });

    assert.equal(request.url, 'https://api.resend.com/emails');
    assert.equal(request.options.method, 'POST');
    assert.equal(request.options.headers.Authorization, 'Bearer test-api-key');
    assert.deepEqual(JSON.parse(request.options.body), {
      from: 'SmartBiz <noreply@example.com>',
      to: 'user@example.com',
      subject: 'Reset your password',
      text: 'Reset link',
      html: '<p>Reset link</p>',
    });
  });

  it('reports provider failures without exposing credentials', async () => {
    const sendEmail = createEmailSender({
      resendApiKey: 'private-test-key',
      from: 'noreply@example.com',
      fetchImpl: async () => ({ ok: false, status: 422 }),
    });

    await assert.rejects(
      sendEmail({ to: 'user@example.com', subject: 'Test', text: 'Test', html: '<p>Test</p>' }),
      (error) => error.message === 'Resend email delivery failed with HTTP 422.'
        && !error.message.includes('private-test-key')
    );
  });

  it('uses SMTP when no Resend API key is configured', async () => {
    let sent;
    const sendEmail = createEmailSender({
      from: 'noreply@example.com',
      mailTransport: { sendMail: async (message) => { sent = message; } },
    });

    await sendEmail({ to: 'user@example.com', subject: 'Test', text: 'Test', html: '<p>Test</p>' });
    assert.equal(sent.from, 'noreply@example.com');
    assert.equal(sent.to, 'user@example.com');
  });

  it('requires a sender address for the configured delivery provider', () => {
    assert.equal(hasEmailDelivery({ resendApiKey: 'key', from: 'noreply@example.com' }), true);
    assert.equal(hasEmailDelivery({ resendApiKey: 'key', from: '', mailTransport: {} }), false);
    assert.equal(hasEmailDelivery({ from: 'noreply@example.com', mailTransport: {} }), true);
    assert.equal(hasEmailDelivery({ from: 'noreply@example.com' }), false);
  });
});
