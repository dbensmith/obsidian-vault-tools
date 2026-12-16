# Omnisearch (`omnisearch`)

Upstream: https://github.com/scambier/obsidian-omnisearch. Omnisearch documents two companion plugins for non-note content: Text Extractor (https://github.com/scambier/obsidian-text-extractor) for PDF, Office document, and image OCR indexing, and AI Image Analyzer (https://github.com/Swaggeroo/obsidian-ai-image-analyzer) for AI image indexing. AI Providers (https://github.com/pfrankov/obsidian-ai-providers) is AI Image Analyzer's recommended way to configure AI backends, so setup seeds it alongside them.

## What setup seeds

- The four plugins above, only if the vault lacks each one (latest upstream release; never overwritten).
- Omnisearch settings from `config/plugin-data/omnisearch.json`, only if the vault has no Omnisearch settings yet. The seeded settings turn on PDF, Office document, and image OCR indexing (via Text Extractor) and leave AI image indexing off. Every other Omnisearch setting keeps its upstream default, which the plugin fills in for keys the seeded file omits.

## Mobile and the desktop-only exception

- `omnisearch`, `text-extractor`, and `ai-providers` are not desktop-only. Text extraction itself (OCR, PDF and Office parsing) runs on desktop; on mobile, Text Extractor serves the cached text synced from desktop, so mobile Omnisearch still finds that content.
- `ai-image-analyzer` is the one deliberate exception to the mobile-safe rule in [Add a plugin](../how-to/add-a-plugin.md): its upstream manifest is desktop-only (`isDesktopOnly: true`). Setup seeds and syncs it like every plugin, Obsidian mobile does not load it, and its analysis cache syncs with the vault. See the [plugin policy](../explanation/plugin-policy.md).

## What you must do

Nothing per device for note, PDF, Office document, and OCR image search. The first desktop indexing extracts the text: Text Extractor needs one internet connection to download OCR language files, and extraction is best-effort upstream (PDF extraction often fails).

For AI image search (optional, desktop only):

1. Configure a vision-capable provider on a desktop. The lowest-maintenance setup for either a self-hosted or a cheap/free remote model is AI Providers: add the endpoint there (a self-hosted Ollama or OpenAI-compatible server, or a remote provider), paste any API key, and enable Vision for the model. AI Image Analyzer's built-in providers (Ollama by default; also Gemini and llama.cpp) work without AI Providers if you prefer one fixed backend. Enter keys only in Obsidian; never commit them to this repository.
2. In AI Image Analyzer settings, select the vision model.
3. In Omnisearch settings, enable Images AI indexing. Omnisearch clears its cache when indexing settings change, and may ask you to restart Obsidian.

Until step 3, AI results stay out of the index and Text Extractor OCR remains the image fallback.

Setup does not seed `cm-chs-patch`, the Chinese word-segmentation companion Omnisearch mentions. Add it with [Add a plugin](../how-to/add-a-plugin.md) if you index Simplified Chinese text.

## What not to change

- Do not expect setup to enable indexing in a vault that already has Omnisearch settings: seeded settings apply only when a vault has none yet, and setup never overwrites plugin settings. Toggle indexing in Omnisearch settings in such a vault instead.
- Do not put provider API keys in `config/plugin-data/` or anywhere tracked in this repository. Provider configuration is vault plugin data entered in Obsidian; like other plugin data, it syncs through Obsidian Sync with the vault.
