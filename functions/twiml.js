// Pure XML-escaping and TwiML construction helpers for EventFlow voice reminders.
// Zero external dependencies so this module can be unit-tested cleanly on Node 22+.
//
// NOTE: Kept intentionally self-contained (CommonJS) for Firebase Cloud Functions
// deployment. The legacy Vercel endpoint api/send-voice-call.js was disabled in
// Stage A3.4.2 (now returns HTTP 410 Gone with no TwiML or Twilio logic).

const LIMITS = Object.freeze({
  personName: 80,
  eventTitle: 120,
  eventTime: 32,
  eventDescription: 250,
  eventNotes: 250,
});

function stripInvalidXmlChars(text) {
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);

    // Handle UTF-16 surrogates explicitly so valid emoji pairs are preserved,
    // unpaired surrogates are removed, and supplementary noncharacters are stripped.
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < text.length ? text.charCodeAt(i + 1) : -1;
      if (next >= 0xdc00 && next <= 0xdfff) {
        const codePoint = ((code - 0xd800) << 10) + (next - 0xdc00) + 0x10000;
        const isNonChar = (codePoint & 0xffff) === 0xfffe || (codePoint & 0xffff) === 0xffff;
        out += isNonChar ? " " : text[i] + text[i + 1];
        i++;
      } else {
        out += " ";
      }
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) {
      out += " ";
      continue;
    }

    // XML 1.0 forbids 0x00-0x08, 0x0B, 0x0C, 0x0E-0x1F, 0xFFFE, 0xFFFF; also strip DEL (0x7F).
    const isForbidden =
      (code >= 0x00 && code <= 0x08) ||
      code === 0x0b ||
      code === 0x0c ||
      (code >= 0x0e && code <= 0x1f) ||
      code === 0x7f ||
      code === 0xfffe ||
      code === 0xffff;
    out += isForbidden ? " " : text[i];
  }
  return out;
}

function escapeXml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function sanitizePlainText(value, maxLength) {
  let raw;
  if (typeof value === "string") {
    raw = value;
  } else if (typeof value === "number" && Number.isFinite(value)) {
    raw = String(value);
  } else {
    // Safely ignore objects, arrays, symbols, functions, booleans, null, undefined, NaN, Infinity.
    return "";
  }

  const cleaned = stripInvalidXmlChars(raw)
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return "";
  if (typeof maxLength === "number" && maxLength > 0) {
    const codePoints = Array.from(cleaned);
    if (codePoints.length > maxLength) {
      return codePoints.slice(0, maxLength).join("").trimEnd() + "...";
    }
  }
  return cleaned;
}

function formatSpokenTime(rawTime) {
  const value = sanitizePlainText(rawTime, LIMITS.eventTime);
  if (!value) return "";
  const match = /^(\d{1,2}):(\d{2})$/.exec(value);
  if (!match) return value;
  const h = Number(match[1]);
  const m = Number(match[2]);
  if (h > 23 || m > 59) return value;
  const period = h >= 12 ? "PM" : "AM";
  return `${h % 12 || 12}:${String(m).padStart(2, "0")} ${period}`;
}

function buildVoiceReminderMessage({
  personName,
  eventTitle,
  eventTime,
  eventDescription,
  eventNotes,
  scheduleNoun = "schedule",
} = {}) {
  const safeName = sanitizePlainText(personName, LIMITS.personName) || "there";
  const safeTitle = sanitizePlainText(eventTitle, LIMITS.eventTitle) || "your event";
  const safeTime = formatSpokenTime(eventTime) || "the scheduled time";
  const safeDesc = sanitizePlainText(eventDescription, LIMITS.eventDescription);
  const safeNotes = sanitizePlainText(eventNotes, LIMITS.eventNotes);

  const descText = safeDesc ? ` Description: ${safeDesc}.` : "";
  const notesText = safeNotes ? ` Notes: ${safeNotes}.` : "";

  return (
    `Hi ${safeName}, this is an automated reminder for ` +
    `${safeTitle} scheduled for ${safeTime}.` +
    `${descText}${notesText} Please check your ${scheduleNoun}. Thank you!`
  );
}

function buildVoiceReminderTwiml(params = {}) {
  const ttsMessage = buildVoiceReminderMessage(params);
  const escapedMessage = escapeXml(ttsMessage);
  return `<Response><Pause length="2"/><Say voice="Polly.Aditi">${escapedMessage}</Say><Pause length="1"/><Say voice="Polly.Aditi">To repeat: ${escapedMessage}</Say></Response>`;
}

module.exports = {
  LIMITS,
  stripInvalidXmlChars,
  escapeXml,
  sanitizePlainText,
  formatSpokenTime,
  buildVoiceReminderMessage,
  buildVoiceReminderTwiml,
};
