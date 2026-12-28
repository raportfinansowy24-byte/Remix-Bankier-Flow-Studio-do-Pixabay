import type { CaptionStyle } from '../types.ts';

export const DEFAULT_CAPTION_STYLE: CaptionStyle = 'white_red';

export const CAPTION_STYLE_OPTIONS: Array<{
  id: CaptionStyle;
  label: string;
  description: string;
}> = [
  {
    id: 'white_red',
    label: 'Biały + czerwony neon (Shorts)',
    description: 'Białe słowa (Anton), czerwone aktywne słowo z miękką czerwoną poświatą neonową',
  },
  {
    id: 'red_karaoke',
    label: 'Czerwony nagłówek + karaoke',
    description: 'Czerwony nagłówek i aktywne słowo z miękką czerwoną poświatą',
  },
  {
    id: 'neutral',
    label: 'Neutralny',
    description: 'Czyste białe napisy z subtelnym cieniem i obrysem bez poświaty',
  },
];

export const CAPTION_COLORS = {
  white_red: {
    activeHex: '#FF1414',
    headlineHex: '#FFFFFF',
    headlineAss: '&H00FFFFFF&',
    activeAss: '&H001414FF&',
    glowAss: '&H000000FF&',
    inactiveGlowPrimaryAss: '&H000A0AE0&',
    inactiveGlowBorderAss: '&H000808C8&',
    outlineAss: '&H00000000&',
    hasRedGlow: true,
  },
  red_karaoke: {
    activeHex: '#FF1414',
    headlineHex: '#FF1414',
    headlineAss: '&H001414FF&',
    activeAss: '&H001414FF&',
    glowAss: '&H000000FF&',
    inactiveGlowPrimaryAss: '&H000A0AE0&',
    inactiveGlowBorderAss: '&H000808C8&',
    outlineAss: '&H00000000&',
    hasRedGlow: true,
  },
  neutral: {
    activeHex: '#FFFFFF',
    headlineHex: '#FFFFFF',
    headlineAss: '&H00FFFFFF&',
    activeAss: '&H00FFFFFF&',
    glowAss: '&H88000000&',
    inactiveGlowPrimaryAss: '&HAA000000&',
    inactiveGlowBorderAss: '&HAA000000&',
    outlineAss: '&H00000000&',
    hasRedGlow: false,
  },
} as const;

export function getCaptionColors(style?: CaptionStyle) {
  return CAPTION_COLORS[style && style in CAPTION_COLORS ? style : DEFAULT_CAPTION_STYLE];
}
