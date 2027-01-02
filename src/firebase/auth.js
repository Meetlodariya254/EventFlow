// Real Firebase Auth Implementation
import {
  createUserWithEmailAndPassword,
  signInWithEmailAndPassword,
  signOut,
  onAuthStateChanged,
  updateProfile as fbUpdateProfile,
  updatePassword as fbUpdatePassword,
  reauthenticateWithCredential,
  EmailAuthProvider,
  sendPasswordResetEmail,
  confirmPasswordReset,
  verifyPasswordResetCode,
} from 'firebase/auth';
import { doc, setDoc, getDoc } from 'firebase/firestore';
import { auth, db } from './config';
import { requestPasswordReset, performPasswordReset } from '../utils/passwordReset';

// ── Sign Up ──────────────────────────────────────────────────────────────────
export const signUp = async (email, password, displayName) => {
  const credential = await createUserWithEmailAndPassword(auth, email, password);
  const user = credential.user;

  // Set display name on Firebase Auth profile
  await fbUpdateProfile(user, { displayName });

  // Create a Firestore user document
  await setDoc(doc(db, 'users', user.uid), {
    uid: user.uid,
    email,
    displayName,
    mobileNumber: '',
    createdAt: new Date().toISOString(),
  });

  return { uid: user.uid, email: user.email, displayName };
};

// ── Log In ───────────────────────────────────────────────────────────────────
export const logIn = async (email, password) => {
  const credential = await signInWithEmailAndPassword(auth, email, password);
  const user = credential.user;
  return { uid: user.uid, email: user.email, displayName: user.displayName };
};

// ── Log Out ──────────────────────────────────────────────────────────────────
export const logOut = async () => {
  await signOut(auth);
};

// ── Auth State Listener ──────────────────────────────────────────────────────
export const onAuthChange = (callback) => {
  return onAuthStateChanged(auth, async (firebaseUser) => {
    if (!firebaseUser) {
      callback(null);
      return;
    }

    // Merge Firestore profile data (mobileNumber, etc.) into the user object
    try {
      const userRef = doc(db, 'users', firebaseUser.uid);
      const userDoc = await getDoc(userRef);
      let profileData = {};
      if (userDoc.exists()) {
        profileData = userDoc.data();
      } else {
        profileData = {
          uid: firebaseUser.uid,
          email: firebaseUser.email || '',
          displayName: firebaseUser.displayName || '',
          mobileNumber: '',
          createdAt: new Date().toISOString(),
        };
        await setDoc(userRef, profileData, { merge: true });
      }
      // Never expose provider credentials in global React auth state.
      const safeProfileData = { ...profileData };
      delete safeProfileData.greenApiInstanceId;
      delete safeProfileData.greenApiToken;
      callback({
        uid: firebaseUser.uid,
        email: firebaseUser.email,
        displayName: firebaseUser.displayName || safeProfileData.displayName || '',
        mobileNumber: safeProfileData.mobileNumber || '',
        ...safeProfileData,
      });
    } catch (error) {
      const rawCode = typeof error?.code === 'string' ? error.code.trim() : '';
      const rawName = typeof error?.name === 'string' ? error.name.trim() : '';
      const safeCode = /^[a-z0-9_./-]{1,64}$/i.test(rawCode)
        ? rawCode
        : /^[a-z0-9_-]{1,64}$/i.test(rawName)
          ? rawName
          : 'unknown_error';
      console.warn('Unable to sync user profile during auth state change:', safeCode);
      callback({
        uid: firebaseUser.uid,
        email: firebaseUser.email,
        displayName: firebaseUser.displayName || '',
      });
    }
  });
};

// ── Password Reset (Send Email) ──────────────────────────────────────────────
export const sendPasswordResetLink = async (email) => {
  return requestPasswordReset(
    (normalizedEmail) => sendPasswordResetEmail(auth, normalizedEmail),
    email
  );
};

// ── Password Reset (Complete) ────────────────────────────────────────────────
export const completePasswordReset = async (_email, tokenOrCode, newPassword) => {
  // tokenOrCode must be the real oobCode from Firebase's password-reset email link
  return performPasswordReset(
    (code) => verifyPasswordResetCode(auth, code),
    (code, password) => confirmPasswordReset(auth, code, password),
    tokenOrCode,
    newPassword
  );
};

// ── Update Password ──────────────────────────────────────────────────────────
export const updateUserPassword = async (email, currentPassword, newPassword) => {
  const user = auth.currentUser;
  if (!user) throw new Error('No logged in user');

  // Re-authenticate first (required by Firebase for sensitive operations)
  const credential = EmailAuthProvider.credential(email, currentPassword);
  await reauthenticateWithCredential(user, credential);
  await fbUpdatePassword(user, newPassword);
};

// ── Update Profile ───────────────────────────────────────────────────────────
export const updateUserProfile = async (uid, updates) => {
  const user = auth.currentUser;
  if (!user) throw new Error('No logged in user');

  // Update Firebase Auth display name if provided
  if (updates.displayName) {
    await fbUpdateProfile(user, { displayName: updates.displayName });
  }

  // Merge updates into Firestore user document
  const userRef = doc(db, 'users', uid);
  await setDoc(userRef, { ...updates, uid }, { merge: true });
};
