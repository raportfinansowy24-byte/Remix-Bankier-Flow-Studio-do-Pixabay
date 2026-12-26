import { initializeApp, getApps } from 'firebase/app';
import {
  getAuth,
  signInWithPopup,
  GoogleAuthProvider,
  onAuthStateChanged,
  type Auth,
  type User,
} from 'firebase/auth';
import defaultFirebaseConfig from '../../firebase-applet-config.json';

// Google Drive is used for file storage; Gemini Notebook API requires the
// separate "notebook" scope. Both are requested in the same incremental OAuth
// consent flow so existing Drive functionality remains available.
export const SCOPES = [
  'https://www.googleapis.com/auth/drive.file',
  'https://www.googleapis.com/auth/notebook',
];

const envOverrides = {
  apiKey: import.meta.env.VITE_FIREBASE_API_KEY?.trim() || '',
  authDomain: import.meta.env.VITE_FIREBASE_AUTH_DOMAIN?.trim() || '',
  projectId: import.meta.env.VITE_FIREBASE_PROJECT_ID?.trim() || '',
  storageBucket: import.meta.env.VITE_FIREBASE_STORAGE_BUCKET?.trim() || '',
  messagingSenderId: import.meta.env.VITE_FIREBASE_MESSAGING_SENDER_ID?.trim() || '',
  appId: import.meta.env.VITE_FIREBASE_APP_ID?.trim() || '',
};

const firebaseConfig = {
  ...defaultFirebaseConfig,
  ...(envOverrides.apiKey ? { apiKey: envOverrides.apiKey } : {}),
  ...(envOverrides.authDomain ? { authDomain: envOverrides.authDomain } : {}),
  ...(envOverrides.projectId ? { projectId: envOverrides.projectId } : {}),
  ...(envOverrides.storageBucket ? { storageBucket: envOverrides.storageBucket } : {}),
  ...(envOverrides.messagingSenderId
    ? { messagingSenderId: envOverrides.messagingSenderId }
    : {}),
  ...(envOverrides.appId ? { appId: envOverrides.appId } : {}),
};

let cachedAuth: Auth | null = null;

function getFirebaseAuth(): Auth {
  if (cachedAuth) return cachedAuth;
  const app = getApps().length > 0 ? getApps()[0] : initializeApp(firebaseConfig);
  cachedAuth = getAuth(app);
  return cachedAuth;
}

function buildGoogleProvider(options?: {
  loginHint?: string | null;
  forceAccountChooser?: boolean;
}): GoogleAuthProvider {
  const provider = new GoogleAuthProvider();
  for (const scope of SCOPES) {
    provider.addScope(scope);
  }
  const params: Record<string, string> = {
    include_granted_scopes: 'true',
  };
  const hint = options?.loginHint?.trim();
  if (hint && !options?.forceAccountChooser) {
    params.login_hint = hint;
  } else {
    params.prompt = 'select_account';
  }
  provider.setCustomParameters(params);
  return provider;
}

let isSigningIn = false;
// Keep OAuth access token strictly in memory (never localStorage/sessionStorage).
let cachedAccessToken: string | null = null;
let rememberedEmail: string | null = null;

export interface GoogleAuthDiagnostics {
  currentOrigin: string;
  currentHostname: string;
  authDomain: string;
  projectId: string;
}

export function getAuthStatusDiagnostics(): GoogleAuthDiagnostics {
  const currentOrigin =
    typeof window !== 'undefined' ? window.location.origin : '';
  const currentHostname =
    typeof window !== 'undefined' ? window.location.hostname : '';
  return {
    currentOrigin,
    currentHostname,
    authDomain: firebaseConfig.authDomain || '',
    projectId: firebaseConfig.projectId || '',
  };
}

export function formatGoogleAuthError(error: unknown): Error {
  const errObj = error as { code?: unknown; message?: unknown } | null;
  const code = typeof errObj?.code === 'string' ? errObj.code : '';
  const rawMessage =
    error instanceof Error
      ? error.message
      : typeof errObj?.message === 'string'
      ? errObj.message
      : String(error || 'Nieznany błąd logowania Google.');
  const diag = getAuthStatusDiagnostics();
  const hostLabel = diag.currentHostname || 'ta domena';

  if (
    code === 'auth/unauthorized-domain' ||
    rawMessage.includes('auth/unauthorized-domain')
  ) {
    return new Error(
      `Domena „${hostLabel}” nie jest dodana w Firebase Authentication. Wejdź w Firebase Console (projekt ${diag.projectId || 'gen-lang-client-0940774795'}) → Authentication → Settings → Authorized domains i dodaj: ${hostLabel}`,
    );
  }

  if (code === 'auth/popup-blocked' || rawMessage.includes('auth/popup-blocked')) {
    return new Error(
      'Przeglądarka zablokowała okno logowania Google. Zezwól na wyskakujące okna (pop-ups) dla tej strony i kliknij Zaloguj ponownie.',
    );
  }

  if (
    code === 'auth/popup-closed-by-user' ||
    rawMessage.includes('auth/popup-closed-by-user')
  ) {
    return new Error(
      'Okno logowania Google zostało zamknięte przed zakończeniem autoryzacji. Spróbuj ponownie.',
    );
  }

  if (
    code === 'auth/cancelled-popup-request' ||
    rawMessage.includes('auth/cancelled-popup-request')
  ) {
    return new Error(
      'Poprzednie okno logowania Google zostało anulowane — kliknij przycisk logowania jeszcze raz.',
    );
  }

  if (
    code === 'auth/operation-not-allowed' ||
    rawMessage.includes('auth/operation-not-allowed')
  ) {
    return new Error(
      `Logowanie Google nie jest włączone w Firebase Authentication dla projektu ${diag.projectId || ''}. Włącz dostawcę Google w Firebase Console → Authentication → Sign-in method.`,
    );
  }

  if (
    code === 'auth/network-request-failed' ||
    rawMessage.includes('auth/network-request-failed')
  ) {
    return new Error(
      'Błąd połączenia sieciowego z Firebase/Google Auth. Sprawdź internet lub wyłącz blokadę trackerów dla okien logowania Google.',
    );
  }

  if (
    code === 'auth/invalid-api-key' ||
    rawMessage.includes('auth/invalid-api-key') ||
    rawMessage.includes('API key not valid')
  ) {
    return new Error(
      'Nieprawidłowa konfiguracja klucza Firebase API dla tej instancji. Sprawdź firebase-applet-config.json lub zmienne VITE_FIREBASE_*.',
    );
  }

  return error instanceof Error ? error : new Error(rawMessage);
}

export function initGoogleAuth(
  onAuthSuccess?: (user: User, token: string) => void,
  onAuthNeedToken?: (user: User | null) => void,
) {
  try {
    const auth = getFirebaseAuth();
    return onAuthStateChanged(auth, (user: User | null) => {
      rememberedEmail = user?.email ?? null;
      if (user && cachedAccessToken) {
        onAuthSuccess?.(user, cachedAccessToken);
      } else if (!isSigningIn) {
        cachedAccessToken = null;
        onAuthNeedToken?.(user);
      }
    });
  } catch {
    onAuthNeedToken?.(null);
    return () => {};
  }
}

export async function signInWithGoogleDrive(options?: {
  forceAccountChooser?: boolean;
}): Promise<{
  user: User;
  accessToken: string;
}> {
  try {
    isSigningIn = true;
    const auth = getFirebaseAuth();
    const loginHint = auth.currentUser?.email || rememberedEmail || null;
    const provider = buildGoogleProvider({
      loginHint,
      forceAccountChooser: options?.forceAccountChooser,
    });
    const result = await signInWithPopup(auth, provider);
    const credential = GoogleAuthProvider.credentialFromResult(result);
    if (!credential?.accessToken) {
      throw new Error(
        'Nie udało się uzyskać tokenu dostępu Google. Zaakceptuj wymagane uprawnienia Dysku i NotebookLM w oknie logowania.',
      );
    }
    cachedAccessToken = credential.accessToken;
    rememberedEmail = result.user.email ?? rememberedEmail;
    return { user: result.user, accessToken: cachedAccessToken };
  } catch (err) {
    throw formatGoogleAuthError(err);
  } finally {
    isSigningIn = false;
  }
}

export function getCachedDriveToken(): string | null {
  return cachedAccessToken;
}

export function getRememberedGoogleEmail(): string | null {
  return rememberedEmail;
}

export function clearCachedDriveToken(): void {
  cachedAccessToken = null;
}

export async function signOutGoogleDrive(): Promise<void> {
  cachedAccessToken = null;
  rememberedEmail = null;
  try {
    const auth = getFirebaseAuth();
    await auth.signOut();
  } catch {
    // Ignore sign-out errors in restricted iframe environments
  }
}
