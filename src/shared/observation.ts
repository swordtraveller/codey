/** Only opaque, short-lived ids cross the preload boundary. */
export type WindowChoice = { id: string; label: string }
// Numeric diagnostics only. Never persist window titles, text, handles or pixels here.
export type CaptureMetrics = {
  screenshotMs: number
  accessibilityMs: number
  controlCount: number
  width: number
  height: number
  imageBytes: number
}
export type ObservationTokens = {
  controls: number
  history: number
  imageBudget: number
  totalInput: number
}
export type ObservationMetrics = {
  captureMs: number
  modelMs?: number
  capture?: CaptureMetrics
  estimatedTokens?: ObservationTokens
}
export type ObservationStatus =
  | { id: string; unavailable: true }
  | { id: string; unavailable: false; title: string; hasControls: boolean; capturedAt: number }
