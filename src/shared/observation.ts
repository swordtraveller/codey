/** Only opaque, short-lived ids cross the preload boundary. */
export type WindowChoice = { id: string; label: string }
export type ObservationStatus =
  | { id: string; unavailable: true }
  | { id: string; unavailable: false; title: string; hasControls: boolean; capturedAt: number }
