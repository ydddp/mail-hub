/**
 * Cloudflare Email Worker for Mail Hub.
 *
 * Set MAIL_HUB_INGEST_URL and MAIL_HUB_INGEST_SECRET as Worker bindings/secrets.
 * The Worker deliberately forwards the raw MIME. Mail Hub owns MIME parsing,
 * deduplication and recipient-to-inbox matching.
 */
export default {
  async email(message, env) {
    const headers = new Headers({
      'Content-Type': 'message/rfc822',
      'X-Mail-Hub-Secret': env.MAIL_HUB_INGEST_SECRET,
      'X-Inbound-To': message.to,
      'X-Inbound-From': message.from,
    });
    const messageId = message.headers.get('message-id');
    if (messageId) headers.set('X-Inbound-Message-Id', messageId);

    const response = await fetch(env.MAIL_HUB_INGEST_URL, {
      method: 'POST',
      redirect: 'error',
      headers,
      body: message.raw,
    });
    if (!response.ok) {
      throw new Error(`Mail Hub inbound ingestion failed with HTTP ${response.status}`);
    }
  },
};
