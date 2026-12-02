const RESEND_EMAILS_URL = 'https://api.resend.com/emails';

function hasEmailDelivery({ resendApiKey, from, mailTransport }) {
  return resendApiKey ? Boolean(from) : Boolean(from && mailTransport);
}

function createEmailSender({ resendApiKey, from, mailTransport, fetchImpl = globalThis.fetch }) {
  return async function sendEmail({ to, subject, text, html }) {
    if (resendApiKey) {
      if (!from) throw new Error('EMAIL_FROM is required when RESEND_API_KEY is configured.');
      const response = await fetchImpl(RESEND_EMAILS_URL, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${resendApiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ from, to, subject, text, html }),
      });
      if (!response.ok) {
        throw new Error(`Resend email delivery failed with HTTP ${response.status}.`);
      }
      return response.json();
    }

    if (!mailTransport || !from) throw new Error('Email delivery is not configured.');
    return mailTransport.sendMail({ from, to, subject, text, html });
  };
}

module.exports = {
  createEmailSender,
  hasEmailDelivery,
};
