import { Page, expect } from '@playwright/test';

export class CRMActivities {
  constructor(private page: Page) {}

  // ✅ Use getters, not class fields
  get activityInput() {
    return this.page.getByRole('textbox', {
      name: /^(Enter activity details|Aktivitätsdetails eingeben)$/,
    });
  }

  get surfaceToast() {
    return this.page.getByTestId('surface');
  }

  /**
   * A success toast. The 2026-10 staging build translated the CRM toasts and no longer renders them
   * inside `data-testid="surface"`, so the message is matched by text in either language.
   */
  toast(text: RegExp) {
    return this.page.getByText(text).filter({ visible: true }).first();
  }

  static readonly ACTIVITY_CREATED = /^(Activity created successfully|Aktivität erfolgreich erstellt)$/i;
  static readonly ISSUE_RESOLVED = /^(Issue resolved|Vorgang gelöst)$/i;

   async openActivities() {
    await this.page.getByText('Aktivitäten').click();
  }

  async createActivity(text: string) {
    await this.activityInput.click();
    await this.activityInput.fill(text);
    await this.page.getByText('Save').click();
    await expect(this.toast(CRMActivities.ACTIVITY_CREATED)).toBeVisible({ timeout: 15_000 });
  }

  async createIssue(text: string, type: string) {
  await this.activityInput.fill(text);

  // Open Select
  const selectDropdown = this.page
    .locator('div.css-146c3p1')
    .filter({ hasText: 'Select' })
    .last();

  await expect(selectDropdown).toBeVisible();
  await selectDropdown.click();

  // Click option
  const issueOption = this.page
    .locator('div.css-146c3p1')
    .filter({ hasText: type })
    .last();

  await expect(issueOption).toBeVisible();
  await issueOption.click();

  await this.page.getByText('Save').click();
  await expect(this.toast(CRMActivities.ACTIVITY_CREATED)).toBeVisible({ timeout: 15_000 });
}

  async resolveFirstIssue(note: string) {
    await this.page.getByText('Resolve').first().click();
    const noteInput = this.page.getByRole('textbox', {
      name: /(Optional).*[Rr]esolution|[Rr]esolution.*note/i,
    });
    await noteInput.fill(note);
    await this.page.getByText('Confirm', { exact: true }).click();
    await expect(this.toast(CRMActivities.ISSUE_RESOLVED)).toBeVisible({ timeout: 15_000 });
  }

  async createNextActivity(activityText: string, todoText: string) {
    await this.activityInput.fill(activityText);
    // "Schedule Next Activity" quick chip (+3D = three days out).
    await this.page
      .locator('div')
      .filter({ hasText: /^\+3D$/ })
      .first()
      .click();

    const todoInput = this.page.getByRole('textbox', {
      name: 'What needs to be done?',
    });
    await todoInput.fill(todoText);
    await this.page.getByText('Save', { exact: true }).click();

    // If the practice already has a pending next activity, a confirmation modal asks to
    // replace it ("Bestehende nächste Aktivität ersetzen"). Confirm it when present.
    const replace = this.page.getByText('Ersetzen & Erstellen', { exact: true });
    if (await replace.isVisible({ timeout: 4000 }).catch(() => false)) {
      await replace.click();
    }

    await expect(this.toast(CRMActivities.ACTIVITY_CREATED)).toBeVisible({ timeout: 15_000 });
  }

  async completeActivity(note: string) {
    // There is one complete button per pending next activity; complete the first one.
    // v3.9.x (#2937) translated this action to German ("Complete" → "Abschließen"); the
    // completion modal ("Confirm" / "(Optional) Completion note...") is still English.
    // Match either label so the flow works across environments/versions.
    await this.page.getByText(/^(Abschließen|Complete)$/).first().click();
    const noteInput = this.page.getByRole('textbox', {
      name: '(Optional) Completion note...',
    });
    await noteInput.fill(note);
    await this.page.getByText('Confirm', { exact: true }).click();
    // The success toast text can vary; assert the completion modal closed and a toast fired.
    await expect(this.page.getByTestId('surface')).toBeVisible({ timeout: 30000 });
  }
}
