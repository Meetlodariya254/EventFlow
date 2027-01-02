// Authenticated Cloud Functions client wrappers for per-user WhatsApp configuration.
// Never reads or writes Green API credentials directly in Firestore.
import { httpsCallable } from 'firebase/functions';
import { functions } from './config';

const setConfigFn = httpsCallable(functions, 'setWhatsAppConfig');
const getStatusFn = httpsCallable(functions, 'getWhatsAppConfigStatus');
const clearConfigFn = httpsCallable(functions, 'clearWhatsAppConfig');

export const fetchWhatsAppConfigStatus = async () => {
  const result = await getStatusFn();
  return result.data;
};

export const saveWhatsAppConfig = async ({ instanceId, apiToken }) => {
  const result = await setConfigFn({
    instanceId: String(instanceId || '').trim(),
    apiToken: String(apiToken || '').trim(),
  });
  return result.data;
};

export const removeWhatsAppConfig = async () => {
  const result = await clearConfigFn();
  return result.data;
};
