import { Page, expect } from '@playwright/test';
import { AppPage } from '../base/app.page';

type ArztData = {
  salutation: string;
  title: string;
  firstName: string;
  lastName: string;
  doctorId: string;
};

export class ArztManagementPage {
  constructor(private page: Page) {}

  // ---------- helpers ----------
  private rnText(text: string) {
    return this.page.locator('div').filter({ hasText: text }).last();
  }

  async openArztManagement() {
    await this.page.waitForLoadState('domcontentloaded');
    // Nested under the "Admin" sidebar submenu; AppPage.navTo expands it. Nav entries expose no
    // <button>/role=button in this build.
    await new AppPage(this.page).navTo('Arzt Management');
  }

  /**
   * The "add doctor" button.
   *
   * RC 3.12 (#3337) finished translating this label: `doctors.controls.add_doctor` went from the
   * half-English "Add Arzt" to **"Arzt hinzufügen"**. Production has not taken that build, and this
   * page object drives both environments, so both spellings are accepted.
   */
  async openAddArzt() {
    await this.page
      .getByText(/^(Arzt hinzufügen|Add Arzt)$/)
      .last()
      .click({ timeout: 20_000 });
  }

  /**
   * The redesigned add/edit form (staging, 2026-10) addresses every field by testid
   * (`doctor-field-<name>`). Anrede and Titel are no longer text boxes but buttons opening a
   * `[role="dialog"]` of `[role="radio"]` options ("Herrn" / "Frau" — "Herr" is accepted and mapped).
   * The older build (placeholder text boxes "z.B. Herr, Frau" …) is still handled.
   */
  async fillArztForm(data: ArztData) {
    const lanr = this.page.getByTestId('doctor-field-doctorId');
    if (await lanr.waitFor({ state: 'visible', timeout: 20_000 }).then(() => true, () => false)) {
      await lanr.fill(data.doctorId);
      await this.pickOption('doctor-field-salutation', data.salutation === 'Herr' ? 'Herrn' : data.salutation);
      await this.pickOption('doctor-field-title', data.title);
      await this.page.getByTestId('doctor-field-firstName').fill(data.firstName);
      await this.page.getByTestId('doctor-field-lastName').fill(data.lastName);
      return;
    }
    await this.page.getByRole('textbox', { name: 'z.B. Herr, Frau' }).fill(data.salutation);
    await this.page.keyboard.press('Tab');
    await this.page.getByRole('textbox', { name: 'z.B. Dr., Prof.' }).fill(data.title);
    await this.page.keyboard.press('Tab');
    await this.page.getByRole('textbox', { name: 'Geben Sie den Vornamen ein' }).fill(data.firstName);
    await this.page.keyboard.press('Tab');
    await this.page.getByRole('textbox', { name: 'Geben Sie den Nachnamen ein' }).fill(data.lastName);
    await this.page.getByRole('textbox', { name: 'Geben Sie die Arzt-ID ein' }).fill(data.doctorId);
  }

  /** Opens a dropdown field by testid and picks the `[role="radio"]` option matching `option`. */
  private async pickOption(testId: string, option: string) {
    await this.page.getByTestId(testId).click({ timeout: 10_000 });
    // The radio's text starts with an icon glyph, so match the label leaf exactly instead.
    const choice = this.page
      .getByRole('dialog')
      .getByRole('radio')
      .filter({ has: this.page.getByText(option, { exact: true }) })
      .first();
    try {
      await choice.click({ timeout: 10_000 });
    } catch (e) {
      await this.page.keyboard.press('Escape');
      throw e;
    }
  }

  async selectPractice(practiceName: string) {
    const trigger = this.page.getByTestId('doctor-field-practice');
    if (await trigger.isVisible().catch(() => false)) await trigger.click();
    else await this.rnText('Wählen Sie eine Praxis').click();
    // The picker opens a search-enabled list; wait for the dialog, then filter.
    const dialog = this.page.getByRole('dialog');
    await dialog.waitFor({ state: 'visible', timeout: 15_000 });
    // "Search" → "Suchen" in v3.11.0; accept either so Production's older build still resolves.
    const searchBox = this.page.getByRole('textbox', { name: /^(Search|Suchen)$/ }).first();
    if (await searchBox.isVisible().catch(() => false)) {
      await searchBox.fill(practiceName);
    }
    const option = dialog.getByText(practiceName, { exact: false }).first();
    await option.waitFor({ state: 'visible', timeout: 20_000 });
    await option.click();
  }

  async save() {
    await this.page.getByTestId('doctor-save').or(this.page.getByRole('button', { name: 'Speichern', exact: true })).first().click();
  }

  /**
   * Asserts an Arzt is present in the list, by name. Use this as the post-condition for
   * create/update — this build renders NO success toast (the old `getByTestId('surface')` snackbar
   * is gone), so the persisted row is the only observable outcome.
   */
  async expectArztInList(name: string) {
    await expect(this.page.locator('#root')).toContainText(name, { timeout: 15_000 });
  }

  /**
   * The list's search box. The redesigned list labels it "Ärzte durchsuchen" (placeholder
   * "Name oder LANR suchen …"); the older build used "Suche nach Name oder Praxis...".
   */
  async search(text: string) {
    const search = this.page
      .getByRole('textbox', { name: 'Ärzte durchsuchen' })
      .or(this.page.getByRole('textbox', { name: 'Suche nach Name oder Praxis...' }))
      .first();
    await search.waitFor({ state: 'visible', timeout: 30_000 });
    await search.fill(text);
    await search.press('Enter');
  }

  /**
   * Opens the edit form of the first row whose name contains `name`. Each row now ends in an
   * "Aktionen für <name>" button opening a menu with "Bearbeiten" / "Löschen".
   */
  async openEditForRow(name: string) {
    const actions = this.page.getByRole('button', { name: new RegExp(`^Aktionen für .*${name}`) }).first();
    await actions.waitFor({ state: 'visible', timeout: 30_000 });
    await actions.click();
    await this.page.getByRole('menuitem', { name: 'Bearbeiten' }).click({ timeout: 10_000 });
  }

  async deleteArzt(name: string) {
    const row = this.page.locator('#root').filter({ hasText: name });
    const deleteIcon = row.locator('svg').last();
    await deleteIcon.scrollIntoViewIfNeeded().catch(() => {});
    await deleteIcon.click({ force: true });

    await this.page.getByRole('button', { name: 'Arzt löschen' }).click();
    await this.page
      .getByTestId('modal-surface')
      .getByRole('button', { name: 'Löschen' })
      .click();
  }

  /**
   * Formerly waited for a success snackbar to appear and clear before the next action. This build
   * shows no toasts at all, so there is nothing to wait out — kept as a settle-only pause for the
   * (currently `test.fixme`'d) delete flows that call it.
   */
  async expectToastAndWaitToDisappear(_text: string) {
    await this.page.waitForTimeout(1500);
  }
}
