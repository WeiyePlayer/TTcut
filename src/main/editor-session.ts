/**
 * The analysis whose custom edit the desktop window has loaded. The window
 * autosaves that draft from memory, so the CLI must not write it meanwhile.
 */
let editingAnalysisId: string | null = null;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function setDesktopEditingAnalysis(value: unknown): void {
  editingAnalysisId = typeof value === 'string' && UUID.test(value) ? value : null;
}

export function desktopEditingAnalysis(): string | null {
  return editingAnalysisId;
}
