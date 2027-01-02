const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const {
  initializeTestEnvironment,
  assertFails,
  assertSucceeds,
} = require("@firebase/rules-unit-testing");
const {
  doc,
  getDoc,
  setDoc,
  updateDoc,
  deleteDoc,
  deleteField,
  serverTimestamp,
  Timestamp,
  setLogLevel,
} = require("firebase/firestore");

const PROJECT_ID = "demo-eventflow";
const RULES_PATH = path.resolve(__dirname, "../../firestore.rules");
const EMULATOR_HOST = "127.0.0.1";
const EMULATOR_PORT = 8080;

const ALICE_UID = "alice";
const BOB_UID = "bob";

let testEnv;

function getDbFor(uid) {
  if (!uid) return testEnv.unauthenticatedContext().firestore();
  return testEnv.authenticatedContext(uid).firestore();
}

async function seedDoc(docPath, data) {
  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    await setDoc(doc(ctx.firestore(), docPath), data);
  });
}

function makeValidUser(uid = ALICE_UID, overrides = {}) {
  return {
    uid,
    email: `${uid}@example.com`,
    displayName: "Alice Example",
    mobileNumber: "+919876543210",
    createdAt: "2027-01-01T00:00:00.000Z",
    ...overrides,
  };
}

function makeValidEvent(userId = ALICE_UID, overrides = {}) {
  return {
    userId,
    title: "Team Sync",
    date: Timestamp.fromDate(new Date("2027-01-10T00:00:00.000Z")),
    startTime: "10:00",
    endTime: "11:00",
    description: "Weekly team sync meeting",
    personName: "Alice Example",
    mobileNumber: "+919876543210",
    personEmail: "alice@example.com",
    category: "work",
    notes: "Bring agenda",
    eventDateTimeUTC: Timestamp.fromDate(new Date("2027-01-10T04:30:00.000Z")),
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
    ...overrides,
  };
}

test.before(async () => {
  setLogLevel("error");
  testEnv = await initializeTestEnvironment({
    projectId: PROJECT_ID,
    firestore: {
      rules: fs.readFileSync(RULES_PATH, "utf8"),
      host: EMULATOR_HOST,
      port: EMULATOR_PORT,
    },
  });
});

test.beforeEach(async () => {
  await testEnv.clearFirestore();
});

test.after(async () => {
  if (testEnv) {
    await testEnv.cleanup();
  }
});

// ── A. users/{userId} ────────────────────────────────────────────────────────

test("users: owner can read own profile; other user and unauthenticated are denied", async () => {
  await seedDoc(`users/${ALICE_UID}`, makeValidUser(ALICE_UID));

  await assertSucceeds(getDoc(doc(getDbFor(ALICE_UID), `users/${ALICE_UID}`)));
  await assertFails(getDoc(doc(getDbFor(BOB_UID), `users/${ALICE_UID}`)));
  await assertFails(getDoc(doc(getDbFor(null), `users/${ALICE_UID}`)));
});

test("users: valid owner profile create succeeds (ISO string or Timestamp createdAt)", async () => {
  await assertSucceeds(
    setDoc(doc(getDbFor(ALICE_UID), `users/${ALICE_UID}`), makeValidUser(ALICE_UID))
  );
  await assertSucceeds(
    setDoc(
      doc(getDbFor(BOB_UID), `users/${BOB_UID}`),
      makeValidUser(BOB_UID, { createdAt: Timestamp.fromDate(new Date("2027-01-01T00:00:00Z")) })
    )
  );
});

test("users: mismatched uid, unexpected fields, cross-user create, and unauth create are rejected", async () => {
  await assertFails(
    setDoc(doc(getDbFor(ALICE_UID), `users/${ALICE_UID}`), makeValidUser(BOB_UID))
  );
  await assertFails(
    setDoc(
      doc(getDbFor(ALICE_UID), `users/${ALICE_UID}`),
      makeValidUser(ALICE_UID, { role: "admin" })
    )
  );
  await assertFails(
    setDoc(doc(getDbFor(BOB_UID), `users/${ALICE_UID}`), makeValidUser(ALICE_UID))
  );
  await assertFails(
    setDoc(doc(getDbFor(null), `users/${ALICE_UID}`), makeValidUser(ALICE_UID))
  );
});

test("users: owner can update permitted fields via merge; other user and unauth are rejected", async () => {
  await seedDoc(`users/${ALICE_UID}`, makeValidUser(ALICE_UID));

  await assertSucceeds(
    setDoc(
      doc(getDbFor(ALICE_UID), `users/${ALICE_UID}`),
      {
        uid: ALICE_UID,
        displayName: "Alice Updated",
        email: "alice.new@example.com",
        mobileNumber: "+919999999999",
      },
      { merge: true }
    )
  );

  await assertFails(
    updateDoc(doc(getDbFor(BOB_UID), `users/${ALICE_UID}`), { displayName: "Bob Hijack" })
  );
  await assertFails(
    updateDoc(doc(getDbFor(null), `users/${ALICE_UID}`), { displayName: "Anon Hijack" })
  );
});

test("users: uid modification, createdAt modification, unexpected update keys, and delete are rejected", async () => {
  await seedDoc(`users/${ALICE_UID}`, makeValidUser(ALICE_UID));

  await assertFails(
    updateDoc(doc(getDbFor(ALICE_UID), `users/${ALICE_UID}`), { uid: BOB_UID })
  );
  await assertFails(
    updateDoc(doc(getDbFor(ALICE_UID), `users/${ALICE_UID}`), {
      createdAt: "2020-01-01T00:00:00.000Z",
    })
  );
  await assertFails(
    updateDoc(doc(getDbFor(ALICE_UID), `users/${ALICE_UID}`), { isAdmin: true })
  );
  await assertFails(deleteDoc(doc(getDbFor(ALICE_UID), `users/${ALICE_UID}`)));
  await assertFails(deleteDoc(doc(getDbFor(BOB_UID), `users/${ALICE_UID}`)));
  await assertFails(deleteDoc(doc(getDbFor(null), `users/${ALICE_UID}`)));
});

test("users: client cannot add, modify, or delete greenApiInstanceId or greenApiToken", async () => {
  await assertFails(
    setDoc(
      doc(getDbFor(ALICE_UID), `users/${ALICE_UID}`),
      makeValidUser(ALICE_UID, { greenApiInstanceId: "1101234567" })
    )
  );
  await assertFails(
    setDoc(
      doc(getDbFor(ALICE_UID), `users/${ALICE_UID}`),
      makeValidUser(ALICE_UID, { greenApiToken: "secret-token-value" })
    )
  );

  await seedDoc(`users/${ALICE_UID}`, makeValidUser(ALICE_UID));
  await assertFails(
    updateDoc(doc(getDbFor(ALICE_UID), `users/${ALICE_UID}`), {
      greenApiInstanceId: "1101234567",
    })
  );
  await assertFails(
    updateDoc(doc(getDbFor(ALICE_UID), `users/${ALICE_UID}`), {
      greenApiToken: "secret-token-value",
    })
  );

  await seedDoc(
    `users/${BOB_UID}`,
    makeValidUser(BOB_UID, {
      greenApiInstanceId: "1109998888",
      greenApiToken: "legacy-token-123",
    })
  );
  await assertFails(
    updateDoc(doc(getDbFor(BOB_UID), `users/${BOB_UID}`), {
      greenApiInstanceId: "1101112222",
    })
  );
  await assertFails(
    updateDoc(doc(getDbFor(BOB_UID), `users/${BOB_UID}`), {
      greenApiToken: "modified-token",
    })
  );
  await assertFails(
    updateDoc(doc(getDbFor(BOB_UID), `users/${BOB_UID}`), {
      greenApiInstanceId: deleteField(),
    })
  );
  await assertFails(
    updateDoc(doc(getDbFor(BOB_UID), `users/${BOB_UID}`), {
      greenApiToken: deleteField(),
    })
  );
});

test("users: unrelated profile update succeeds when legacy greenApi* fields remain unchanged", async () => {
  await seedDoc(
    `users/${ALICE_UID}`,
    makeValidUser(ALICE_UID, {
      greenApiInstanceId: "1109998888",
      greenApiToken: "legacy-token-123",
    })
  );

  await assertSucceeds(
    setDoc(
      doc(getDbFor(ALICE_UID), `users/${ALICE_UID}`),
      {
        uid: ALICE_UID,
        displayName: "Alice Renamed",
        email: "alice@example.com",
        mobileNumber: "+919123456789",
      },
      { merge: true }
    )
  );
});

test("users: enforces field types and length boundaries on create and update", async () => {
  // Exact boundary lengths succeed
  await assertSucceeds(
    setDoc(
      doc(getDbFor(ALICE_UID), `users/${ALICE_UID}`),
      makeValidUser(ALICE_UID, {
        displayName: "A".repeat(120),
        email: "e".repeat(320),
        mobileNumber: "1".repeat(30),
        createdAt: "c".repeat(64),
      })
    )
  );

  // Over-limit lengths fail on update
  await assertFails(
    updateDoc(doc(getDbFor(ALICE_UID), `users/${ALICE_UID}`), { displayName: "A".repeat(121) })
  );
  await assertFails(
    updateDoc(doc(getDbFor(ALICE_UID), `users/${ALICE_UID}`), { email: "e".repeat(321) })
  );
  await assertFails(
    updateDoc(doc(getDbFor(ALICE_UID), `users/${ALICE_UID}`), { mobileNumber: "1".repeat(31) })
  );

  // Invalid types fail on create and update
  await assertFails(
    setDoc(
      doc(getDbFor(BOB_UID), `users/${BOB_UID}`),
      makeValidUser(BOB_UID, { createdAt: "c".repeat(65) })
    )
  );
  await assertFails(
    setDoc(doc(getDbFor(BOB_UID), `users/${BOB_UID}`), makeValidUser(BOB_UID, { createdAt: 12345 }))
  );
  await assertFails(
    updateDoc(doc(getDbFor(ALICE_UID), `users/${ALICE_UID}`), { displayName: 123 })
  );
  await assertFails(
    updateDoc(doc(getDbFor(ALICE_UID), `users/${ALICE_UID}`), { email: true })
  );
  await assertFails(
    updateDoc(doc(getDbFor(ALICE_UID), `users/${ALICE_UID}`), { mobileNumber: 9876543210 })
  );
});

// ── B. events/{eventId} ──────────────────────────────────────────────────────

test("events: owner can create, read, update, and delete; other user and unauth are denied", async () => {
  await assertSucceeds(
    setDoc(doc(getDbFor(ALICE_UID), "events/evt1"), makeValidEvent(ALICE_UID))
  );
  await assertSucceeds(getDoc(doc(getDbFor(ALICE_UID), "events/evt1")));

  // Create without optional eventDateTimeUTC also succeeds
  const withoutUtc = makeValidEvent(ALICE_UID);
  delete withoutUtc.eventDateTimeUTC;
  await assertSucceeds(setDoc(doc(getDbFor(ALICE_UID), "events/evt2"), withoutUtc));

  // Other user & unauthenticated access denied
  await assertFails(getDoc(doc(getDbFor(BOB_UID), "events/evt1")));
  await assertFails(
    updateDoc(doc(getDbFor(BOB_UID), "events/evt1"), { title: "Hijacked", updatedAt: serverTimestamp() })
  );
  await assertFails(deleteDoc(doc(getDbFor(BOB_UID), "events/evt1")));
  await assertFails(getDoc(doc(getDbFor(null), "events/evt1")));
  await assertFails(setDoc(doc(getDbFor(null), "events/evt3"), makeValidEvent(ALICE_UID)));
  await assertFails(
    updateDoc(doc(getDbFor(null), "events/evt1"), { title: "Anon", updatedAt: serverTimestamp() })
  );
  await assertFails(deleteDoc(doc(getDbFor(null), "events/evt1")));

  // Owner can update editable fields and delete
  await assertSucceeds(
    updateDoc(doc(getDbFor(ALICE_UID), "events/evt1"), {
      title: "Team Sync Updated",
      date: Timestamp.fromDate(new Date("2027-01-11T00:00:00.000Z")),
      startTime: "11:00",
      endTime: "12:00",
      description: "Updated desc",
      personName: "Bob",
      mobileNumber: "+919111222333",
      personEmail: "bob@example.com",
      category: "meeting",
      notes: "Updated notes",
      eventDateTimeUTC: Timestamp.fromDate(new Date("2027-01-11T05:30:00.000Z")),
      updatedAt: serverTimestamp(),
    })
  );
  await assertSucceeds(deleteDoc(doc(getDbFor(ALICE_UID), "events/evt1")));
});

test("events: creating with another user's uid and reassigning userId are rejected", async () => {
  await assertFails(
    setDoc(doc(getDbFor(ALICE_UID), "events/spoof"), makeValidEvent(BOB_UID))
  );

  await seedDoc("events/evt1", makeValidEvent(ALICE_UID));
  await assertFails(
    updateDoc(doc(getDbFor(ALICE_UID), "events/evt1"), {
      userId: BOB_UID,
      updatedAt: serverTimestamp(),
    })
  );
});

test("events: client cannot create or modify server-managed fields or createdAt on update", async () => {
  const nowTs = Timestamp.fromDate(new Date("2027-01-05T00:00:00.000Z"));
  await assertFails(
    setDoc(
      doc(getDbFor(ALICE_UID), "events/s1"),
      makeValidEvent(ALICE_UID, { reminderStatus: "whatsapp_sent" })
    )
  );
  await assertFails(
    setDoc(
      doc(getDbFor(ALICE_UID), "events/s2"),
      makeValidEvent(ALICE_UID, { whatsappSentAt: nowTs })
    )
  );
  await assertFails(
    setDoc(
      doc(getDbFor(ALICE_UID), "events/s3"),
      makeValidEvent(ALICE_UID, { voiceCallAttemptAt: nowTs })
    )
  );

  await seedDoc("events/evt1", makeValidEvent(ALICE_UID));
  await assertFails(
    updateDoc(doc(getDbFor(ALICE_UID), "events/evt1"), { reminderStatus: "whatsapp_read" })
  );
  await assertFails(
    updateDoc(doc(getDbFor(ALICE_UID), "events/evt1"), { whatsappSentAt: nowTs })
  );
  await assertFails(
    updateDoc(doc(getDbFor(ALICE_UID), "events/evt1"), { voiceCallAttemptAt: nowTs })
  );
  await assertFails(
    updateDoc(doc(getDbFor(ALICE_UID), "events/evt1"), { createdAt: nowTs })
  );
  await assertFails(
    updateDoc(doc(getDbFor(ALICE_UID), "events/evt1"), { createdAt: deleteField() })
  );
});

test("events: unchanged legacy and server-managed fields allow permitted updates, while mutating legacy email fails", async () => {
  const sentTs = Timestamp.fromDate(new Date("2027-01-10T04:28:00.000Z"));
  const callTs = Timestamp.fromDate(new Date("2027-01-10T04:30:00.000Z"));
  await seedDoc(
    "events/legacyEvt",
    makeValidEvent(ALICE_UID, {
      email: "legacy@example.com",
      reminderStatus: "whatsapp_sent",
      whatsappSentAt: sentTs,
      voiceCallAttemptAt: callTs,
    })
  );

  await assertSucceeds(
    updateDoc(doc(getDbFor(ALICE_UID), "events/legacyEvt"), {
      title: "Updated Legacy Event",
      updatedAt: serverTimestamp(),
    })
  );
  await assertFails(
    updateDoc(doc(getDbFor(ALICE_UID), "events/legacyEvt"), {
      email: "changed@example.com",
      updatedAt: serverTimestamp(),
    })
  );
});

test("events: title, description, and notes validation and length boundaries", async () => {
  // Exact boundary lengths succeed on create
  await assertSucceeds(
    setDoc(
      doc(getDbFor(ALICE_UID), "events/maxOk"),
      makeValidEvent(ALICE_UID, {
        title: "T".repeat(160),
        description: "D".repeat(2000),
        notes: "N".repeat(2000),
      })
    )
  );

  // Empty, whitespace-only, and over-limit rejected on create
  await assertFails(
    setDoc(doc(getDbFor(ALICE_UID), "events/e1"), makeValidEvent(ALICE_UID, { title: "" }))
  );
  await assertFails(
    setDoc(doc(getDbFor(ALICE_UID), "events/e2"), makeValidEvent(ALICE_UID, { title: "   " }))
  );
  await assertFails(
    setDoc(
      doc(getDbFor(ALICE_UID), "events/e3"),
      makeValidEvent(ALICE_UID, { title: "T".repeat(161) })
    )
  );
  await assertFails(
    setDoc(
      doc(getDbFor(ALICE_UID), "events/e4"),
      makeValidEvent(ALICE_UID, { description: "D".repeat(2001) })
    )
  );
  await assertFails(
    setDoc(
      doc(getDbFor(ALICE_UID), "events/e5"),
      makeValidEvent(ALICE_UID, { notes: "N".repeat(2001) })
    )
  );

  // Same constraints enforced on update
  await assertFails(
    updateDoc(doc(getDbFor(ALICE_UID), "events/maxOk"), { title: "" })
  );
  await assertFails(
    updateDoc(doc(getDbFor(ALICE_UID), "events/maxOk"), { title: "   " })
  );
  await assertFails(
    updateDoc(doc(getDbFor(ALICE_UID), "events/maxOk"), { title: "T".repeat(161) })
  );
  await assertFails(
    updateDoc(doc(getDbFor(ALICE_UID), "events/maxOk"), { description: "D".repeat(2001) })
  );
  await assertFails(
    updateDoc(doc(getDbFor(ALICE_UID), "events/maxOk"), { notes: "N".repeat(2001) })
  );
});

test("events: invalid timestamps, categories, types, unexpected keys, and missing required timestamps are rejected", async () => {
  const missingCreated = makeValidEvent(ALICE_UID);
  delete missingCreated.createdAt;
  const missingUpdated = makeValidEvent(ALICE_UID);
  delete missingUpdated.updatedAt;

  const invalidCases = [
    ["missing createdAt", missingCreated],
    ["missing updatedAt", missingUpdated],
    ["string date", makeValidEvent(ALICE_UID, { date: "2027-01-10" })],
    ["number eventDateTimeUTC", makeValidEvent(ALICE_UID, { eventDateTimeUTC: 12345 })],
    ["string createdAt", makeValidEvent(ALICE_UID, { createdAt: "2027-01-10T00:00:00Z" })],
    ["string updatedAt", makeValidEvent(ALICE_UID, { updatedAt: "2027-01-10T00:00:00Z" })],
    ["invalid category", makeValidEvent(ALICE_UID, { category: "urgent" })],
    ["number category", makeValidEvent(ALICE_UID, { category: 1 })],
    ["number title", makeValidEvent(ALICE_UID, { title: 42 })],
    ["number startTime", makeValidEvent(ALICE_UID, { startTime: 1000 })],
    ["long startTime", makeValidEvent(ALICE_UID, { startTime: "1".repeat(21) })],
    ["long endTime", makeValidEvent(ALICE_UID, { endTime: "1".repeat(21) })],
    ["long personName", makeValidEvent(ALICE_UID, { personName: "P".repeat(121) })],
    ["long mobileNumber", makeValidEvent(ALICE_UID, { mobileNumber: "9".repeat(31) })],
    ["long personEmail", makeValidEvent(ALICE_UID, { personEmail: "e".repeat(321) })],
    ["array description", makeValidEvent(ALICE_UID, { description: ["bad"] })],
    ["object notes", makeValidEvent(ALICE_UID, { notes: { bad: true } })],
    ["unexpected field", makeValidEvent(ALICE_UID, { extraField: "nope" })],
  ];

  for (let i = 0; i < invalidCases.length; i++) {
    const [label, payload] = invalidCases[i];
    await assertFails(
      setDoc(doc(getDbFor(ALICE_UID), `events/bad_${i}`), payload),
      `expected failure for ${label}`
    );
  }
});

// ── C. reminders/{reminderId} ────────────────────────────────────────────────

test("reminders: owner can read; other user and unauth cannot read; all client writes denied", async () => {
  await seedDoc("reminders/rem1", {
    eventId: "evt1",
    userId: ALICE_UID,
    whatsappStatus: "sent",
    voiceCallStatus: "pending",
  });

  await assertSucceeds(getDoc(doc(getDbFor(ALICE_UID), "reminders/rem1")));
  await assertFails(getDoc(doc(getDbFor(BOB_UID), "reminders/rem1")));
  await assertFails(getDoc(doc(getDbFor(null), "reminders/rem1")));

  // All client writes denied (create, update including acknowledgeReminder shape, delete)
  await assertFails(
    setDoc(doc(getDbFor(ALICE_UID), "reminders/remNew"), {
      eventId: "evt1",
      userId: ALICE_UID,
      whatsappStatus: "pending",
    })
  );
  await assertFails(
    updateDoc(doc(getDbFor(ALICE_UID), "reminders/rem1"), {
      whatsappReadStatus: "read",
      voiceCallStatus: "skipped",
      seenOnWebsite: true,
      whatsappStatusUpdatedAt: "2027-01-10T04:29:00.000Z",
    })
  );
  await assertFails(deleteDoc(doc(getDbFor(ALICE_UID), "reminders/rem1")));
  await assertFails(
    updateDoc(doc(getDbFor(BOB_UID), "reminders/rem1"), { voiceCallStatus: "skipped" })
  );
  await assertFails(deleteDoc(doc(getDbFor(null), "reminders/rem1")));
});

// ── D. userSecrets/{userId} ──────────────────────────────────────────────────

test("userSecrets: all client CRUD denied for owner, other user, and unauthenticated", async () => {
  await seedDoc(`userSecrets/${ALICE_UID}`, {
    userId: ALICE_UID,
    greenApiInstanceId: "1101234567",
    greenApiToken: "test-placeholder-token",
  });

  for (const uid of [ALICE_UID, BOB_UID, null]) {
    const db = getDbFor(uid);
    await assertFails(getDoc(doc(db, `userSecrets/${ALICE_UID}`)));
    await assertFails(
      setDoc(doc(db, `userSecrets/${ALICE_UID}_new`), {
        userId: ALICE_UID,
        greenApiInstanceId: "1101234567",
        greenApiToken: "test-placeholder-token",
      })
    );
    await assertFails(
      updateDoc(doc(db, `userSecrets/${ALICE_UID}`), {
        greenApiInstanceId: "1109999999",
      })
    );
    await assertFails(deleteDoc(doc(db, `userSecrets/${ALICE_UID}`)));
  }
});

// ── F. Server-only OAuth 2.1 / Agent API collections ─────────────────────────

test("OAuth server-only collections: all client CRUD denied for owner, other user, and unauthenticated", async () => {
  const oauthPaths = [
    "oauthClients/eventflow-agensi-local",
    "oauthAuthCodes/0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
    "agentAccessTokens/fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210",
    "oauthRateLimits/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    "agentAuditLogs/audit1",
    "voiceCallClaims/rem_claim_1",
  ];

  for (const docPath of oauthPaths) {
    await seedDoc(docPath, {
      uid: ALICE_UID,
      clientId: "eventflow-agensi-local",
      enabled: true,
    });
    for (const uid of [ALICE_UID, BOB_UID, null]) {
      const db = getDbFor(uid);
      await assertFails(getDoc(doc(db, docPath)));
      await assertFails(
        setDoc(doc(db, `${docPath}_new`), {
          uid: ALICE_UID,
          clientId: "eventflow-agensi-local",
        })
      );
      await assertFails(updateDoc(doc(db, docPath), { enabled: false }));
      await assertFails(deleteDoc(doc(db, docPath)));
    }
  }
});

// ── E. Default-deny catch-all ────────────────────────────────────────────────

test("default-deny: unmatched collections and nested subcollections deny all reads and writes", async () => {
  const paths = [
    "unknown/doc1",
    `users/${ALICE_UID}/extra/doc1`,
    "events/evt1/extra/doc1",
    "reminders/rem1/extra/doc1",
  ];

  for (const docPath of paths) {
    await seedDoc(docPath, { userId: ALICE_UID, note: "seeded" });
    for (const uid of [ALICE_UID, BOB_UID, null]) {
      const db = getDbFor(uid);
      await assertFails(getDoc(doc(db, docPath)));
      await assertFails(setDoc(doc(db, `${docPath}_new`), { userId: ALICE_UID }));
      await assertFails(updateDoc(doc(db, docPath), { note: "mutated" }));
      await assertFails(deleteDoc(doc(db, docPath)));
    }
  }
});
