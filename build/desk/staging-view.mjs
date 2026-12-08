import { preloadOptions } from '../scheduling/plan.mjs';
import { dispatchView } from './dispatch-view.mjs';
import {
  element, heading, note, button, field, table, metrics, formatBytes,
  integerInput, formatTime, form, panel,
} from './elements.mjs';

function batchDetail(batch) {
  if (!batch) return note('No child imports staged yet.');
  const rows = batch.jobs.map(job => [
    job.title,
    job.status,
    formatBytes(job.bytes),
    formatBytes(job.pageSpend),
    formatBytes(job.fascicleSpend),
    job.finish === null ? '—' : formatTime(job.finish - job.start),
    job.error || '—',
  ]);
  const status = batch.complete ? 'Completed' : 'Running';
  return panel(
    heading(status + ' batch ' + batch.id),
    note('Branch ' + batch.prefix + ' · ' + batch.counts.ready + ' ready · ' +
      batch.counts.failed + ' failed · ' + batch.counts.skipped + ' skipped'),
    table(['Sheet', 'State', 'Planned', 'Page credit', 'Fascicle credit', 'Import time', 'Error'],
      rows, 'Dispatch ledger'),
  );
}

function budgetLedger(plan) {
  const rows = plan.budgets.map(ledger => [
    ledger.kind === 'page' ? 'Page' : 'Common fascicle',
    ledger.path,
    ledger.modules.join(', ') || '—',
    formatBytes(ledger.used),
    formatBytes(ledger.cap),
    formatBytes(ledger.remaining),
  ]);
  if (!rows.length) return null;
  return panel(
    heading('Cold credit ledger', 3),
    note('Shared modules are charged once to the nearest common fascicle. ' +
      'Resident modules draw no cold credit.'),
    table(['Scope', 'Owner', 'Modules paid', 'Used', 'Cap', 'Remaining'],
      rows, 'Budget ownership'),
  );
}

export function stagingView(desk, run) {
  const parent = desk.reader.current;
  if (!parent) return panel(note('Open a branch to inspect its child entries.'));
  const plan = desk.preload.preview(parent.path, desk.planOptions);
  const options = form([
    field('Parallel imports', integerInput('lanes', plan.settings.lanes, 1, 4)),
    field('Maximum bytes per page', integerInput('perPage', plan.settings.perPage, 0, 2 ** 24)),
    field('Maximum bytes per common fascicle',
      integerInput('perFascicle', plan.settings.perFascicle, 0, 2 ** 24)),
  ], 'Apply limits', data => run(() => {
    desk.planOptions = preloadOptions({
      lanes: Number(data.get('lanes')),
      perPage: Number(data.get('perPage')),
      perFascicle: Number(data.get('perFascicle')),
    });
    desk.refresh();
  }));
  const disposition = job => {
    if (job.reason) return job.reason;
    const owners = new Set(job.charges.map(charge => charge.owner.kind));
    if (!owners.size) return 'resident closure';
    return [...owners].map(kind => (kind === 'page' ? 'page credit' : 'fascicle credit')).join(' + ');
  };
  const all = [
    ...plan.jobs.map(job => ({ ...job })),
    ...plan.skipped.map(job => ({ ...job })),
  ];
  const rows = all.map(job => [
    job.title,
    job.entry,
    job.state,
    job.missing.join(', ') || '—',
    formatBytes(job.bytes),
    disposition(job),
  ]);
  const last = desk.preload.history.at(-1);
  return element('article', {},
    heading('Stage child sheets', 1),
    note('Direct children of ' + parent.title + ' · ' + parent.path),
    metrics([
      { label: 'Eligible', value: plan.jobs.length },
      { label: 'Distinct new modules', value: plan.distinct.length },
      { label: 'Cold module bytes', value: formatBytes(plan.estimate) },
      { label: 'Fascicle budgets', value: plan.fascicleBudgets.length },
    ]),
    options,
    table(['Sheet', 'Entry', 'Local state', 'Cold closure', 'Size', 'Disposition'], rows, 'Dispatch preview'),
    budgetLedger(plan),
    button('Stage children', () => run(() => desk.submitBatch()), {
      'data-action': 'stage',
      disabled: !!desk.preload.current || !plan.jobs.length,
    }),
    batchDetail(desk.preload.describe()),
    last && last.finish !== null ? dispatchView(desk, last) : null,
    ...desk.preload.history.slice(0, -1).reverse().map(batch =>
      element('details', {},
        element('summary', { text: 'Batch ' + batch.id + ' · ' + batch.plan.prefix }),
        batchDetail(desk.preload.describe(batch)),
        dispatchView(desk, batch),
      ),
    ),
  );
}
