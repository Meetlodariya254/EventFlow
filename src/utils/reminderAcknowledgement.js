// Pure frontend helpers for secure reminder acknowledgement UX (Stage A5.2.8.1).
// Zero external dependencies; compatible with Vite bundles and Node.js unit testing.

const SAFE_REMINDER_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

export function mapAcknowledgementResult(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return {
      ok: false,
      toastType: 'error',
      message: 'Could not confirm reminder status. Please refresh and try again.',
    };
  }

  if (
    data.acknowledged === true &&
    data.status === 'cancelled' &&
    data.cancelled === true &&
    data.voiceCallStatus === 'skipped'
  ) {
    return {
      ok: true,
      toastType: 'success',
      message: 'Reminder acknowledged. Automated voice call cancelled.',
    };
  }

  if (
    data.acknowledged === true &&
    data.status === 'already_acknowledged' &&
    data.cancelled === false &&
    data.voiceCallStatus === 'skipped'
  ) {
    return {
      ok: true,
      toastType: 'info',
      message: 'This reminder was already acknowledged. No voice call is pending.',
    };
  }

  if (
    data.acknowledged === true &&
    data.status === 'already_dispatched' &&
    data.cancelled === false &&
    (data.voiceCallStatus === 'calling' ||
      data.voiceCallStatus === 'dispatch_unknown' ||
      data.voiceCallStatus === 'called' ||
      data.voiceCallStatus === 'failed')
  ) {
    if (data.voiceCallStatus === 'calling') {
      return {
        ok: true,
        toastType: data.alreadyAcknowledged === true ? 'info' : 'warning',
        message:
          data.alreadyAcknowledged === true
            ? 'This reminder was already acknowledged. A voice call is already in progress.'
            : 'Reminder acknowledged, but a voice call is already in progress and could not be cancelled.',
      };
    }
    if (data.voiceCallStatus === 'dispatch_unknown') {
      return {
        ok: true,
        toastType: data.alreadyAcknowledged === true ? 'info' : 'warning',
        message:
          data.alreadyAcknowledged === true
            ? 'This reminder was already acknowledged. Voice call status could not be confirmed.'
            : 'Reminder acknowledged, but a voice call may have already been initiated and could not be confirmed cancelled.',
      };
    }
    if (data.alreadyAcknowledged === true) {
      return {
        ok: true,
        toastType: 'info',
        message: 'This reminder was already acknowledged. The voice call had already been attempted.',
      };
    }
    return {
      ok: true,
      toastType: 'warning',
      message: 'Reminder acknowledged, but the voice call was already attempted and could not be cancelled.',
    };
  }

  return {
    ok: false,
    toastType: 'error',
    message: 'Could not confirm reminder cancellation. Please refresh and check its status.',
  };
}

export function mapAcknowledgementError(err) {
  const rawCode = typeof err?.code === 'string' ? err.code : '';
  const code = rawCode.startsWith('functions/') ? rawCode.slice('functions/'.length) : rawCode;

  switch (code) {
    case 'unauthenticated':
      return 'Please sign in again to acknowledge this reminder.';
    case 'not-found':
      return 'This reminder could not be found or is no longer available.';
    case 'permission-denied':
      return 'You do not have permission to acknowledge this reminder.';
    case 'invalid-argument':
      return 'Invalid reminder request. Please refresh and try again.';
    case 'failed-precondition':
      return 'This reminder cannot be acknowledged in its current state.';
    case 'resource-exhausted':
      return 'Too many requests. Please wait a moment and try again.';
    case 'deadline-exceeded':
    case 'unavailable':
      return 'The service is temporarily unavailable. Please try again.';
    default:
      return 'Failed to acknowledge reminder. Please try again.';
  }
}

export async function runAcknowledgeReminderAction({
  reminderId,
  isInFlight,
  setInFlight,
  invokeCallable,
  notify,
}) {
  if (isInFlight()) {
    return { skipped: true };
  }

  if (typeof reminderId !== 'string' || !SAFE_REMINDER_ID_RE.test(reminderId)) {
    notify('error', 'Invalid reminder request. Please refresh and try again.');
    return { ok: false, error: 'invalid-argument' };
  }

  setInFlight(reminderId);
  try {
    const data = await invokeCallable(reminderId);
    const mapped = mapAcknowledgementResult(data);
    notify(mapped.toastType, mapped.message);
    return { ok: mapped.ok, result: mapped };
  } catch (err) {
    const message = mapAcknowledgementError(err);
    notify('error', message);
    return { ok: false, error: message };
  } finally {
    setInFlight(null);
  }
}
