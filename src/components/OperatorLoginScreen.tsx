import { type FormEvent, useState } from 'react';
import { Eye, EyeOff, Lock, LogIn, Moon, ShieldAlert, Sun } from 'lucide-react';
import { setOperatorSessionToken } from '../utils/apiFetch.ts';

interface OperatorLoginScreenProps {
  configured: boolean;
  serverError: string | null;
  sessionExpired: boolean;
  theme: 'light' | 'dark';
  onToggleTheme: () => void;
  onAuthenticated: (username: string) => void;
}

export function OperatorLoginScreen({
  configured,
  serverError,
  sessionExpired,
  theme,
  onToggleTheme,
  onAuthenticated,
}: OperatorLoginScreenProps) {
  const [username, setUsername] = useState('operator');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleSubmit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (submitting || !configured) return;

    const trimmedPassword = password;
    if (!trimmedPassword) {
      setError('Wpisz hasło operatora.');
      return;
    }

    setSubmitting(true);
    setError(null);

    try {
      const res = await fetch('/api/auth/login', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          username: username.trim() || 'operator',
          password: trimmedPassword,
        }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        authenticated?: boolean;
        username?: string;
        sessionToken?: string;
        error?: string;
      };

      if (!res.ok || !data.authenticated) {
        setError(data.error || `Logowanie nie powiodło się (HTTP ${res.status}).`);
        return;
      }

      setOperatorSessionToken(data.sessionToken ?? null);
      setPassword('');
      setShowPassword(false);
      onAuthenticated(data.username || username.trim() || 'operator');
    } catch {
      setError('Nie udało się połączyć z serwerem logowania. Spróbuj ponownie.');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="min-h-screen bg-[#F7F9FC] dark:bg-[#0B101B] text-slate-900 dark:text-slate-100 flex flex-col transition-colors">
      <header className="w-full px-4 sm:px-6 h-14 flex items-center justify-between border-b border-slate-200/80 dark:border-slate-800/80 bg-white/90 dark:bg-[#0F1623]/90 backdrop-blur-md">
        <div className="text-[15px] font-display font-bold tracking-tight flex items-center gap-2">
          <span className="w-2 h-2 rounded-xs bg-emerald-600 dark:bg-emerald-500 shrink-0" aria-hidden="true" />
          <span>Bankier Stock Studio</span>
        </div>
        <button
          type="button"
          onClick={onToggleTheme}
          aria-label={theme === 'dark' ? 'Przełącz na tryb jasny' : 'Przełącz na tryb ciemny'}
          title={theme === 'dark' ? 'Tryb jasny' : 'Tryb ciemny'}
          className="w-9 h-9 inline-flex items-center justify-center text-slate-600 dark:text-slate-300 bg-[#F7F9FC] dark:bg-[#0B101B] border border-slate-200/80 dark:border-slate-700/80 hover:bg-slate-100 dark:hover:bg-slate-800 hover:text-slate-900 dark:hover:text-white rounded-lg transition-colors shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-600"
        >
          {theme === 'dark' ? (
            <Sun className="w-4 h-4 text-amber-400" />
          ) : (
            <Moon className="w-4 h-4" />
          )}
        </button>
      </header>

      <main className="flex-1 flex items-center justify-center px-4 py-12">
        <div className="w-full max-w-md bg-white dark:bg-[#0F1623] border border-slate-200/80 dark:border-slate-800/80 rounded-2xl p-6 sm:p-8 shadow-sm space-y-6">
          <div className="space-y-2">
            <div className="w-10 h-10 rounded-xl bg-emerald-50 dark:bg-emerald-950/50 border border-emerald-200/70 dark:border-emerald-800/60 flex items-center justify-center text-emerald-700 dark:text-emerald-400">
              <Lock className="w-5 h-5" />
            </div>
            <h1 className="text-xl font-display font-bold tracking-tight text-slate-900 dark:text-slate-100">
              Logowanie operatora
            </h1>
            <p className="text-sm text-slate-600 dark:text-slate-400 leading-relaxed">
              Zaloguj się, aby uzyskać dostęp do panelu Bankier Stock Studio, generatora skryptów i montażu wideo.
            </p>
          </div>

          {!configured && (
            <div
              role="alert"
              className="rounded-xl border border-amber-300/80 dark:border-amber-800/80 bg-amber-50 dark:bg-amber-950/40 p-3.5 text-xs text-amber-900 dark:text-amber-200 flex items-start gap-2.5 leading-relaxed"
            >
              <ShieldAlert className="w-4 h-4 shrink-0 mt-0.5 text-amber-700 dark:text-amber-400" />
              <div className="space-y-1.5">
                <p className="font-semibold">Dostęp tymczasowo zablokowany (brak hasła serwera)</p>
                <p>
                  {serverError || 'Logowanie operatora nie jest skonfigurowane po stronie serwera.'}
                </p>
                <p>
                  Aby odblokować logowanie, ustaw zmienną środowiskową{' '}
                  <code className="font-mono font-semibold bg-amber-100/80 dark:bg-amber-900/50 px-1 py-0.5 rounded">
                    OPERATOR_PASSWORD
                  </code>{' '}
                  w panelu <strong>Secrets</strong> (AI Studio) lub <strong>Variables</strong> (Railway), a następnie zrestartuj i odśwież stronę.
                </p>
                <button
                  type="button"
                  onClick={() => window.location.reload()}
                  className="mt-1 inline-flex items-center px-2.5 py-1 rounded-md border border-amber-400/80 dark:border-amber-700 bg-white/80 dark:bg-amber-950/60 font-semibold text-amber-900 dark:text-amber-200 hover:bg-amber-100 dark:hover:bg-amber-900/60 transition-colors"
                >
                  Sprawdź ponownie
                </button>
              </div>
            </div>
          )}

          {configured && sessionExpired && (
            <div
              role="status"
              className="rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900/70 px-3.5 py-2.5 text-xs text-slate-700 dark:text-slate-300"
            >
              Twoja sesja wygasła lub została zakończona. Zaloguj się ponownie, aby kontynuować.
            </div>
          )}

          {error && (
            <div
              role="alert"
              className="rounded-xl border border-rose-200 dark:border-rose-900/70 bg-rose-50 dark:bg-rose-950/40 px-3.5 py-2.5 text-xs text-rose-800 dark:text-rose-200"
            >
              {error}
            </div>
          )}

          <form onSubmit={(e) => void handleSubmit(e)} className="space-y-4">
            <div className="space-y-1.5">
              <label
                htmlFor="operator-username"
                className="block text-xs font-semibold text-slate-700 dark:text-slate-300"
              >
                Login operatora
              </label>
              <input
                id="operator-username"
                name="username"
                type="text"
                autoComplete="username"
                value={username}
                onChange={(e) => setUsername(e.target.value)}
                disabled={!configured || submitting}
                className="w-full h-10 px-3 rounded-lg bg-[#F7F9FC] dark:bg-[#0B101B] border border-slate-200 dark:border-slate-700 text-sm text-slate-900 dark:text-slate-100 placeholder:text-slate-400 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-600 disabled:opacity-60"
                placeholder="operator"
              />
            </div>

            <div className="space-y-1.5">
              <label
                htmlFor="operator-password"
                className="block text-xs font-semibold text-slate-700 dark:text-slate-300"
              >
                Hasło
              </label>
              <div className="relative">
                <input
                  id="operator-password"
                  name="password"
                  type={showPassword ? 'text' : 'password'}
                  autoComplete="current-password"
                  required
                  autoFocus
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  disabled={!configured || submitting}
                  className="w-full h-10 pl-3 pr-10 rounded-lg bg-[#F7F9FC] dark:bg-[#0B101B] border border-slate-200 dark:border-slate-700 text-sm text-slate-900 dark:text-slate-100 placeholder:text-slate-400 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-600 disabled:opacity-60"
                  placeholder="Wpisz hasło operatora"
                />
                <button
                  type="button"
                  onClick={() => setShowPassword((prev) => !prev)}
                  disabled={!configured || submitting}
                  aria-label={showPassword ? 'Ukryj hasło' : 'Pokaż hasło'}
                  aria-pressed={showPassword}
                  title={showPassword ? 'Ukryj hasło' : 'Pokaż hasło'}
                  className="absolute right-1.5 top-1/2 -translate-y-1/2 w-7 h-7 inline-flex items-center justify-center rounded-md text-slate-500 dark:text-slate-400 hover:text-slate-800 dark:hover:text-slate-200 hover:bg-slate-200/60 dark:hover:bg-slate-800 transition-colors disabled:opacity-50 disabled:cursor-not-allowed focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-600"
                >
                  {showPassword ? (
                    <EyeOff className="w-4 h-4" />
                  ) : (
                    <Eye className="w-4 h-4" />
                  )}
                </button>
              </div>
            </div>

            <button
              type="submit"
              disabled={!configured || submitting}
              className="w-full h-10 inline-flex items-center justify-center gap-2 rounded-lg bg-slate-900 dark:bg-slate-100 hover:bg-slate-800 dark:hover:bg-white text-white dark:text-slate-950 text-sm font-semibold transition-colors disabled:opacity-50 disabled:cursor-not-allowed focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-600"
            >
              <LogIn className="w-4 h-4 shrink-0" />
              {submitting ? 'Logowanie...' : 'Zaloguj się'}
            </button>
          </form>
        </div>
      </main>
    </div>
  );
}
