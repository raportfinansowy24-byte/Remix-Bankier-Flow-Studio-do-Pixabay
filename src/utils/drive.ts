import {
  type AssembledVideoResult,
  type GeneratedScript,
  type VisualAsset,
} from '../types.ts';

export interface DriveUploadResult {
  rootFolderId: string;
  rootFolderWebViewLink: string;
  folderId: string;
  folderWebViewLink?: string;
  scriptFileId: string;
  scriptWebViewLink?: string;
  uploadedImages: Array<{ name: string; fileId: string; webViewLink?: string }>;
  skippedAssets: string[];
}

export interface DriveMp4UploadResult {
  rootFolderId: string;
  rootFolderWebViewLink: string;
  shortsFolderId: string;
  shortsFolderWebViewLink: string;
  videoFileId: string;
  videoWebViewLink: string;
  metadataFileId: string;
  metadataWebViewLink?: string;
  syncedAt: string;
}

export class DriveApiError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.name = 'DriveApiError';
    this.status = status;
  }
}

function sanitizeFilename(raw: string, maxLen = 42): string {
  return raw
    .replace(/[^a-zA-Z0-9ąęłńóśźżĄĘŁŃÓŚŹŻ ._-]+/g, ' ')
    .trim()
    .replace(/\s+/g, '_')
    .slice(0, maxLen) || 'skrypt';
}

function formatDriveTimestamp(date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}_${pad(date.getHours())}-${pad(date.getMinutes())}-${pad(date.getSeconds())}`;
}

function escapeDriveQueryValue(val: string): string {
  return val.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

async function createDriveFolder(
  accessToken: string,
  name: string,
  parentId?: string,
): Promise<{ id: string; webViewLink?: string }> {
  const body: Record<string, unknown> = {
    name,
    mimeType: 'application/vnd.google-apps.folder',
  };
  if (parentId) {
    body.parents = [parentId];
  }

  const res = await fetch(
    'https://www.googleapis.com/drive/v3/files?fields=id,webViewLink',
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    },
  );

  if (!res.ok) {
    const errText = await res.text();
    throw new DriveApiError(
      `Błąd tworzenia folderu '${name}' na Dysku Google (${res.status}): ${errText}`,
      res.status,
    );
  }

  return (await res.json()) as { id: string; webViewLink?: string };
}

export async function getOrCreateDriveFolder(
  accessToken: string,
  name: string,
  parentId?: string,
): Promise<{ id: string; webViewLink: string }> {
  const safeName = escapeDriveQueryValue(name);
  const parentClause = parentId
    ? ` and '${escapeDriveQueryValue(parentId)}' in parents`
    : '';
  const query = encodeURIComponent(
    `name = '${safeName}' and mimeType = 'application/vnd.google-apps.folder' and trashed = false${parentClause}`,
  );

  const searchRes = await fetch(
    `https://www.googleapis.com/drive/v3/files?q=${query}&spaces=drive&fields=files(id,name,webViewLink)`,
    {
      headers: { Authorization: `Bearer ${accessToken}` },
    },
  );

  if (searchRes.status === 401) {
    throw new DriveApiError(
      'Sesja Google Drive wygasła (401). Zaloguj się ponownie przez Google.',
      401,
    );
  }

  if (searchRes.ok) {
    const data = (await searchRes.json()) as {
      files?: Array<{ id: string; name: string; webViewLink?: string }>;
    };
    if (data.files && data.files.length > 0) {
      const found = data.files[0];
      return {
        id: found.id,
        webViewLink:
          found.webViewLink || `https://drive.google.com/drive/folders/${found.id}`,
      };
    }
  }

  const created = await createDriveFolder(accessToken, name, parentId);
  return {
    id: created.id,
    webViewLink:
      created.webViewLink || `https://drive.google.com/drive/folders/${created.id}`,
  };
}

export async function getOrCreateScriptsRootFolder(
  accessToken: string,
): Promise<string> {
  const folder = await getOrCreateDriveFolder(accessToken, 'srypty');
  return folder.id;
}

export async function getOrCreateShortsOutputFolder(
  accessToken: string,
): Promise<{
  rootFolderId: string;
  rootFolderWebViewLink: string;
  shortsFolderId: string;
  shortsFolderWebViewLink: string;
}> {
  const root = await getOrCreateDriveFolder(accessToken, 'srypty');
  const shorts = await getOrCreateDriveFolder(
    accessToken,
    'Gotowe_Shorty_MP4',
    root.id,
  );
  return {
    rootFolderId: root.id,
    rootFolderWebViewLink: root.webViewLink,
    shortsFolderId: shorts.id,
    shortsFolderWebViewLink: shorts.webViewLink,
  };
}

async function uploadMultipartFile(
  accessToken: string,
  metadata: {
    name: string;
    mimeType: string;
    description?: string;
    parents: string[];
  },
  blob: Blob,
): Promise<{ id: string; webViewLink?: string }> {
  const form = new FormData();
  form.append(
    'metadata',
    new Blob([JSON.stringify(metadata)], { type: 'application/json' }),
  );
  form.append('file', blob);

  const res = await fetch(
    'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,webViewLink',
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
      },
      body: form,
    },
  );

  if (!res.ok) {
    const errBody = await res.text();
    throw new DriveApiError(
      `Google Drive API error (${res.status}): ${errBody}`,
      res.status,
    );
  }

  return (await res.json()) as { id: string; webViewLink?: string };
}

async function uploadResumableFile(
  accessToken: string,
  metadata: {
    name: string;
    mimeType: string;
    description?: string;
    parents: string[];
  },
  blob: Blob,
): Promise<{ id: string; webViewLink?: string }> {
  const initRes = await fetch(
    'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&fields=id,webViewLink',
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json; charset=UTF-8',
        'X-Upload-Content-Type': metadata.mimeType,
        'X-Upload-Content-Length': String(blob.size),
      },
      body: JSON.stringify(metadata),
    },
  );

  if (!initRes.ok) {
    const errBody = await initRes.text();
    throw new DriveApiError(
      `Błąd inicjowania wysyłki MP4 na Dysk Google (${initRes.status}): ${errBody}`,
      initRes.status,
    );
  }

  const sessionUri = initRes.headers.get('Location');
  if (!sessionUri) {
    // Fallback to multipart if proxy strips Location header
    return uploadMultipartFile(accessToken, metadata, blob);
  }

  const uploadRes = await fetch(sessionUri, {
    method: 'PUT',
    headers: {
      'Content-Type': metadata.mimeType,
    },
    body: blob,
  });

  if (!uploadRes.ok) {
    const errBody = await uploadRes.text();
    throw new DriveApiError(
      `Błąd wysyłki pliku wideo na Dysk Google (${uploadRes.status}): ${errBody}`,
      uploadRes.status,
    );
  }

  return (await uploadRes.json()) as { id: string; webViewLink?: string };
}

function dataUrlToBlob(dataUrl: string): Blob {
  const commaIdx = dataUrl.indexOf(',');
  if (commaIdx === -1) {
    throw new Error('Nieprawidłowy format obrazu Data URL.');
  }
  const header = dataUrl.slice(0, commaIdx);
  const base64Data = dataUrl.slice(commaIdx + 1);
  const mimeMatch = header.match(/data:([^;]+)/i);
  const mime = mimeMatch ? mimeMatch[1] : 'image/jpeg';
  const binaryString = atob(base64Data);
  const bytes = new Uint8Array(binaryString.length);
  for (let i = 0; i < binaryString.length; i++) {
    bytes[i] = binaryString.charCodeAt(i);
  }
  return new Blob([bytes], { type: mime });
}

export function buildDriveAssetFilename(
  asset: VisualAsset,
  index: number,
  mimeType?: string,
): string {
  const effectiveMime =
    mimeType ||
    (asset.url.startsWith('data:')
      ? asset.url.match(/data:([^;]+)/i)?.[1] || 'image/jpeg'
      : 'image/jpeg');
  const ext =
    effectiveMime
      .split('/')[1]
      ?.split(';')[0]
      ?.replace('jpeg', 'jpg')
      ?.replace('svg+xml', 'svg') || 'jpg';
  const clipPrefix =
    asset.assignedClip === 'auto' ? 'Auto' : `Klip${asset.assignedClip}`;
  return `${clipPrefix}_${index + 1}_${sanitizeFilename(asset.title, 26)}_9x16.${ext}`;
}

export async function uploadScriptBundleToGoogleDrive(params: {
  accessToken: string;
  scriptTitle: string;
  jsonContent: string;
  readableContent: string;
  attachedAssets: VisualAsset[];
}): Promise<DriveUploadResult> {
  const { accessToken, scriptTitle, jsonContent, readableContent, attachedAssets } = params;

  const rootFolderId = await getOrCreateScriptsRootFolder(accessToken);

  const stamp = formatDriveTimestamp();
  const safeTitle = sanitizeFilename(scriptTitle, 38);
  const entryFolderName = `${stamp}_${safeTitle}`;
  const entryFolder = await createDriveFolder(accessToken, entryFolderName, rootFolderId);

  const [jsonFile, _txtFile] = await Promise.all([
    uploadMultipartFile(
      accessToken,
      {
        name: `${stamp}_${safeTitle}.json`,
        mimeType: 'application/json',
        description: 'Skrypt 21s + dane oferty + metadane grafik (Bankier Flow Studio)',
        parents: [entryFolder.id],
      },
      new Blob([jsonContent], { type: 'application/json' }),
    ),
    uploadMultipartFile(
      accessToken,
      {
        name: `${stamp}_${safeTitle}_czytelny.txt`,
        mimeType: 'text/plain;charset=utf-8',
        description: 'Czytelny arkusz produkcyjny skryptu 21s',
        parents: [entryFolder.id],
      },
      new Blob([readableContent], { type: 'text/plain;charset=utf-8' }),
    ),
  ]);

  const uploadedImages: Array<{ name: string; fileId: string; webViewLink?: string }> = [];
  const skippedAssets: string[] = [];

  for (let i = 0; i < attachedAssets.length; i++) {
    const asset = attachedAssets[i];
    try {
      let mediaBlob: Blob;
      const sourceRef = asset.previewUrl || asset.url;

      if (sourceRef.startsWith('data:')) {
        mediaBlob = dataUrlToBlob(sourceRef);
      } else {
        const mediaRes = await fetch(sourceRef);
        if (!mediaRes.ok) {
          skippedAssets.push(asset.title);
          continue;
        }
        mediaBlob = await mediaRes.blob();
      }

      const mime =
        mediaBlob.type || (asset.mediaType === 'video' ? 'video/mp4' : 'image/jpeg');
      const fileName = buildDriveAssetFilename(asset, i, mime);

      const uploaded = await uploadMultipartFile(
        accessToken,
        {
          name: fileName,
          mimeType: mime,
          description: `Zasób wizualny do skryptu (${asset.sourceKind})`,
          parents: [entryFolder.id],
        },
        mediaBlob,
      );
      uploadedImages.push({
        name: fileName,
        fileId: uploaded.id,
        webViewLink: uploaded.webViewLink,
      });
    } catch {
      skippedAssets.push(asset.title);
    }
  }

  return {
    rootFolderId,
    rootFolderWebViewLink: `https://drive.google.com/drive/folders/${rootFolderId}`,
    folderId: entryFolder.id,
    folderWebViewLink:
      entryFolder.webViewLink || `https://drive.google.com/drive/folders/${entryFolder.id}`,
    scriptFileId: jsonFile.id,
    scriptWebViewLink: jsonFile.webViewLink,
    uploadedImages,
    skippedAssets,
  };
}

export async function uploadAssembledShortToGoogleDrive(params: {
  accessToken: string;
  assembledVideo: AssembledVideoResult;
  script: GeneratedScript;
  articleTitle?: string;
  articleUrl?: string;
}): Promise<DriveMp4UploadResult> {
  const { accessToken, assembledVideo, script, articleTitle, articleUrl } = params;

  const videoRes = await fetch(assembledVideo.videoUrl);
  if (!videoRes.ok) {
    throw new Error(
      `Nie można pobrać wyrenderowanego pliku MP4 z serwera (HTTP ${videoRes.status}). Jeśli sesja wygasła, złóż wideo ponownie.`,
    );
  }
  const mp4Blob = await videoRes.blob();
  if (mp4Blob.size === 0) {
    throw new Error('Wyrenderowany plik MP4 jest pusty.');
  }

  const folders = await getOrCreateShortsOutputFolder(accessToken);
  const stamp = formatDriveTimestamp();
  const safeTitle = sanitizeFilename(script.scriptTitle, 38);
  const shortJobSuffix = assembledVideo.jobId.replace(/[^a-zA-Z0-9_-]/g, '').slice(-8);
  const baseName = `${stamp}_${safeTitle}_${shortJobSuffix}`;
  const mp4FileName = `${baseName}.mp4`;

  const uploadedMp4 = await uploadResumableFile(
    accessToken,
    {
      name: mp4FileName,
      mimeType: 'video/mp4',
      description: `Gotowy Short 9:16 (${assembledVideo.width}x${assembledVideo.height}, ${assembledVideo.durationSec}s) · Job: ${assembledVideo.jobId}`,
      parents: [folders.shortsFolderId],
    },
    mp4Blob,
  );

  const videoWebViewLink =
    uploadedMp4.webViewLink ||
    `https://drive.google.com/file/d/${uploadedMp4.id}/view`;
  const syncedAt = new Date().toISOString();

  const offerUrl =
    script.offerDecisionSnapshot?.canonicalUrl ||
    script.matchedOffer?.canonicalUrl ||
    script.matchedOffer?.targetUrl ||
    script.conversionContext?.canonicalUrl ||
    null;

  const pinnedComment =
    script.automationPack?.endScreenAndCards?.pinnedComment ||
    script.matchedOffer?.pinnedCommentText ||
    null;

  const hasPartnerOffer = Boolean(offerUrl);
  const editorialDisclaimer = hasPartnerOffer
    ? 'Materiał ma charakter informacyjno-edukacyjny i nie stanowi porady inwestycyjnej ani finansowej. Opis może zawierać link partnerski (raport-finansowy24.pl).'
    : 'Materiał ma charakter informacyjno-edukacyjny i nie stanowi porady inwestycyjnej ani finansowej.';

  const publishingMetadata = {
    schema: 'bankier-flow-publisher-v1',
    jobId: assembledVideo.jobId,
    syncedAt,
    mp4FileName,
    mp4FileId: uploadedMp4.id,
    mp4WebViewLink: videoWebViewLink,
    driveFolderId: folders.shortsFolderId,
    driveFolderUrl: folders.shortsFolderWebViewLink,
    durationSec: assembledVideo.durationSec,
    width: assembledVideo.width,
    height: assembledVideo.height,
    fileSizeBytes: assembledVideo.fileSizeBytes,
    title: script.socialMeta?.youtubeShorts?.title || script.scriptTitle,
    scriptTitle: script.scriptTitle,
    articleTitle: articleTitle || script.scriptTitle,
    articleUrl: articleUrl || null,
    sourceAttribution: {
      sourceLabel: script.sourceLabel || null,
      articleTitle: articleTitle || script.scriptTitle,
      articleUrl: articleUrl || null,
    },
    editorialDisclaimer,
    hasPartnerOffer,
    ctaMode:
      script.offerDecisionSnapshot?.ctaMode ??
      script.matchedOffer?.ctaMode ??
      script.conversionContext?.ctaMode ??
      null,
    offerUrl,
    pinnedComment,
    socialMeta: script.socialMeta,
    voiceoverPl: script.fullVoiceoverPl,
  };

  const uploadedMeta = await uploadMultipartFile(
    accessToken,
    {
      name: `${baseName}_publikacja.json`,
      mimeType: 'application/json',
      description: `Metadane publikacji dla agenta (${mp4FileName})`,
      parents: [folders.shortsFolderId],
    },
    new Blob([JSON.stringify(publishingMetadata, null, 2)], {
      type: 'application/json',
    }),
  );

  return {
    rootFolderId: folders.rootFolderId,
    rootFolderWebViewLink: folders.rootFolderWebViewLink,
    shortsFolderId: folders.shortsFolderId,
    shortsFolderWebViewLink: folders.shortsFolderWebViewLink,
    videoFileId: uploadedMp4.id,
    videoWebViewLink,
    metadataFileId: uploadedMeta.id,
    metadataWebViewLink: uploadedMeta.webViewLink,
    syncedAt,
  };
}

export async function saveGoogleDocForNotebookLmFallback(params: {
  accessToken: string;
  scriptTitle: string;
  markdownContent: string;
}): Promise<{ fileId: string; webViewLink: string }> {
  const { accessToken, scriptTitle, markdownContent } = params;
  const rootFolderId = await getOrCreateScriptsRootFolder(accessToken);
  const stamp = formatDriveTimestamp();
  const safeTitle = sanitizeFilename(scriptTitle, 38);

  const createdDoc = await uploadMultipartFile(
    accessToken,
    {
      name: `[NotebookLM_Stock916] ${stamp}_${safeTitle}`,
      mimeType: 'application/vnd.google-apps.document',
      description:
        'Scenariusz 9:16 (Pixabay & Pexels) gotowy do importu w NotebookLM (Bankier Stock Studio)',
      parents: [rootFolderId],
    },
    new Blob([markdownContent], { type: 'text/plain;charset=utf-8' }),
  );

  return {
    fileId: createdDoc.id,
    webViewLink:
      createdDoc.webViewLink ||
      `https://docs.google.com/document/d/${createdDoc.id}/edit`,
  };
}
