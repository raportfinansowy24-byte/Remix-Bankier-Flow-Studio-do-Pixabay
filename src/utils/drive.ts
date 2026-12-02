import { type VisualAsset } from '../types.ts';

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
    throw new Error(`Błąd tworzenia folderu '${name}' na Dysku Google (${res.status}): ${errText}`);
  }

  return (await res.json()) as { id: string; webViewLink?: string };
}

export async function getOrCreateScriptsRootFolder(
  accessToken: string,
): Promise<string> {
  const query = encodeURIComponent(
    "name = 'srypty' and mimeType = 'application/vnd.google-apps.folder' and trashed = false",
  );
  const searchRes = await fetch(
    `https://www.googleapis.com/drive/v3/files?q=${query}&spaces=drive&fields=files(id,name)`,
    {
      headers: { Authorization: `Bearer ${accessToken}` },
    },
  );

  if (searchRes.ok) {
    const data = (await searchRes.json()) as {
      files?: Array<{ id: string; name: string }>;
    };
    if (data.files && data.files.length > 0) {
      return data.files[0].id;
    }
  }

  const created = await createDriveFolder(accessToken, 'srypty');
  return created.id;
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
    throw new Error(`Google Drive API error (${res.status}): ${errBody}`);
  }

  return (await res.json()) as { id: string; webViewLink?: string };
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

  // 1. Ensure root 'srypty' folder exists
  const rootFolderId = await getOrCreateScriptsRootFolder(accessToken);

  // 2. Create a unique timestamped subfolder inside 'srypty' so every new script is never overwritten
  const stamp = formatDriveTimestamp();
  const safeTitle = sanitizeFilename(scriptTitle, 38);
  const entryFolderName = `${stamp}_${safeTitle}`;
  const entryFolder = await createDriveFolder(accessToken, entryFolderName, rootFolderId);

  // 3. Upload readable .txt script + structured .json payload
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

  // 4. Upload all attached offer/news images or local photos right alongside the script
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
