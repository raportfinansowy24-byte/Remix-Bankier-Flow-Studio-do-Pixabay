# Google Sign-In and Gemini Notebook API setup

This application uses Firebase Authentication with Google popup sign-in. The OAuth flow requests two scopes:

- `https://www.googleapis.com/auth/drive.file` for the existing Google Drive backup/export features.
- `https://www.googleapis.com/auth/notebook` for creating Gemini Notebook API notebooks and sources.

## Firebase Authentication

In Firebase Console, open project `gen-lang-client-0940774795`:

1. Authentication → Settings → Authorized domains.
2. Add the exact production hostname: `remix-bankier-flow-studio-do-pixabay-production.up.railway.app` (hostname only; no scheme or path).
3. Keep the existing AI Studio hostname(s); do not replace the list.
4. Authentication → Sign-in method: verify Google is enabled.

If a custom production domain is attached to Railway, add that hostname too. Preview deployment hostnames must be added separately when they need sign-in.

## Google Auth Platform / Cloud project

The Gemini Notebook API is currently documented as a Public Preview for personal Google Accounts; Google Workspace accounts are not supported during this preview.

In the Google Cloud project associated with the OAuth consent screen/client:

1. Enable the Gemini Notebook API: `notebook.googleapis.com`.
2. Google Auth Platform → Data Access: add `https://www.googleapis.com/auth/notebook` to the scopes requested by the app.
3. Confirm the OAuth consent screen is configured for the intended audience and that the signing-in account is permitted while the app is in Testing.
4. Use a personal Google Account that has opened `https://notebook.google.com` at least once.

The app already reads Firebase config from `firebase-applet-config.json` and supports optional `VITE_FIREBASE_*` overrides. Do not create a second Firebase project or replace these values merely to add the Railway hostname.

## Verification after deployment

1. Open the production Railway URL in a fresh browser session.
2. Sign in with Google and accept both Drive and Notebook scopes.
3. Confirm the app receives an OAuth access token (the token is held in memory only).
4. Export one test script. Verify `POST /api/notebooklm/export` returns a notebook ID and source count.
5. Verify the notebook and script source appear in NotebookLM.
6. Verify Google Drive upload still works.

Expected API failures:
- Firebase `auth/unauthorized-domain`: production hostname is missing from Firebase Authorized domains.
- Notebook API 403: missing notebook scope, API not enabled, unsupported Workspace account, or missing project/quota permissions.
- Notebook API 404 mentioning account not found: the Google account has not opened NotebookLM once.

Do not put OAuth access tokens, client secrets, or service-account credentials in Vite variables or source control. The access token must remain transient and must not be logged.
