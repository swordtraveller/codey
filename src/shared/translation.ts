export type TranslationResult =
  | { ok: true; text: string }
  | { ok: false; error: 'translationEmpty' | 'translationTooLong' | 'translationQuota' | 'translationFailed' }
