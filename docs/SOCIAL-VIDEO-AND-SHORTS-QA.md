# Social-video production and Shorts QA

This guide applies the `muapi-social-media-video` and `shorts-editor-qa` workflows to Bankier Stock Studio 9:16. It complements the implemented pipeline: 4–8-scene scripts, Pixabay-first/Pexels-fallback vertical stock search, AI visual reranking, Polish TTS, FFmpeg assembly, captions, and pre-/post-render QA. Do not replace this project's stock-video workflow with a Google Flow or Seedance workflow.

## Editorial brief

Before drafting, use the supplied article/news and its URL as the source of truth. Preserve publication date, units, scope, caveats, and uncertainty. Do not invent figures, quotes, outcomes, or claims. Finance-market statements must distinguish evergreen education from current reporting; avoid presenting the video as personalized investment advice.

Write for Polish-speaking viewers interested in personal finance and markets. Match the article's stakes with a trustworthy, direct, energetic tone; don't use sensational framing that overstates the source. Start with the point, question, or audience problem—never a greeting or logo. Each scene must add one new sourced fact, example, contrast, step, or consequence. Fit the narration to the approved runtime and natural Polish cadence; do not conceal bad timing by speeding up voice segments.

## Storyboard and visual direction

For each scene, provide timing, concrete visual action, a distinct shot/framing or camera move, verbatim Polish voiceover, brief phone-readable caption, and specific stock-search criteria. Give the opening scene a hook and the final scene one explicit CTA. Captions must preserve the spoken meaning, not introduce unsupported facts.

Direct each scene with physically filmable details: subject, action, environment, lens/framing, camera movement, and light. Use a coherent visual palette and continuity where appropriate, but ensure the scenes are not repetitive. When preparing a separate director brief, include sound direction; keep that brief distinct from Pixabay search keywords.

## Pixabay/Pexels asset rules

Pixabay is the primary provider and Pexels is the configured fallback. Keep the existing requirements: portrait Full HD at least 1080×1920, sensible clip duration, unique clips across scenes, deterministic exclusion checks, and visual reranking against narration and caption. Prefer the most scene-specific available stock; reject a clip when it contradicts the spoken currency, institution, sector, or event. Use a neutral finance/business metaphor rather than a misleading literal visual when exact footage is unavailable.

Retain the provider, creator, source-page URL, and query with the selected asset wherever the existing data model allows. Do not imply a clip depicts a real named company, person, event, or market data unless the footage establishes that. Respect provider terms and any required attribution. Do not search or select stock based on a person's protected traits.

## Script approval gate

Before creating a render job, inspect the full storyboard and resolve blockers. Confirm:

- the hook accurately represents the source and the first shot starts with it;
- every non-obvious factual claim is traceable to the supplied source or an explicitly cited verified source;
- the number of scenes, runtime, and Polish word density fit this project's configured limits;
- each scene has a distinct, relevant visual query and does not repeat another scene's clip;
- voiceover, on-screen caption, scene visuals, and CTA agree;
- offer/affiliate copy, if enabled, is disclosed and follows the app's configured placement rules.

Use the app's existing script/generator QA as the authority for its scene/runtime schema. Do not impose a generic eight-scene, 18-second template when the project's generated script uses a different approved scene count.

## Final-render review

After rendering, report editorial and technical QA separately. Editorial review covers hook/source fidelity, progression, redundancy, visual relevance, caption/voiceover match, offer placement, and CTA. Technical review covers duration, dimensions/aspect ratio, audio presence and level, black frames, file size, captions, and the server's QA report. Inspect or play the actual MP4; metadata alone cannot confirm semantic fit, polish, or caption/audio synchronization. Mark sync as an impression unless the audio and caption timing were directly compared.

Do not render a blocked storyboard. Render one approved file per pass; do not automatically start a second render after a QA failure. Record warnings and ask for human review when visual semantics or final polish cannot be determined reliably.
