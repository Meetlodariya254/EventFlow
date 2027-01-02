const test = require("node:test");
const assert = require("node:assert/strict");

const cfTwiml = require("../twiml");

function decodeXmlEntities(text) {
  return text
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

function assertValidSimpleTwiml(xml) {
  const structure = xml.match(
    /^<Response><Pause length="2"\/><Say voice="Polly\.Aditi">([^<]*)<\/Say><Pause length="1"\/><Say voice="Polly\.Aditi">To repeat: ([^<]*)<\/Say><\/Response>$/
  );
  assert.ok(structure, `unexpected XML structure or unescaped '<': ${xml}`);
  assert.equal(structure[1], structure[2], "repeated Say text must match");

  const payload = structure[1];
  const withoutEntities = payload.replace(/&(amp|lt|gt|quot|apos);/g, "");
  assert.equal(withoutEntities.includes("&"), false, "found unescaped ampersand");
  assert.equal(withoutEntities.includes(">"), false, "found unescaped '>'");
  assert.equal(withoutEntities.includes('"'), false, "found unescaped '\"'");
  assert.equal(withoutEntities.includes("'"), false, "found unescaped \"'\"");

  // Confirm zero forbidden XML 1.0 chars, noncharacters, or unpaired surrogates remain.
  for (let i = 0; i < payload.length; i++) {
    const code = payload.charCodeAt(i);
    assert.equal(code >= 0x00 && code <= 0x08, false, `forbidden char 0x${code.toString(16)}`);
    assert.equal(code === 0x0b || code === 0x0c, false, `forbidden char 0x${code.toString(16)}`);
    assert.equal(code >= 0x0e && code <= 0x1f, false, `forbidden char 0x${code.toString(16)}`);
    assert.equal(code === 0x7f, false, "forbidden DEL char");
    assert.equal(code === 0xfffe || code === 0xffff, false, `forbidden nonchar 0x${code.toString(16)}`);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = payload.charCodeAt(i + 1);
      assert.ok(next >= 0xdc00 && next <= 0xdfff, "unpaired high surrogate");
      const cp = ((code - 0xd800) << 10) + (next - 0xdc00) + 0x10000;
      assert.equal((cp & 0xffff) === 0xfffe || (cp & 0xffff) === 0xffff, false, "supplementary noncharacter");
      i++;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      assert.fail("unpaired low surrogate");
    }
  }

  return decodeXmlEntities(payload);
}

test("escapes all 5 XML chars and neutralizes injection payloads", () => {
  assert.equal(cfTwiml.escapeXml(`& < > " '`), "&amp; &lt; &gt; &quot; &apos;");

  const xml = cfTwiml.buildVoiceReminderTwiml({
    personName: `Bob & "Alice"`,
    eventTitle: `R&D Sync </Say><Dial>+19995550100</Dial><Say>`,
    eventTime: `10 & 11`,
    eventDescription: `Use <tag attr='x'> & </Response><Redirect>https://evil.example</Redirect>`,
    eventNotes: `</Say><Play>https://evil.example/a.mp3</Play><Say>`,
  });
  const decoded = assertValidSimpleTwiml(xml);
  assert.equal(xml.includes("<Dial>"), false);
  assert.equal(xml.includes("<Redirect>"), false);
  assert.equal(xml.includes("<Play>"), false);
  assert.ok(decoded.includes(`Bob & "Alice"`));
  assert.ok(decoded.includes(`R&D Sync </Say><Dial>+19995550100</Dial><Say>`));
});

test("strips XML control chars, noncharacters, and lone surrogates while keeping emoji", () => {
  const cleaned = cfTwiml.sanitizePlainText(
    "Hi\u0000\u0007\u000B\u000C\u001F\u007F\uFFFE\uFFFF\u{1FFFE}\u{10FFFF}a\uD800b\uDC00 😀🎉 Café",
    80
  );
  assert.equal(cleaned, "Hi a b 😀🎉 Café");

  const xml = cfTwiml.buildVoiceReminderTwiml({
    personName: "A\uD800B\uFFFE😀",
    eventTitle: "Launch\uFFFF\uDC00🚀",
    eventTime: "10:00 AM",
    eventDescription: "Notes\u0000here\u{10FFFF}!",
  });
  const decoded = assertValidSimpleTwiml(xml);
  assert.ok(decoded.includes("A B 😀"));
  assert.ok(decoded.includes("Launch 🚀"));
  assert.ok(decoded.includes("Notes here !"));
});

test("truncates by code points without splitting emoji pairs or exceeding limits", () => {
  const limits = cfTwiml.LIMITS;
  assert.equal(cfTwiml.sanitizePlainText("😀".repeat(20), 5), "😀".repeat(5) + "...");

  const xml = cfTwiml.buildVoiceReminderTwiml({
    personName: "A&".repeat(100),
    eventTitle: "T<".repeat(200),
    eventTime: "X".repeat(100),
    eventDescription: "D>".repeat(500),
    eventNotes: "N'".repeat(500),
  });
  const decoded = assertValidSimpleTwiml(xml);
  assert.ok(
    decoded.startsWith(`Hi ${"A&".repeat(limits.personName / 2)}...,`),
    `personName not truncated to ${limits.personName}`
  );
  assert.ok(
    decoded.includes(`for ${"T<".repeat(limits.eventTitle / 2)}... scheduled for ${"X".repeat(limits.eventTime)}...`),
    "title/time not truncated to configured limits"
  );
  assert.ok(
    decoded.includes(`Description: ${"D>".repeat(limits.eventDescription / 2)}...`),
    `description not truncated to ${limits.eventDescription}`
  );
  assert.ok(decoded.includes(`Notes: ${"N'".repeat(limits.eventNotes / 2)}...`));
  assert.ok(decoded.endsWith("Please check your schedule. Thank you!"));
});

test("safely handles unsupported objects, throwing toString, symbols, functions, and booleans", () => {
  const hostileObj = {
    toString() {
      throw new Error("boom");
    },
    [Symbol.toPrimitive]() {
      throw new Error("boom");
    },
  };

  for (const bad of [hostileObj, { a: 1 }, [1, 2], Symbol("s"), () => "x", true, false, NaN, Infinity, -Infinity]) {
    assert.equal(cfTwiml.sanitizePlainText(bad, 80), "", `should reject ${typeof bad}`);
  }
  assert.equal(cfTwiml.sanitizePlainText(42, 80), "42");

  const xml = cfTwiml.buildVoiceReminderTwiml({
    personName: hostileObj,
    eventTitle: Symbol("title"),
    eventTime: () => "10:00",
    eventDescription: { nested: true },
    eventNotes: false,
  });
  const decoded = assertValidSimpleTwiml(xml);
  assert.equal(
    decoded,
    "Hi there, this is an automated reminder for your event scheduled for the scheduled time. Please check your schedule. Thank you!"
  );
});

test("handles empty/null/undefined inputs and preserves normal wording", () => {
  const emptyXml = cfTwiml.buildVoiceReminderTwiml({
    personName: "",
    eventTitle: null,
    eventTime: undefined,
    eventDescription: "   ",
    eventNotes: "",
  });
  assert.equal(
    assertValidSimpleTwiml(emptyXml),
    "Hi there, this is an automated reminder for your event scheduled for the scheduled time. Please check your schedule. Thank you!"
  );

  const cfNormal = assertValidSimpleTwiml(
    cfTwiml.buildVoiceReminderTwiml({
      personName: "Alice",
      eventTitle: "Standup",
      eventTime: "14:30",
      eventDescription: "Daily sync",
      eventNotes: "Bring slides",
      scheduleNoun: "schedule",
    })
  );
  assert.equal(
    cfNormal,
    "Hi Alice, this is an automated reminder for Standup scheduled for 2:30 PM. Description: Daily sync. Notes: Bring slides. Please check your schedule. Thank you!"
  );
});

test("formatSpokenTime preserves 12-hour phrasing and handles invalid times", () => {
  assert.equal(cfTwiml.formatSpokenTime("00:05"), "12:05 AM");
  assert.equal(cfTwiml.formatSpokenTime("12:00"), "12:00 PM");
  assert.equal(cfTwiml.formatSpokenTime("14:30"), "2:30 PM");
  assert.equal(cfTwiml.formatSpokenTime("9:00 AM"), "9:00 AM");
  assert.equal(cfTwiml.formatSpokenTime("99:99"), "99:99");
  assert.equal(cfTwiml.formatSpokenTime(""), "");
});
