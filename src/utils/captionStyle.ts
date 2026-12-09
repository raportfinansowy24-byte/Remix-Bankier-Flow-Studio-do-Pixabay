import type { CaptionStyle } from '../types.ts';

export const DEFAULT_CAPTION_STYLE: CaptionStyle = 'red_karaoke';

export const CAPTION_STYLE_OPTIONS: Array<{
  id: CaptionStyle;
  label: string;
  description: string;
}> = [
  {
    id: 'red_karaoke',
    label: 'Jaskrawa czerwień karaoke',
    description: 'Aktywne słowo czerwone, pozostałe białe',
  },
  {
    id: 'white_red',
    label: 'Biały + czerwony',
    description: 'Biały nagłówek i czerwone aktywne słowo',
  },
  {
    id: 'neutral',
    label: 'Neutralny',
    description: 'Białe napisy bez czerwonego akcentu',
  },
];

export const CAPTION_COLORS = {
  red_karaoke: {
    activeHex: '#FF1414',
    headlineHex: '#FF1414',
    activeAss: '&H000014FF&',
    glowAss: '&H000000FF&',
    outlineAss: '&H00101828&',
  },
  white_red: {
    activeHex: '#FF1414',
    headlineHex: '#FFFFFF',
    activeAss: '&H000014FF&',
    glowAss: '&H000000FF&',
    outlineAss: '&H00101828&',
  },
  neutral: {
    activeHex: '#FFFFFF',
    headlineHex: '#FFFFFF',
    activeAss: '&H00FFFFFF&',
    glowAss: '&H00FFFFFF&',
    outlineAss: '&H00101828&',
  },
} as const;

export function getCaptionColors(style?: CaptionStyle) {
  return CAPTION_COLORS[style && style in CAPTION_COLORS ? style : DEFAULT_CAPTION_STYLE];
}
