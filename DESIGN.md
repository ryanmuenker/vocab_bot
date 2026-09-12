# Design

## Source of truth
- Status: Draft — spatial inspector proposal, awaiting user design feedback.
- Last refreshed: 2026-09-10.
- Primary product surfaces: Worker `/inspector`; proposed Word neighborhoods mode.
- Evidence reviewed: `worker/src/inspector-page.ts`, `worker/src/index.ts`, `worker/src/domain/inspector.ts`, `worker/src/vocabulary-companion.ts`, `worker/src/storage/schema.ts`, `worker/test/inspector.test.ts`, `worker/test/index.test.ts`, `worker/wrangler.jsonc`, root and Worker README files.
- Existing design evidence: inspector inline CSS and behavior; no existing DESIGN.md found. No screenshot baseline reviewed.
- This draft records a proposal, not implemented or deployed behavior. The interactive conversation preview uses illustrative words and learning states, never a production export.

## Brand
- Personality: quiet, tactile, scholarly; extend the inspector's paper palette, monospace chrome, and restrained dark borders.
- Trust signals: visible relation labels, definition provenance, real learning status, and stable navigation.
- Avoid: decorative dashboards, random node colors, continuous drifting layouts, and unreadably tiny labels.

## Product goals
- Browse the entire personal vocabulary spatially, including learned and learning words.
- Make words the user confuses easy to find and compare in context.
- Show why words are neighbors: spelling/sound resemblance, related meanings, or verified shared origins.
- Non-goals: replacing the review scheduler, automatically declaring words mastered, or presenting suggested relationships as established facts.
- Success signals: find a known word, inspect its nearest relevant neighbors, understand a distinction, and return without losing map position.

## Personas and jobs
- Primary persona: the vocabulary owner, who struggles to distinguish similar-looking words with different meanings.
- Jobs: explore a growing collection, revisit confusing pairs, and develop memorable spatial associations.
- Contexts: desktop exploration with trackpad/mouse; mobile lookup and focused comparison.

## Information architecture
- Retain Memory Atlas as the inspector identity and reuse its authentication.
- Add a spatial Word neighborhoods mode within the inspector.
- Primary view is a two-dimensional scrollable/pannable map, not a table. This follows the user's explicit clarification.
- Controls: existing search/status filtering, organization lens, zoom, and overview. Selection opens contextual definitions and comparison.
- Initial lens: Easy to confuse. Meaning is an alternate arrangement. Shared roots are a separate connection type and eventual lens when supported by verified data.
- A word may have multiple relations and senses. Do not force each entry into one exclusive family.
- All entries remain discoverable, including isolated nodes and words without verified relationship metadata. Report unique entry totals, not duplicated group memberships.

## Design principles
- Position encodes the chosen relationship lens; distance is a browsing aid, not a numerical linguistic score.
- Stable placement supports revisiting: retain coordinates across selection, search, and ordinary refresh; accommodate new nodes without reshuffling the whole collection.
- Reveal connections for the selected node and its neighborhood; avoid drawing every edge at once.
- Distinguish lookalikes from common roots and semantic overlap. A shared prefix does not establish a shared lexical base.
- Explain overlap honestly: extol/exalt share a praise sense; effulgent/effusive differ; effulgent/refulgent substantially overlap.
- Tradeoff: a complete force-directed network exposes connectivity but can obscure labels and destroy stable positions. Prefer deterministic, saved placement with bounded neighborhoods and collision avoidance.

## Visual language
- Color: existing paper/panel/ink palette; rust for learning, green for memorized. Pair status color with text.
- Typography: existing monospace for words and navigation; large legible word labels. Detail text must remain readable independently of zoom.
- Spacing/layout rhythm: generous gaps between neighborhoods, tighter gaps among related words. Spatial gaps carry meaning.
- Shape/radius/elevation: restrained rectangular word labels; optional faint organic neighborhood outlines; selected word has a stronger border.
- Motion: no continuous physics. Honor reduced motion for any optional transition between arrangements.
- Imagery/iconography: no images required; use text-first navigation and small labeled controls.

## Components
- Reuse: authenticated shell, search, status filters, selection state, definition/example content, and pan/zoom concepts.
- New: spatial world, labeled relation edges, layout lens, overview control, contextual pair comparison, and isolated-word treatment.
- States: selected, related, filtered, offscreen, ungrouped, and metadata unavailable.
- Ownership: production inspector source and Worker domain projection; do not introduce a second frontend framework or design system.

## Accessibility
- Target: WCAG 2.2 AA interactions and readable text.
- Keyboard/focus: native word buttons; focusing an offscreen word brings it into view; visible focus; zoom and overview usable without dragging.
- Contrast/readability: keep detail text at normal size; hide optional low-zoom metadata instead of reducing important text indefinitely.
- Screen readers: named map region, labeled word/status controls, textual relationships, and polite selection announcement.
- Avoid hover-only meaning or color-only relation distinctions. Shared origin uses a solid line; confusion uses a dashed line plus text.
- Provide an accessible list/search route to every word alongside the spatial surface in implementation.

## Responsive behavior
- Desktop: dominant map with existing sidebar or a compact comparison band, chosen after viewport inspection.
- Mobile: readable local neighborhood rather than fitting every word into a tiny screen; comparison below the map.
- Touch: drag to pan, explicit zoom controls, non-overlapping touch targets, and accessible selection.
- Wheel/trackpad: scroll pans the map, modifier+wheel zooms around the pointer. Ordinary page scrolling remains available outside the map.

## Interaction states
- Loading: shell remains legible while vocabulary loads; no invented counts.
- Empty: distinguish an empty library from search with no matches and a word with no verified neighbors.
- Error: preserve existing data/viewport on refresh failure; show an actionable error.
- Success: selected word, relation reason, relevant senses, example sentences, and concise distinction.
- Disabled: unsupported root/sound metadata must not produce misleading active controls.
- Offline/slow network: preserve loaded exploration where possible and identify stale data.

## Content voice
- Tone: concise and explanatory.
- Terminology: Easy to confuse, Related meaning, Shared root, Learning, Memorized.
- Microcopy: say “suggested lookalike” for algorithmic candidates and reserve “I confuse these” for explicit user evidence.
- Examples should illustrate actual usage; roots and synonyms do not alone determine interchangeability.

## Implementation constraints
- Framework/styling: inline HTML/CSS/JavaScript served by the Cloudflare Worker; current CSP permits same-origin data and inline assets. No new dependency is required for an initial DOM/SVG map.
- Existing data path: GET `/inspector` -> authenticated GET `/admin/inspector-data` -> owner VocabularyCompanion -> SQLite inspector projection. The projection returns every entry and all senses/cards; recent attempts are bounded to three per entry, not the entries themselves.
- Available: normalized/display text, definitions, POS, examples, source context, status, due information, and scheduling data.
- Missing: structured etymology, pronunciation, embeddings, and saved word-pair relationships. Current attempt projection also lacks answer text. Do not infer personal confusion pairs from grades alone.
- Initial implementation: deterministic spelling-based candidate neighbors, stable layout, selection, search, zoom, comparison of existing senses, and full-library coverage including singletons. Label spelling candidates honestly. This is only the first data layer, not completion of verified root/semantic relationships.
- Subsequent data layer: persist typed relationships by entry/sense ID, their source/provenance, user overrides, and cached comparison explanations. Source or review etymology before displaying it as verified. Generate enrichment at ingestion/backfill, not on every map load. Choose semantic retrieval after inspecting real collection scale; an embedding model alone is not a source for etymology or personal confusion.
- Scale: avoid complete O(n²) browser comparisons, unbounded DOM rendering, and whole-library model calls on page load. Use candidate indexes, bounded neighbor degree, viewport rendering, collision avoidance, and stable IDs. Profile with a representative authenticated collection before choosing a heavier renderer.
- Preserve exact Worker configuration. Do not change Python or deploy for a design prototype.
- Verification for implementation: focused inspector tests, then full Worker suite and typecheck. Cover isolated words, multiple senses, relation labels, deterministic positions, unique totals, filters, and malicious content. Browser-check keyboard, pan/zoom, pointer selection vs drag, and narrow layouts.
- Deployment requires explicit task authorization, a reviewed dry run, and deployed-version/live-path evidence.

## Open questions
- [ ] User feedback on the interactive spatial concept: neighborhood spacing, comparison placement, and primary organization lens.
- [ ] Actual collection scale from authenticated deployed data before performance decisions; no production counts inferred during this design task.
- [ ] Choose a reliable etymology source and verification workflow before enriching root relationships.
- [ ] Decide whether to support manually pinning pairs and moving nodes after the core exploration interaction is validated.

## Definition references for the illustrative preview
- https://www.merriam-webster.com/dictionary/extol
- https://www.merriam-webster.com/dictionary/exalt
- https://www.merriam-webster.com/dictionary/exult
- https://www.merriam-webster.com/dictionary/effulgent
- https://www.merriam-webster.com/dictionary/effusive
- https://www.merriam-webster.com/dictionary/refulgent
- https://www.etymonline.com/word/effulgent

The preview is a design sketch with fixed illustrative positions. It does not compute similarities, load the live collection, or implement the production persistence and scaling requirements above.
