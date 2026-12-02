import { useRef, useState } from 'react';
import {
  Download,
  ExternalLink,
  Image as ImageIcon,
  Plus,
  RefreshCw,
  Upload,
  X,
} from 'lucide-react';
import { type VisualAsset } from '../types.ts';
import { downloadFileViaBlob } from '../utils/blobDownload.ts';

interface VisualAssetsPanelProps {
  assets: VisualAsset[];
  loading: boolean;
  note: string | null;
  onDiscover: () => void;
  onRemoveAsset: (id: string) => void;
  onAddManualAsset: (url: string, title: string) => void;
  onAddLocalAsset: (dataUrl: string, title: string) => void;
  disabled: boolean;
}

const TARGET_916_W = 1080;
const TARGET_916_H = 1920;

async function readImageAsStrict916DataUrl(file: File): Promise<string> {
  const rawDataUrl = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(new Error('Nie udało się odczytać pliku obrazu.'));
    reader.readAsDataURL(file);
  });

  return await new Promise<string>((resolve) => {
    const img = new Image();
    img.onload = () => {
      const canvas = document.createElement('canvas');
      canvas.width = TARGET_916_W;
      canvas.height = TARGET_916_H;
      const ctx = canvas.getContext('2d');
      if (!ctx) {
        resolve(rawDataUrl);
        return;
      }

      const srcW = Math.max(1, img.width);
      const srcH = Math.max(1, img.height);
      const ratio = srcW / srcH;

      if (ratio >= 0.48 && ratio <= 0.68) {
        // Already vertical ~9:16 -> clean center cover crop
        const scale = Math.max(TARGET_916_W / srcW, TARGET_916_H / srcH);
        const drawW = srcW * scale;
        const drawH = srcH * scale;
        const dx = (TARGET_916_W - drawW) / 2;
        const dy = (TARGET_916_H - drawH) / 2;
        ctx.drawImage(img, dx, dy, drawW, drawH);
      } else {
        // Horizontal or square -> ambient blurred 9:16 backdrop + crisp centered image
        ctx.fillStyle = '#0f172a';
        ctx.fillRect(0, 0, TARGET_916_W, TARGET_916_H);

        const bgScale = Math.max(TARGET_916_W / srcW, TARGET_916_H / srcH);
        const bgW = srcW * bgScale;
        const bgH = srcH * bgScale;
        ctx.save();
        ctx.filter = 'blur(28px) brightness(0.42)';
        ctx.drawImage(
          img,
          (TARGET_916_W - bgW) / 2,
          (TARGET_916_H - bgH) / 2,
          bgW,
          bgH,
        );
        ctx.restore();

        const fgMaxW = 1020;
        const fgMaxH = 1480;
        const fgScale = Math.min(fgMaxW / srcW, fgMaxH / srcH);
        const fgW = srcW * fgScale;
        const fgH = srcH * fgScale;
        ctx.drawImage(
          img,
          (TARGET_916_W - fgW) / 2,
          (TARGET_916_H - fgH) / 2,
          fgW,
          fgH,
        );
      }

      resolve(canvas.toDataURL('image/jpeg', 0.9));
    };
    img.onerror = () => resolve(rawDataUrl);
    img.src = rawDataUrl;
  });
}

function AssetThumbnail({ asset }: { asset: VisualAsset }) {
  const [failed, setFailed] = useState(false);

  if (failed) {
    return (
      <div className="w-full aspect-[9/16] bg-slate-100 dark:bg-slate-800 border-b border-slate-200 dark:border-slate-700 flex flex-col items-center justify-center p-2 text-center">
        <ImageIcon className="w-5 h-5 text-slate-400 dark:text-slate-500 mb-1" />
        <span className="text-[11px] text-slate-500 dark:text-slate-400 line-clamp-1">
          {asset.domain}
        </span>
      </div>
    );
  }

  return (
    <div className="relative w-full aspect-[9/16] bg-slate-950 border-b border-slate-200 dark:border-slate-700 overflow-hidden">
      <img
        src={asset.previewUrl}
        alt={asset.title}
        referrerPolicy="no-referrer"
        onError={() => setFailed(true)}
        className="w-full h-full object-cover"
      />
      <span className="absolute top-2 left-2 px-1.5 py-0.5 rounded bg-emerald-700/90 text-white text-[10px] font-mono tabular-nums">
        {asset.assignedClip === 'auto' ? 'Auto' : `Klip ${asset.assignedClip}`}
      </span>
      <span className="absolute top-2 right-2 px-1.5 py-0.5 rounded bg-slate-950/75 text-white text-[10px] font-mono tabular-nums">
        9:16
      </span>
    </div>
  );
}

export function VisualAssetsPanel({
  assets,
  loading,
  note,
  onDiscover,
  onRemoveAsset,
  onAddManualAsset,
  onAddLocalAsset,
  disabled,
}: VisualAssetsPanelProps) {
  const [showAddForm, setShowAddForm] = useState(false);
  const [manualUrl, setManualUrl] = useState('');
  const [manualTitle, setManualTitle] = useState('');
  const [uploadError, setUploadError] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const handleManualAdd = (e: React.FormEvent) => {
    e.preventDefault();
    if (!manualUrl.trim()) return;
    onAddManualAsset(
      manualUrl.trim(),
      manualTitle.trim() || 'Własny baner / grafika',
    );
    setManualUrl('');
    setManualTitle('');
    setShowAddForm(false);
  };

  const handleFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files;
    if (!files || files.length === 0) return;
    setUploadError(null);
    try {
      for (const file of Array.from(files)) {
        if (!file.type.startsWith('image/')) {
          setUploadError(`Plik "${file.name}" nie jest obrazem.`);
          continue;
        }
        const dataUrl = await readImageAsStrict916DataUrl(file);
        const cleanTitle = file.name.replace(/\.[^.]+$/, '') || 'Zdjęcie oferty';
        onAddLocalAsset(dataUrl, cleanTitle);
      }
    } catch (err) {
      setUploadError(
        err instanceof Error ? err.message : 'Nie udało się wgrać wybranego zdjęcia.',
      );
    } finally {
      e.target.value = '';
    }
  };

  return (
    <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5 space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-sm font-display font-bold text-slate-900 dark:text-slate-100">
            Zasoby wizualne i zdjęcia oferty (automatyczne 9:16)
          </h2>
          <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5 tabular-nums">
            Pobierane, konwertowane do 9:16 (1080×1920) i dołączane do skryptu automatycznie
            <span aria-hidden="true"> · </span>
            Aktywne: <strong className="text-slate-900 dark:text-slate-100">{assets.length}</strong>
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <input
            ref={fileInputRef}
            type="file"
            accept="image/*"
            multiple
            onChange={(e) => void handleFileChange(e)}
            className="hidden"
          />
          <button
            type="button"
            onClick={() => fileInputRef.current?.click()}
            className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-200 bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 rounded-lg transition-colors whitespace-nowrap"
          >
            <Upload className="w-3.5 h-3.5" />
            Wgraj zdjęcie z dysku
          </button>
          <button
            type="button"
            onClick={() => setShowAddForm((v) => !v)}
            className="flex items-center gap-1 px-3 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-200 bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 rounded-lg transition-colors whitespace-nowrap"
          >
            <Plus className="w-3.5 h-3.5" />
            Dodaj link URL
          </button>
          <button
            type="button"
            onClick={onDiscover}
            disabled={loading || disabled}
            className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-white dark:text-slate-900 bg-slate-900 dark:bg-slate-100 hover:bg-slate-800 dark:hover:bg-slate-200 disabled:opacity-40 rounded-lg transition-colors whitespace-nowrap"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            {loading ? 'Pobieram 9:16...' : 'Odśwież 9:16'}
          </button>
        </div>
      </div>

      {uploadError && (
        <p className="text-xs text-red-700 dark:text-red-300 bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-900/70 rounded-lg px-3 py-2">
          {uploadError}
        </p>
      )}

      {showAddForm && (
        <form
          onSubmit={handleManualAdd}
          className="bg-slate-50 dark:bg-slate-950/60 border border-slate-200 dark:border-slate-800 rounded-lg p-3 grid grid-cols-1 md:grid-cols-[1fr_220px_auto] gap-2 items-center"
        >
          <input
            type="url"
            required
            value={manualUrl}
            onChange={(e) => setManualUrl(e.target.value)}
            placeholder="https://... (auto-konwersja do 9:16)"
            className="px-3 py-1.5 text-xs bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-lg text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 focus:outline-none focus:border-emerald-600 dark:focus:border-emerald-500"
          />
          <input
            type="text"
            value={manualTitle}
            onChange={(e) => setManualTitle(e.target.value)}
            placeholder="Opis (np. Baner lokaty)"
            className="px-3 py-1.5 text-xs bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-lg text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 focus:outline-none focus:border-emerald-600 dark:focus:border-emerald-500"
          />
          <button
            type="submit"
            className="px-3 py-1.5 text-xs font-semibold text-white bg-emerald-600 hover:bg-emerald-700 rounded-lg transition-colors whitespace-nowrap"
          >
            Dodaj w 9:16
          </button>
        </form>
      )}

      {note && <p className="text-xs text-slate-500 dark:text-slate-400">{note}</p>}

      {loading && assets.length === 0 ? (
        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-3">
          {[1, 2, 3, 4].map((i) => (
            <div
              key={i}
              className="border border-slate-200 dark:border-slate-800 rounded-lg overflow-hidden animate-pulse"
            >
              <div className="w-full aspect-[9/16] bg-slate-200 dark:bg-slate-800" />
              <div className="p-2.5 space-y-2">
                <div className="h-3 bg-slate-200 dark:bg-slate-800 rounded w-3/4" />
                <div className="h-3 bg-slate-100 dark:bg-slate-800/60 rounded w-1/2" />
              </div>
            </div>
          ))}
        </div>
      ) : assets.length > 0 ? (
        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-3">
          {assets.map((asset) => {
            const isLocal = asset.previewUrl.startsWith('data:');
            const safeTitle =
              asset.title
                .toLowerCase()
                .replace(/[^a-z0-9]+/gi, '-')
                .replace(/^-+|-+$/g, '')
                .slice(0, 32) || 'grafika';

            return (
              <div
                key={asset.id}
                className="border border-emerald-600/70 dark:border-emerald-500/60 bg-emerald-50/20 dark:bg-emerald-950/20 rounded-lg overflow-hidden flex flex-col transition-colors"
              >
                <AssetThumbnail asset={asset} />

                <div className="p-3 flex-1 flex flex-col justify-between gap-2.5">
                  <div className="space-y-1">
                    <div className="text-xs font-semibold text-slate-900 dark:text-slate-100 line-clamp-2 leading-snug">
                      {asset.title}
                    </div>
                    <div className="text-[11px] text-slate-500 dark:text-slate-400">
                      9:16
                      <span aria-hidden="true"> · </span>
                      {asset.sourceKind === 'offer_page'
                        ? 'Strona oferty'
                        : asset.sourceKind === 'bankier_article'
                        ? 'Bankier.pl'
                        : asset.sourceKind === 'local_upload'
                        ? 'Wgrane z dysku'
                        : 'Źródło prasowe'}
                    </div>
                  </div>

                  <div className="flex items-center justify-between gap-2 pt-2 border-t border-slate-100 dark:border-slate-800">
                    <button
                      type="button"
                      onClick={() =>
                        void downloadFileViaBlob(
                          asset.previewUrl,
                          `${safeTitle}_9x16.${isLocal ? 'jpg' : 'png'}`,
                        ).catch(() => {
                          // ignore transient proxy download errors
                        })
                      }
                      title="Pobierz plik 9:16 (1080×1920) do montażu wideo"
                      className="inline-flex items-center gap-1 text-[11px] font-semibold text-emerald-700 dark:text-emerald-400 hover:text-emerald-800 dark:hover:text-emerald-300"
                    >
                      <Download className="w-3 h-3" />
                      Pobierz 9:16
                    </button>

                    <div className="flex items-center gap-2 shrink-0">
                      {!isLocal && (
                        <a
                          href={asset.url}
                          target="_blank"
                          rel="noreferrer"
                          aria-label="Otwórz źródło grafiki"
                          className="text-slate-400 dark:text-slate-500 hover:text-slate-700 dark:hover:text-slate-300"
                        >
                          <ExternalLink className="w-3 h-3" />
                        </a>
                      )}
                      <button
                        type="button"
                        onClick={() => onRemoveAsset(asset.id)}
                        aria-label={`Usuń grafikę ${asset.title}`}
                        title="Odrzuć tę grafikę"
                        className="text-slate-400 dark:text-slate-500 hover:text-red-600 dark:hover:text-red-400 transition-colors"
                      >
                        <X className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}
