import type { Express } from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/**
 * NotebookLM export route extracted from server.ts bootstrap (behaviour-preserving).
 */
export function registerNotebookRoutes(app: Express): void {
  app.post('/api/notebooklm/export', async (req, res) => {
    const body = (req.body ?? {}) as {
      accessToken?: string;
      notebookTitle?: string;
      sourceTitle?: string;
      flowMarkdownContent?: string;
      articleUrl?: string;
      articleTitle?: string;
    };

    const bodyToken = String(body.accessToken || '').trim();
    const customTokenHeader = String(req.headers['x-google-access-token'] || '').trim();
    const authHeader = String(req.headers.authorization || '');
    const match = authHeader.match(/^Bearer\s+(.+)$/i);
    const accessToken = bodyToken || customTokenHeader || match?.[1]?.trim() || '';

    if (!accessToken) {
      res.status(401).json({
        error: 'Brak tokenu OAuth Google. Połącz konto Google, aby wysłać skrypt.',
        code: 'TOKEN_MISSING',
      });
      return;
    }

    const notebookTitle = String(body.notebookTitle || '').trim();
    const sourceTitle = String(body.sourceTitle || 'Scenariusz 9:16 (Pixabay & Pexels)').trim();
    const flowMarkdownContent = String(body.flowMarkdownContent || '').trim();
    const articleUrl = String(body.articleUrl || '').trim();
    const articleTitle = String(body.articleTitle || 'Artykuł źródłowy Bankier.pl').trim();

    if (!notebookTitle || !flowMarkdownContent) {
      res.status(400).json({
        error: 'Wymagane pola: notebookTitle oraz flowMarkdownContent.',
      });
      return;
    }

    let projectId = '';
    try {
      const cfgRaw = fs.readFileSync(
        path.join(__dirname, 'firebase-applet-config.json'),
        'utf-8',
      );
      const cfg = JSON.parse(cfgRaw) as { projectId?: string };
      projectId = String(cfg.projectId || '').trim();
    } catch {
      projectId = '';
    }

    const baseHeaders: Record<string, string> = {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
    };
    let activeGoogleHeaders: Record<string, string> = projectId
      ? { ...baseHeaders, 'x-goog-user-project': projectId }
      : { ...baseHeaders };

    const parseGoogleErrorDetails = async (resp: Response): Promise<string> => {
      const raw = await resp.text().catch(() => '');
      try {
        const parsed = JSON.parse(raw) as { error?: { message?: string } };
        return parsed.error?.message || raw;
      } catch {
        return raw;
      }
    };

    try {
      // 1. Always create a new dedicated notebook for each generated script
      let createRes = await fetch('https://notebook.googleapis.com/v1/notebooks', {
        method: 'POST',
        headers: activeGoogleHeaders,
        body: JSON.stringify({ display_name: notebookTitle }),
      });

      // If x-goog-user-project triggers 403 (e.g. API disabled on applet Firebase project), retry without header
      if (createRes.status === 403 && projectId) {
        const retryRes = await fetch('https://notebook.googleapis.com/v1/notebooks', {
          method: 'POST',
          headers: baseHeaders,
          body: JSON.stringify({ display_name: notebookTitle }),
        });
        if (retryRes.ok || retryRes.status !== 403) {
          createRes = retryRes;
          activeGoogleHeaders = baseHeaders;
        }
      }

      if (!createRes.ok) {
        const detail = await parseGoogleErrorDetails(createRes);
        if (createRes.status === 401) {
          res.status(401).json({
            error: 'Sesja Google wygasła (401). Połącz ponownie konto Google, aby zapisać notatnik.',
            code: 'TOKEN_EXPIRED',
          });
          return;
        }
        if (createRes.status === 403) {
          res.status(403).json({
            error: `Brak dostępu lub wyłączone API notebook.googleapis.com w projekcie GCP (${projectId || 'brak ID'}). Możesz zapisać skrypt jako Google Doc do importu w NotebookLM. Szczegóły: ${detail}`,
            code: 'API_FORBIDDEN',
            needsFallback: true,
          });
          return;
        }
        if (createRes.status === 404) {
          res.status(404).json({
            error: `NotebookLM API zwróciło 404 (otwórz raz notebooklm.google.com na tym koncie lub sprawdź aktywację Gemini Notebook API). W międzyczasie możesz użyć zapisu Google Doc. Szczegóły: ${detail}`,
            code: 'NOTEBOOKLM_NOT_FOUND',
            needsFallback: true,
          });
          return;
        }
        res.status(502).json({
          error: `Błąd tworzenia notatnika w NotebookLM (${createRes.status}): ${detail}`,
          code: 'NOTEBOOK_CREATE_FAILED',
          needsFallback: true,
        });
        return;
      }

      const created = (await createRes.json()) as {
        name?: string;
        notebookId?: string;
        display_name?: string;
        displayName?: string;
      };
      const notebookName =
        created.name || (created.notebookId ? `notebooks/${created.notebookId}` : '');
      const notebookId =
        created.notebookId || notebookName.replace(/^notebooks\//, '');

      if (!notebookName || !notebookId) {
        res.status(502).json({
          error: 'NotebookLM API nie zwróciło identyfikatora nowego notatnika.',
          needsFallback: true,
        });
        return;
      }

      // 2. Add the structured 9:16 Stock Short production source
      const textSourceRes = await fetch(
        `https://notebook.googleapis.com/v1/${notebookName}/sources`,
        {
          method: 'POST',
          headers: activeGoogleHeaders,
          body: JSON.stringify({
            display_name: sourceTitle,
            text_content: {
              content: flowMarkdownContent,
            },
          }),
        },
      );

      if (!textSourceRes.ok) {
        const detail = await parseGoogleErrorDetails(textSourceRes);
        res.status(textSourceRes.status === 401 ? 401 : 502).json({
          error: `Utworzono notatnik, ale nie udało się dodać źródła skryptu (${textSourceRes.status}): ${detail}`,
          code: textSourceRes.status === 401 ? 'TOKEN_EXPIRED' : 'SOURCE_ADD_FAILED',
          needsFallback: textSourceRes.status !== 401,
        });
        return;
      }

      let sourceCount = 1;
      let articleSourceAdded = false;
      let warning: string | undefined;

      // 3. Optionally add the Bankier.pl article URL as a second web source (non-fatal)
      if (/^https?:\/\//i.test(articleUrl)) {
        try {
          const webSourceRes = await fetch(
            `https://notebook.googleapis.com/v1/${notebookName}/sources`,
            {
              method: 'POST',
              headers: activeGoogleHeaders,
              body: JSON.stringify({
                display_name: articleTitle.slice(0, 120),
                web_content: {
                  url: articleUrl,
                },
              }),
            },
          );
          if (webSourceRes.ok) {
            sourceCount += 1;
            articleSourceAdded = true;
          } else {
            warning = 'Notatnik i skrypt zapisano poprawnie, ale nie udało się dołączyć linku artykułu jako drugiego źródła web.';
          }
        } catch {
          warning = 'Notatnik i skrypt zapisano poprawnie, ale nie udało się dołączyć linku artykułu jako drugiego źródła web.';
        }
      }

      res.json({
        notebookId,
        notebookTitle: created.display_name || created.displayName || notebookTitle,
        notebookUrl: `https://notebooklm.google.com/notebook/${notebookId}`,
        syncedAt: new Date().toISOString(),
        sourceCount,
        articleSourceAdded,
        ...(warning ? { warning } : {}),
      });
    } catch (err) {
      res.status(502).json({
        error:
          err instanceof Error
            ? `Błąd połączenia z NotebookLM API: ${err.message}`
            : 'Błąd połączenia z NotebookLM API.',
        needsFallback: true,
      });
    }
  });
}
