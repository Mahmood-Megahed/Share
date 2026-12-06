export class BackNavigationStack {
  private readonly sheets: Array<{ dialog: HTMLDialogElement; staging: boolean }> = [];
  register(dialog: HTMLDialogElement, staging: boolean): () => void {
    const entry = { dialog, staging };
    this.sheets.push(entry);
    return () => { const index = this.sheets.indexOf(entry); if (index >= 0) this.sheets.splice(index, 1); };
  }
  dismissOverlay(): boolean {
    const top = this.sheets.findLast((entry) => entry.dialog.open);
    if (!top || top.staging) return false;
    top.dialog.close();
    return true;
  }
  get dropTarget(): HTMLElement {
    return this.sheets.findLast((entry) => entry.dialog.open)?.dialog ?? document.body;
  }
}
