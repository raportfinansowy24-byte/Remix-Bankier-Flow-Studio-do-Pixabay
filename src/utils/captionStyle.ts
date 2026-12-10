import type { CaptionStyle } from '../types.ts';

export const DEFAULT_CAPTION_STYLE: CaptionStyle = 'white_red';

export const CAPTION_STYLE_OPTIONS: Array<{
  id: CaptionStyle;
  label: string;
  description: string;
}> = [
  {
    id: 'white_red',
    label: 'Biały + czerwony (Shorts)',
    description: 'Białe słowa, czerwone aktywne słowo i czerwona poświata',
  },
  {
    id: 'red_karaoke',
    label: 'Czerwony nagłówek + karaoke',
    description: 'Czerwony nagłówek i aktywne słowo z poświatą',
  },
  {
    id: 'neutral',
    label: 'Neutralny',
    description: 'Czyste białe napisy z czarnym obrysem bez poświaty',
  },
];

export const CAPTION_COLORS = {
  white_red: {
    activeHex: '#FF1414',
    headlineHex: '#FFFFFF',
    headlineAss: '&H00FFFFFF&',
    activeAss: '&H001414FF&',
    glowAss: '&H000000FF&',
    inactiveGlowPrimaryAss: '&H551010E8&',
    inactiveGlowBorderAss: '&H660C0CD8&',
    outlineAss: '&H00000000&',
    hasRedGlow: true,
  },
  red_karaoke: {
    activeHex: '#FF1414',
    headlineHex: '#FF1414',
    headlineAss: '&H001414FF&',
    activeAss: '&H001414FF&',
    glowAss: '&H000000FF&',
    inactiveGlowPrimaryAss: '&H551010E8&',
    inactiveGlowBorderAss: '&H660C0CD8&',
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
