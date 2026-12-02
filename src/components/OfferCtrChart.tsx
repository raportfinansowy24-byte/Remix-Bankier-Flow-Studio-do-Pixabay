import { useEffect, useMemo, useState } from 'react';
import {
  Bar,
  BarChart,
  CartesianGrid,
  Cell,
  ReferenceLine,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import { BarChart3, MousePointerClick } from 'lucide-react';
import { type AffiliateOffer } from '../types.ts';
import { type OfferBestMatchEvaluation } from '../utils/offerBestMatch.ts';

interface OfferCtrChartProps {
  offers: AffiliateOffer[];
  evaluations: Map<string, OfferBestMatchEvaluation>;
  lockedOfferId?: string;
  onSelectOffer?: (offerId: string) => void;
}

interface ChartDatum {
  offerId: string;
  shortName: string;
  fullTitle: string;
  categoryLabel: string;
  partnerDomain: string;
  ctrPercent: number;
  clicks: number;
  impressions: number;
  scriptUses: number;
  historicalExports: number;
  dataSource: 'tracked' | 'estimated';
  isBestMatch: boolean;
  isLocked: boolean;
  enabled: boolean;
  rrsoPercent?: number;
  bonusPln?: number;
  isDeposit: boolean;
}

function truncateOfferTitle(title: string, max = 26): string {
  const clean = title.trim();
  if (clean.length <= max) return clean;
  return `${clean.slice(0, max - 1).trimEnd()}…`;
}

function formatPlPct(val: number): string {
  return `${val.toFixed(2).replace('.', ',')}%`;
}

interface CustomTooltipProps {
  active?: boolean;
  payload?: Array<{ payload: ChartDatum }>;
}

function CtrChartTooltip({ active, payload }: CustomTooltipProps) {
  if (!active || !payload || payload.length === 0) return null;
  const d = payload[0].payload;

  return (
    <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-lg shadow-lg p-3 text-xs max-w-[290px] space-y-1.5">
      <div className="flex items-start justify-between gap-2">
        <span className="font-semibold text-slate-900 dark:text-slate-100 leading-snug">
          {d.fullTitle}
        </span>
        {d.isBestMatch && (
          <span className="px-1.5 py-0.5 text-[10px] font-bold bg-emerald-100 dark:bg-emerald-950 text-emerald-800 dark:text-emerald-300 rounded shrink-0">
            Best Match
          </span>
        )}
      </div>

      <div className="text-[11px] text-slate-500 dark:text-slate-400">
        {d.categoryLabel} · {d.partnerDomain}
      </div>

      <div className="pt-1 border-t border-slate-100 dark:border-slate-800 grid grid-cols-2 gap-x-3 gap-y-1 font-mono tabular-nums text-[11px]">
        <span className="text-slate-500 dark:text-slate-400">Skuteczność CTR:</span>
        <span className="font-bold text-emerald-700 dark:text-emerald-400 text-right">
          {formatPlPct(d.ctrPercent)}
        </span>

        <span className="text-slate-500 dark:text-slate-400">Kliknięcia linku:</span>
        <span className="text-slate-800 dark:text-slate-200 text-right">
          {d.clicks} / {d.impressions} wyśw.
        </span>

        <span className="text-slate-500 dark:text-slate-400">Użycia w skryptach:</span>
        <span className="text-slate-800 dark:text-slate-200 text-right">
          {d.scriptUses}× {d.historicalExports > 0 ? `(${d.historicalExports} eksp.)` : ''}
        </span>

        {d.rrsoPercent !== undefined && (
          <>
            <span className="text-slate-500 dark:text-slate-400">
              {d.isDeposit ? 'Oprocentowanie:' : 'RRSO:'}
            </span>
            <span className="text-slate-800 dark:text-slate-200 text-right">
              {String(d.rrsoPercent).replace('.', ',')}%
            </span>
          </>
        )}

        {d.bonusPln !== undefined && (
          <>
            <span className="text-slate-500 dark:text-slate-400">Premia:</span>
            <span className="text-emerald-700 dark:text-emerald-400 text-right font-semibold">
              {d.bonusPln.toLocaleString('pl-PL')} zł
            </span>
          </>
        )}
      </div>

      <div className="text-[10px] pt-1 border-t border-slate-100 dark:border-slate-800 text-slate-500 dark:text-slate-400">
        {d.dataSource === 'tracked'
          ? 'Źródło: zmierzone kliknięcia linku afiliacyjnego'
          : 'Źródło: estymacja bazowa z parametrów oferty (kliknij „Link”, aby zbierać realny CTR)'}
      </div>
    </div>
  );
}

export function OfferCtrChart({
  offers,
  evaluations,
  lockedOfferId,
  onSelectOffer,
}: OfferCtrChartProps) {
  const [isDark, setIsDark] = useState<boolean>(() =>
    typeof document !== 'undefined'
      ? document.documentElement.classList.contains('dark')
      : false,
  );

  useEffect(() => {
    if (typeof document === 'undefined') return;
    const syncDark = () => {
      setIsDark(document.documentElement.classList.contains('dark'));
    };
    syncDark();
    const observer = new MutationObserver(syncDark);
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['class'],
    });
    return () => observer.disconnect();
  }, []);

  const { chartData, avgCtr, totalClicks, totalScriptUses, trackedCount } =
    useMemo(() => {
      const mapped: ChartDatum[] = offers.map((offer) => {
        const evalItem = evaluations.get(offer.id);
        const metrics = offer.affiliateMetrics;
        const scriptUses = Math.max(
          metrics?.scriptUses ?? 0,
          evalItem?.historicalUses ?? 0,
        );
        const clicks = metrics?.clicks ?? 0;
        const impressions = metrics?.impressions ?? 0;
        const dataSource = metrics?.dataSource ?? 'estimated';
        const baseCtr = metrics?.ctrPercent ?? 2.8;
        const ctrPercent =
          dataSource === 'estimated' && scriptUses > (metrics?.scriptUses ?? 0)
            ? Number(
                Math.min(
                  14.5,
                  baseCtr + (scriptUses - (metrics?.scriptUses ?? 0)) * 0.35,
                ).toFixed(2),
              )
            : baseCtr;

        return {
          offerId: offer.id,
          shortName: truncateOfferTitle(offer.title),
          fullTitle: offer.title,
          categoryLabel: offer.categoryLabel,
          partnerDomain: offer.partnerDomain,
          ctrPercent,
          clicks,
          impressions,
          scriptUses,
          historicalExports: evalItem?.historicalExports ?? 0,
          dataSource,
          isBestMatch: Boolean(evalItem?.isBestMatch),
          isLocked: lockedOfferId === offer.id,
          enabled: offer.enabled,
          rrsoPercent: offer.rrsoPercent,
          bonusPln: evalItem?.effectiveBonusPln,
          isDeposit: offer.category === 'lokata-oszczednosci',
        };
      });

      const sorted = [...mapped]
        .sort((a, b) => {
          const trackedDiff =
            Number(b.dataSource === 'tracked') - Number(a.dataSource === 'tracked');
          if (trackedDiff !== 0) return trackedDiff;
          return b.ctrPercent - a.ctrPercent;
        })
        .slice(0, 10);

      const sumCtr = sorted.reduce((acc, d) => acc + d.ctrPercent, 0);
      const avg = sorted.length > 0 ? Number((sumCtr / sorted.length).toFixed(2)) : 0;
      const clicksSum = mapped.reduce((acc, d) => acc + d.clicks, 0);
      const scriptsSum = mapped.reduce((acc, d) => acc + d.scriptUses, 0);
      const tracked = mapped.filter((d) => d.dataSource === 'tracked').length;

      return {
        chartData: sorted,
        avgCtr: avg,
        totalClicks: clicksSum,
        totalScriptUses: scriptsSum,
        trackedCount: tracked,
      };
    }, [offers, evaluations, lockedOfferId]);

  if (chartData.length === 0) return null;

  const chartHeight = Math.max(220, Math.min(340, chartData.length * 30 + 36));
  const gridColor = isDark ? '#1e293b' : '#e2e8f0';
  const tickColor = isDark ? '#94a3b8' : '#475569';
  const refLineColor = isDark ? '#34d399' : '#059669';

  return (
    <div className="border border-slate-200 dark:border-slate-800 rounded-xl bg-slate-50/70 dark:bg-slate-950/60 p-4 space-y-3">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="space-y-0.5">
          <div className="flex items-center gap-2">
            <BarChart3 className="w-4 h-4 text-emerald-700 dark:text-emerald-400 shrink-0" />
            <h3 className="text-xs font-display font-bold text-slate-900 dark:text-slate-100">
              Historyczna skuteczność ofert (CTR %) · linki afiliacyjne
            </h3>
          </div>
          <p className="text-[11px] text-slate-500 dark:text-slate-400">
            Top {chartData.length} ofert wg CTR z linków tmlead.pl / oferty-kredytowe.pl i historii wygenerowanych skryptów.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-4 text-[11px] font-mono tabular-nums">
          <div className="text-slate-600 dark:text-slate-300">
            Śr. CTR:{' '}
            <strong className="text-emerald-700 dark:text-emerald-400">
              {formatPlPct(avgCtr)}
            </strong>
          </div>
          <div className="inline-flex items-center gap-1 text-slate-600 dark:text-slate-300">
            <MousePointerClick className="w-3 h-3 text-teal-600 dark:text-teal-400" />
            <span>
              Kliknięcia:{' '}
              <strong className="text-slate-900 dark:text-slate-100">{totalClicks}</strong>
            </span>
          </div>
          <div className="text-slate-600 dark:text-slate-300">
            Skrypty:{' '}
            <strong className="text-slate-900 dark:text-slate-100">
              {totalScriptUses}×
            </strong>
          </div>
        </div>
      </div>

      <div style={{ width: '100%', height: chartHeight }}>
        <ResponsiveContainer width="100%" height="100%">
          <BarChart
            data={chartData}
            layout="vertical"
            margin={{ top: 4, right: 24, left: 8, bottom: 4 }}
          >
            <CartesianGrid
              strokeDasharray="3 3"
              horizontal={false}
              stroke={gridColor}
            />
            <XAxis
              type="number"
              domain={[0, (dataMax: number) => Math.max(8, Math.ceil(dataMax + 1))]}
              tickFormatter={(v: number) => `${v}%`}
              tick={{ fontSize: 11, fill: tickColor }}
              axisLine={{ stroke: gridColor }}
              tickLine={{ stroke: gridColor }}
            />
            <YAxis
              type="category"
              dataKey="shortName"
              width={175}
              tick={{ fontSize: 11, fill: tickColor }}
              axisLine={false}
              tickLine={false}
            />
            <Tooltip
              cursor={{ fill: isDark ? 'rgba(148,163,184,0.08)' : 'rgba(15,23,42,0.04)' }}
              content={<CtrChartTooltip />}
            />
            <ReferenceLine
              x={avgCtr}
              stroke={refLineColor}
              strokeDasharray="4 4"
              strokeWidth={1.5}
              label={{
                value: `Śr. ${formatPlPct(avgCtr)}`,
                position: 'top',
                fill: refLineColor,
                fontSize: 10,
              }}
            />
            <Bar
              dataKey="ctrPercent"
              radius={[0, 4, 4, 0]}
              maxBarSize={20}
              onClick={(data) => {
                const row = data as unknown as ChartDatum;
                if (row?.enabled && onSelectOffer) {
                  onSelectOffer(row.offerId);
                }
              }}
              className={onSelectOffer ? 'cursor-pointer' : undefined}
            >
              {chartData.map((entry) => {
                let fill = isDark ? '#475569' : '#64748b';
                if (entry.isBestMatch || entry.isLocked) {
                  fill = isDark ? '#10b981' : '#059669';
                } else if (entry.dataSource === 'tracked') {
                  fill = isDark ? '#2dd4bf' : '#0d9488';
                }
                return <Cell key={entry.offerId} fill={fill} />;
              })}
            </Bar>
          </BarChart>
        </ResponsiveContainer>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2 pt-1 border-t border-slate-200/80 dark:border-slate-800 text-[11px] text-slate-500 dark:text-slate-400">
        <div className="flex flex-wrap items-center gap-4">
          <span className="inline-flex items-center gap-1.5">
            <span className="w-2.5 h-2.5 rounded-xs bg-emerald-600 dark:bg-emerald-500 inline-block" />
            Best Match / Wybrana
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="w-2.5 h-2.5 rounded-xs bg-teal-600 dark:bg-teal-400 inline-block" />
            Zmierzony CTR linków ({trackedCount})
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="w-2.5 h-2.5 rounded-xs bg-slate-500 dark:bg-slate-600 inline-block" />
            Estymacja bazowa (RRSO / premia)
          </span>
        </div>
        <span>Kliknij słupek, aby ustawić ofertę w generatorze</span>
      </div>
    </div>
  );
}
