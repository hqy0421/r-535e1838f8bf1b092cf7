function boundedInteger(value, min, max, label) {
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error('Invalid ' + label);
  }
  return value;
}

export function preloadOptions(input = {}) {
  return {
    lanes: boundedInteger(input.lanes ?? 2, 1, 4, 'lane count'),
    perPage: boundedInteger(input.perPage ?? 65536, 0, 2 ** 24, 'page limit'),
    perFascicle: boundedInteger(input.perFascicle ?? 65536, 0, 2 ** 24, 'fascicle limit'),
  };
}

function commonPrefixPath(paths) {
  const lists = paths.map(path => path.split('/').filter(Boolean));
  const prefix = [];
  const shortest = Math.min(...lists.map(segments => segments.length));
  for (let index = 0; index < shortest; index += 1) {
    const segment = lists[0][index];
    if (lists.every(segments => segments[index] === segment)) prefix.push(segment);
    else break;
  }
  return prefix.length ? '/' + prefix.join('/') : '/';
}

// A module used by several child pages belongs to the nearest fascicle that
// still contains every consuming page, i.e. their lowest common tree ancestor.
function nearestCommonFascicle(tree, paths) {
  const unique = [...new Set(paths)];
  if (unique.length === 1) return tree.get(unique[0]).path;
  return commonPrefixPath(unique);
}

// Ownership is fixed from the full candidate set before any budget gate runs,
// so a consumer that later overspends never moves a shared module's ownership.
function buildAttribution(manifest, candidates, resident) {
  const rows = new Map();
  for (const route of candidates) {
    for (const id of manifest.graph.closure(route.entry)) {
      if (!rows.has(id)) {
        rows.set(id, { id, consumers: [], resident: resident.has(id) });
      }
      rows.get(id).consumers.push(route.path);
    }
  }
  return [...rows.values()].map(row => {
    const pages = [...new Set(row.consumers)];
    const shared = pages.length > 1;
    const owner = shared
      ? { kind: 'fascicle', path: nearestCommonFascicle(manifest.tree, pages) }
      : { kind: 'page', path: pages[0] };
    return {
      id: row.id,
      bytes: manifest.graph.asset(row.id).bytes,
      resident: row.resident,
      shared,
      pages,
      owner,
    };
  });
}

function scopeKey(owner) {
  return owner.kind + ':' + owner.path;
}

export function planChildren(manifest, loader, path, options) {
  const settings = preloadOptions(options);
  const parent = manifest.tree.get(path);
  const candidates = manifest.tree.children(parent.path);
  const resident = new Set(loader.resident);
  const attribution = buildAttribution(manifest, candidates, resident);
  const ownership = new Map(attribution.map(row => [row.id, row]));

  const ledgers = new Map();
  const ledgerFor = owner => {
    const key = scopeKey(owner);
    if (!ledgers.has(key)) {
      ledgers.set(key, {
        kind: owner.kind,
        path: owner.path,
        cap: owner.kind === 'page' ? settings.perPage : settings.perFascicle,
        used: 0,
        remaining: owner.kind === 'page' ? settings.perPage : settings.perFascicle,
        modules: [],
      });
    }
    return ledgers.get(key);
  };
  const charged = new Set();

  const jobs = [];
  const skipped = [];
  for (const route of candidates) {
    const footprint = manifest.graph.footprint(route.entry, resident);
    const state = loader.state(route.entry);
    const row = {
      path: route.path,
      title: route.title,
      entry: route.entry,
      bytes: footprint.bytes,
      missing: footprint.missing,
      state,
    };
    if (state === 'ready') {
      skipped.push({ ...row, reason: 'resident' });
      continue;
    }

    // A shared module is paid once, by the nearest common fascicle; a module
    // private to this page is paid by the page itself. Resident modules draw no
    // cold credit even when another fascicle originally carried them. The page
    // cap only ever sees the page's own private modules.
    const charges = [];
    const blocked = [];
    for (const id of footprint.missing) {
      const owned = ownership.get(id);
      if (owned.owner.kind === 'page' && owned.bytes > settings.perPage) {
        blocked.push({
          id,
          bytes: owned.bytes,
          reason: 'page-limit',
          ledger: owned.owner.path,
          cap: settings.perPage,
          remaining: settings.perPage,
        });
        continue;
      }
      const ledger = ledgerFor(owned.owner);
      if (charged.has(id)) continue;
      if (ledger.remaining < owned.bytes) {
        blocked.push({
          id,
          bytes: owned.bytes,
          reason: owned.owner.kind === 'page' ? 'page-limit' : 'fascicle-limit',
          ledger: owned.owner.path,
          cap: ledger.cap,
          remaining: ledger.remaining,
        });
      } else {
        charges.push({ id, bytes: owned.bytes, owner: { ...owned.owner } });
      }
    }

    if (blocked.length) {
      const first = blocked
        .filter(item => item.reason === 'fascicle-limit')[0] ?? blocked[0];
      skipped.push({
        ...row,
        reason: first.reason,
        blocked,
      });
      continue;
    }

    for (const charge of charges) {
      const ledger = ledgerFor(charge.owner);
      ledger.used += charge.bytes;
      ledger.remaining -= charge.bytes;
      ledger.modules.push(charge.id);
      charged.add(charge.id);
    }
    jobs.push({
      ...row,
      charges,
      pageSpend: charges
        .filter(charge => charge.owner.kind === 'page')
        .reduce((sum, charge) => sum + charge.bytes, 0),
      fascicleSpend: charges
        .filter(charge => charge.owner.kind === 'fascicle')
        .reduce((sum, charge) => sum + charge.bytes, 0),
    });
  }

  const distinct = [...new Set(jobs.flatMap(job => job.missing))];
  const budgets = [...ledgers.values()].map(ledger => ({ ...ledger, modules: [...ledger.modules] }));
  return {
    prefix: parent.path,
    settings,
    jobs,
    skipped,
    distinct,
    estimate: manifest.graph.weight(distinct),
    attribution: attribution.map(row => ({
      ...row,
      pages: [...row.pages],
      owner: { ...row.owner },
      charged: charged.has(row.id),
    })),
    budgets,
    fascicleBudgets: budgets.filter(ledger => ledger.kind === 'fascicle'),
    pageBudgets: budgets.filter(ledger => ledger.kind === 'page'),
  };
}

export function summarizeBatch(batch) {
  const counts = {
    waiting: 0,
    running: 0,
    ready: 0,
    failed: 0,
    skipped: batch.plan.skipped.length,
  };
  let longest = null;
  for (const job of batch.jobs) {
    counts[job.status]++;
    if (job.finish === null) continue;
    const duration = job.finish - job.start;
    if (!longest || duration > longest.duration) {
      longest = { path: job.path, duration };
    }
  }
  return {
    counts,
    longest,
    pending: counts.waiting + counts.running,
    complete: batch.finish !== null,
  };
}
