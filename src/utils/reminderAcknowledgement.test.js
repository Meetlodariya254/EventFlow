import test from 'node:test';
import assert from 'node:assert/strict';

import {
  mapAcknowledgementError,
  mapAcknowledgementResult,
  runAcknowledgeReminderAction,
} from './reminderAcknowledgement.js';

test('mapAcknowledgementResult returns truthful feedback for cancelled, already-acknowledged, dispatched, and invalid payloads', () => {
  assert.deepEqual(
    mapAcknowledgementResult({
      acknowledged: true,
      cancelled: true,
      alreadyAcknowledged: false,
      status: 'cancelled',
      voiceCallStatus: 'skipped',
    }),
    {
      ok: true,
      toastType: 'success',
      message: 'Reminder acknowledged. Automated voice call cancelled.',
    }
  );

  const alreadyAck = mapAcknowledgementResult({
    acknowledged: true,
    cancelled: false,
    alreadyAcknowledged: true,
    status: 'already_acknowledged',
    voiceCallStatus: 'skipped',
  });
  assert.equal(alreadyAck.toastType, 'info');
  assert.equal(alreadyAck.message.toLowerCase().includes('cancelled'), false);

  const dispatchedFirst = mapAcknowledgementResult({
    acknowledged: true,
    cancelled: false,
    alreadyAcknowledged: false,
    status: 'already_dispatched',
    voiceCallStatus: 'called',
  });
  assert.equal(dispatchedFirst.toastType, 'warning');
  assert.equal(dispatchedFirst.message.includes('already attempted'), true);
  assert.equal(dispatchedFirst.message.includes('could not be cancelled'), true);

  const dispatchedRepeat = mapAcknowledgementResult({
    acknowledged: true,
    cancelled: false,
    alreadyAcknowledged: true,
    status: 'already_dispatched',
    voiceCallStatus: 'failed',
  });
  assert.equal(dispatchedRepeat.toastType, 'info');
  assert.equal(dispatchedRepeat.message.includes('already been attempted'), true);

  const callingFirst = mapAcknowledgementResult({
    acknowledged: true,
    cancelled: false,
    alreadyAcknowledged: false,
    status: 'already_dispatched',
    voiceCallStatus: 'calling',
  });
  assert.equal(callingFirst.toastType, 'warning');
  assert.equal(callingFirst.message.includes('in progress'), true);
  assert.equal(callingFirst.message.includes('could not be cancelled'), true);

  const unknownFirst = mapAcknowledgementResult({
    acknowledged: true,
    cancelled: false,
    alreadyAcknowledged: false,
    status: 'already_dispatched',
    voiceCallStatus: 'dispatch_unknown',
  });
  assert.equal(unknownFirst.toastType, 'warning');
  assert.equal(unknownFirst.message.includes('may have already been initiated'), true);

  // Contradictory/malformed response must never claim success
  for (const bad of [
    null,
    {},
    { acknowledged: true, cancelled: true, status: 'cancelled', voiceCallStatus: 'called' },
    { acknowledged: true, cancelled: false, status: 'cancelled', voiceCallStatus: 'skipped' },
  ]) {
    const res = mapAcknowledgementResult(bad);
    assert.equal(res.ok, false);
    assert.equal(res.toastType, 'error');
  }
});

test('mapAcknowledgementError returns safe messages without leaking internal details', () => {
  assert.equal(
    mapAcknowledgementError({ code: 'functions/unauthenticated', message: 'raw stack' }),
    'Please sign in again to acknowledge this reminder.'
  );
  assert.equal(
    mapAcknowledgementError({ code: 'functions/not-found', message: 'doc /reminders/xyz' }),
    'This reminder could not be found or is no longer available.'
  );
  assert.equal(
    mapAcknowledgementError({ code: 'functions/permission-denied', message: 'secret uid' }),
    'You do not have permission to acknowledge this reminder.'
  );
  const generic = mapAcknowledgementError({
    code: 'functions/internal',
    message: 'Firestore internal token=abcd1234',
  });
  assert.equal(generic.includes('abcd1234'), false);
  assert.equal(generic.includes('Firestore'), false);
});

test('runAcknowledgeReminderAction handles success, failure, duplicate click prevention, and always restores loading state', async () => {
  let inFlight = null;
  const states = [];
  const notifications = [];

  // Success path
  const okOutcome = await runAcknowledgeReminderAction({
    reminderId: 'rem_123',
    isInFlight: () => Boolean(inFlight),
    setInFlight: (id) => {
      inFlight = id;
      states.push(id);
    },
    invokeCallable: async (id) => {
      assert.equal(id, 'rem_123');
      return {
        acknowledged: true,
        cancelled: true,
        alreadyAcknowledged: false,
        status: 'cancelled',
        voiceCallStatus: 'skipped',
      };
    },
    notify: (type, message) => notifications.push({ type, message }),
  });

  assert.equal(okOutcome.ok, true);
  assert.deepEqual(states, ['rem_123', null]);
  assert.equal(inFlight, null);
  assert.equal(notifications.length, 1);
  assert.equal(notifications[0].type, 'success');

  // Failure path: no success notification, loading restored
  states.length = 0;
  notifications.length = 0;
  const failOutcome = await runAcknowledgeReminderAction({
    reminderId: 'rem_456',
    isInFlight: () => Boolean(inFlight),
    setInFlight: (id) => {
      inFlight = id;
      states.push(id);
    },
    invokeCallable: async () => {
      throw { code: 'functions/not-found', message: 'private detail' };
    },
    notify: (type, message) => notifications.push({ type, message }),
  });

  assert.equal(failOutcome.ok, false);
  assert.deepEqual(states, ['rem_456', null]);
  assert.equal(inFlight, null);
  assert.equal(notifications.length, 1);
  assert.equal(notifications[0].type, 'error');
  assert.equal(notifications[0].message.includes('private detail'), false);

  // Duplicate click while in flight is skipped without invoking callable twice
  let calls = 0;
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  notifications.length = 0;

  const first = runAcknowledgeReminderAction({
    reminderId: 'rem_789',
    isInFlight: () => Boolean(inFlight),
    setInFlight: (id) => {
      inFlight = id;
    },
    invokeCallable: async () => {
      calls++;
      await gate;
      return {
        acknowledged: true,
        cancelled: false,
        alreadyAcknowledged: false,
        status: 'already_dispatched',
        voiceCallStatus: 'called',
      };
    },
    notify: (type, message) => notifications.push({ type, message }),
  });

  const second = await runAcknowledgeReminderAction({
    reminderId: 'rem_789',
    isInFlight: () => Boolean(inFlight),
    setInFlight: (id) => {
      inFlight = id;
    },
    invokeCallable: async () => {
      calls++;
      return {};
    },
    notify: (type, message) => notifications.push({ type, message }),
  });

  assert.deepEqual(second, { skipped: true });
  release();
  const firstRes = await first;
  assert.equal(firstRes.ok, true);
  assert.equal(calls, 1);
  assert.equal(inFlight, null);
  assert.equal(notifications.length, 1);
  assert.equal(notifications[0].type, 'warning');
});

test('runAcknowledgeReminderAction rejects invalid reminderId without calling backend', async () => {
  let called = false;
  const notifications = [];
  const res = await runAcknowledgeReminderAction({
    reminderId: '../bad',
    isInFlight: () => false,
    setInFlight: () => {},
    invokeCallable: async () => {
      called = true;
      return {};
    },
    notify: (type, message) => notifications.push({ type, message }),
  });
  assert.equal(res.ok, false);
  assert.equal(called, false);
  assert.equal(notifications[0].type, 'error');
});
