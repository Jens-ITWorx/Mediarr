# Subtitle Platform

Mediarr must replace Bazarr-class automation, not merely call OpenSubtitles.

## Model

- ProviderAdapter + capability metadata
- LanguageProfile
- SubtitleRequirement (language, forced, HI/SDH, cutoff, minimum score)
- SubtitleInventory (embedded + external)
- SubtitleCandidate + score/explanation
- SubtitleSearch job
- SubtitleUpgrade decision
- Synchronization/PostProcess job
- SubtitleArtifact lineage (original/extracted/downloaded/synced/translated)

## Core semantics

Support:
- multiple providers and priority/health;
- provider-specific credentials/rate limits/throttling/circuit breaking;
- language profiles scoped by domain/tag/library;
- normal/forced/HI/SDH distinctions, including exclusion modes;
- regional/custom language equivalence mapping;
- audio-language exclusion rules;
- embedded subtitle inspection;
- **manual embedded extraction**;
- external subtitle file discovery;
- wanted queue with reason;
- manual candidate search;
- automatic search and adaptive retries;
- upgrades toward cutoff/score;
- preview before manual replacement where practical;
- safe replacement/backups;
- robust charset detection + UTF-8 normalization;
- optional sync;
- optional local transcription (Whisper/SubGen-like adapter) without mandatory cloud AI;
- optional translation provider/local adapter with original preserved and explicit translated lineage.

## Choosing a profile for films and episodes

The acquisition settings allow an administrator to pair one library tag with one
subtitle profile. This rule is off until saved. Tag the film or parent series.
An explicit representation setting (including subtitles disabled) takes precedence.
Next come the tag, foreign audio, the domain default and the fallback profile.
The tag rule operates on existing ownership links and never attaches files.

With the rule enabled, ambiguous ownership, a private file, an unreadable rule or a
matched tag with a missing profile prevents automatic placement through that rule.
Remove or correct an invalid rule in the same settings panel. A file without the
selected tag continues through the remaining defaults when ownership is clear.

## Explainability

Every candidate exposes provider, language/flags, hearing-impaired/forced state, match method, hash match if available, release match, score penalties and cutoff outcome.

Every transformation preserves lineage: the user can distinguish the provider original from synchronized or translated derivatives.
