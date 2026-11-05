import { test, expect } from '../../fixtures/session';
import { execFileSync } from 'child_process';

/**
 * PRODUCTION — RC 3.17 #4293 (commit 531c184d9d): API warnings go to Sentry Logs, errors stay issues,
 * MissingIkException opens no issue, ad-hoc console SQL sends nothing, the "someone must act" logs are errors.
 *
 * Where a log lands is visible only in the Sentry project; no screen or API answer shows it, and producing a
 * warning or a MissingIk refusal on production means a write. So this file checks the BUILD production runs:
 * the Deploy Live run's head commit (read through `gh`) must contain 531c184d9d, and the config and code at
 * that commit must route as the ACs say. Needs an authenticated `gh`; skips otherwise. Reads no Flow data.
 */
const REPO = 'therapios/monorepo';
const FIX = '531c184d9d';
const gh = (args: string[]) => execFileSync('gh', args, { encoding: 'utf8', maxBuffer: 50 * 1024 * 1024 });
const file = (sha: string, path: string) => Buffer.from(JSON.parse(gh(['api', `repos/${REPO}/contents/${path}?ref=${sha}`])).content, 'base64').toString('utf8');

test.describe('PRODUCTION #4293 Sentry issues vs logs, in the deployed build (read-only)', () => {
  test.describe.configure({ mode: 'serial' });
  let sha = '';
  test.beforeAll(() => {
    try { gh(['auth', 'status']); } catch { test.skip(true, 'gh is not authenticated'); }
    const runs = JSON.parse(gh(['run', 'list', '-R', REPO, '--workflow', 'deploy-live.yml', '--status', 'success', '--limit', '1', '--json', 'headSha,createdAt,headBranch']));
    sha = runs[0].headSha;
    console.log(`  production deploy: ${runs[0].headBranch} ${sha.slice(0, 10)} at ${runs[0].createdAt}`);
  });

  test('the production build contains the fix', { tag: ['@SuperAdmin', '@SentryRouting4293', '@ReadOnly'] }, () => {
    const status = JSON.parse(gh(['api', `repos/${REPO}/compare/${FIX}...${sha}`])).status;
    console.log(`  ${FIX} vs deployed ${sha.slice(0, 10)}: ${status}`);
    expect(['ahead', 'identical']).toContain(status);
  });

  test('AC1–AC3/AC7 — prod handlers: issues from error, Logs from warning, logs scrubbed like issues', {
    tag: ['@SuperAdmin', '@SentryRouting4293', '@ReadOnly'],
  }, () => {
    const services = file(sha, 'api/config/services.yaml');
    expect(services).toMatch(/Sentry\\Monolog\\Handler:[\s\S]{0,200}\$level: !php\/const Monolog\\Level::Error/);
    expect(services).toMatch(/Sentry\\Monolog\\LogsHandler:[\s\S]{0,200}\$logLevel: !php\/const Monolog\\Level::Warning/);
    const prod = file(sha, 'api/config/packages/monolog.yaml').split(/^when@/m).find((b) => b.startsWith('prod')) ?? '';
    expect(prod, 'the prod block').toMatch(/sentry:\s+type: service\s+id: Sentry\\Monolog\\Handler\s+level: error/);
    expect(prod).toMatch(/sentry_logs:\s+type: service\s+id: Sentry\\Monolog\\LogsHandler\s+level: warning/);
    const sentry = file(sha, 'api/config/packages/sentry.yaml');
    expect(sentry).toMatch(/enable_logs: true/);
    expect(sentry).toMatch(/before_send_log: 'App\\Sentry\\PiiScrubberLog'/);
    expect(file(sha, 'api/src/Sentry/PiiScrubberLog.php')).toMatch(/onBeforeSendLog/);
    console.log('  Handler ≥ Error (issues), LogsHandler ≥ Warning (logs), info in CloudWatch only; before_send_log = PiiScrubberLog');
  });

  test('AC4/AC5 — MissingIkException is ignored; dbal:run-sql / doctrine:query:sql are dropped', {
    tag: ['@SuperAdmin', '@SentryRouting4293', '@ReadOnly'],
  }, () => {
    const sentry = file(sha, 'api/config/packages/sentry.yaml');
    const ignore = sentry.slice(sentry.indexOf('ignore_exceptions:'));
    expect(ignore).toContain("'App\\Exception\\MissingIkException'");
    const scrub = file(sha, 'api/src/Sentry/PiiScrubber.php');
    expect(scrub).toMatch(/AD_HOC_COMMANDS = \['dbal:run-sql', 'doctrine:query:sql'\]/);
    for (const hook of ['onBeforeSend', 'onBeforeSendTransaction', 'onBeforeSendLog']) expect(scrub, hook).toContain(`function ${hook}`);
  });

  test('AC6 — the logs that need a person are errors and name their invoice / entity', {
    tag: ['@SuperAdmin', '@SentryRouting4293', '@ReadOnly'],
  }, () => {
    const cases: [string, RegExp][] = [
      ['api/src/Controller/PkvInvoiceDownloadController.php', /->error\('Invoice download: no stored PDF for invoice \{invoiceId\}'/],
      ['api/src/Controller/CopaymentInvoiceDownloadController.php', /->error\('Invoice download: no stored PDF for invoice \{invoiceId\}'/],
      ['api/src/Controller/StornoInvoiceDownloadController.php', /->error\('Storno download: no stored PDF for invoice \{invoiceId\}'/],
      ['api/src/Service/UserService.php', /->error\('Personio company value "\{gesellschaft\}"/],
      ['api/src/Service/ReminderLetterStorageService.php', /->error\('Reminder letter for invoice \{invoiceId\} was generated but not archived'/],
      ['api/src/Service/InvoiceRegenerationService.php', /->error\('Automatic draft cancellation failed/],
      ['api/src/Datev/Service/DatevPaymentSyncService.php', /->error\('DATEV: Reached pagination cap/],
    ];
    for (const [path, re] of cases) expect(file(sha, path), path).toMatch(re);
    expect(file(sha, 'api/src/Regex/PhiPatterns.php'), 'invoiceId is allowlisted').toMatch(/'invoiceId'/);
    console.log(`  ${cases.length} act-on logs at error level in the deployed build; invoiceId allowlisted`);
  });
});
