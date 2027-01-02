// Deprecated legacy endpoint (Stage A3.4.2).
// Disabled intentionally to eliminate unauthenticated Twilio API exposure.
// Do not read credentials, invoke external providers, process request bodies, or log request data.
const DEPRECATED_RESPONSE = Object.freeze({
  error: 'Endpoint deprecated and disabled',
});

export default function handler(req, res) {
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  return res.status(410).json(DEPRECATED_RESPONSE);
}
