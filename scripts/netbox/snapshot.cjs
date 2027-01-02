#!/usr/bin/env node
'use strict';
// Generate a read-only offline Markdown snapshot from a NetBox REST API.
//
// Designed for `op run -- mise run netbox:snapshot -- --url <url> --out <file>`
// so the read-only NetBox token lives only in NETBOX_TOKEN and is never written
// to disk or printed in errors. Uses Node's built-in fetch and repo lib helpers
// (no extra dependencies).
const fsLib = require('../lib/fs.cjs');
const cliLib = require('../lib/cli.cjs');
const { trimmedEnvValue } = require('../lib/config.cjs');

const DEFAULT_TITLE = 'NetBox Network Snapshot';
const PAGE_LIMIT = 200;

const ENDPOINTS = [
  ['vlans', '/api/ipam/vlans/'],
  ['prefixes', '/api/ipam/prefixes/'],
  ['racks', '/api/dcim/racks/'],
  ['devices', '/api/dcim/devices/'],
  ['cables', '/api/dcim/cables/'],
  ['virtualMachines', '/api/virtualization/virtual-machines/'],
  ['ipAddresses', '/api/ipam/ip-addresses/'],
];

function usage() {
  return [
    'Usage: node scripts/netbox/snapshot.cjs --url <base-url> --out <markdown-file> [--title <title>]',
    '',
    'Fetches VLANs, prefixes, racks, devices, cables, virtual machines, and IP',
    'addresses from NetBox using read-only GET requests and writes an Obsidian',
    'Markdown snapshot atomically.',
    '',
    'Environment:',
    '  NETBOX_TOKEN   Read-only NetBox API v2 token (required; never printed).',
    '  NETBOX_URL     Optional default for --url.',
  ].join('\n');
}

function normalizeBaseUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(String(rawUrl));
  } catch {
    throw new cliLib.UsageError(`invalid --url: ${rawUrl}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new cliLib.UsageError(`--url must use http or https: ${rawUrl}`);
  }
  return parsed.toString().replace(/\/+$/, '');
}

function buildUrl(baseUrl, pathOrNext) {
  const str = String(pathOrNext);
  if (/^https?:\/\//i.test(str)) {
    const baseOrigin = new URL(baseUrl).origin;
    const nextUrl = new URL(str);
    // Keep pagination anchored to the configured origin (handles reverse-proxy
    // scheme/host rewrites and prevents leaking the Bearer header off-origin).
    if (nextUrl.origin !== baseOrigin) {
      return `${baseUrl}${nextUrl.pathname}${nextUrl.search}`;
    }
    return nextUrl.toString();
  }
  const sep = str.includes('?') ? '&' : '?';
  const suffix = str.includes('limit=') ? str : `${str}${sep}limit=${PAGE_LIMIT}`;
  return `${baseUrl}${suffix.startsWith('/') ? '' : '/'}${suffix}`;
}

async function fetchAllPages(baseUrl, endpointPath, opts = {}) {
  const token = opts.token;
  if (!token || !String(token).trim()) {
    throw new Error('NETBOX_TOKEN is required and must be non-empty.');
  }
  const fetchImpl = opts.fetchImpl || globalThis.fetch;
  if (typeof fetchImpl !== 'function') {
    throw new Error('fetch API is unavailable in this Node runtime.');
  }
  const normalizedBase = normalizeBaseUrl(baseUrl);
  const results = [];
  const seenUrls = new Set();
  let nextUrl = buildUrl(normalizedBase, endpointPath);

  while (nextUrl) {
    if (seenUrls.has(nextUrl)) {
      throw new Error(`Pagination loop detected while fetching ${endpointPath}`);
    }
    seenUrls.add(nextUrl);

    let res;
    try {
      res = await fetchImpl(nextUrl, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/json',
        },
      });
    } catch (err) {
      throw new Error(`GET ${endpointPath} failed: ${cliLib.errorText(err)}`);
    }

    if (!res.ok) {
      throw new Error(`GET ${endpointPath} returned HTTP ${res.status}`);
    }

    let body;
    try {
      body = await res.json();
    } catch (err) {
      throw new Error(`GET ${endpointPath} returned invalid JSON: ${cliLib.errorText(err)}`);
    }

    if (!body || !Array.isArray(body.results)) {
      throw new Error(`GET ${endpointPath} returned unexpected payload (missing results array)`);
    }
    results.push(...body.results);
    nextUrl = body.next ? buildUrl(normalizedBase, body.next) : null;
  }

  return results;
}

function escapeCell(value) {
  if (value === null || value === undefined || value === '') return '—';
  return String(value)
    .replace(/\r?\n/g, ' ')
    .replace(/\|/g, '\\|')
    .trim() || '—';
}

function displayName(obj, ...keys) {
  if (obj === null || obj === undefined) return '';
  if (typeof obj === 'string' || typeof obj === 'number') return String(obj);
  for (const k of keys) {
    if (obj[k] !== null && obj[k] !== undefined && obj[k] !== '') return String(obj[k]);
  }
  return obj.display || obj.name || obj.label || obj.address || '';
}

function yamlQuote(value) {
  return JSON.stringify(String(value));
}

function renderTable(headers, rows) {
  const headLine = `| ${headers.map(escapeCell).join(' | ')} |`;
  const sepLine = `| ${headers.map(() => '---').join(' | ')} |`;
  if (!rows.length) {
    return [headLine, sepLine, `| ${headers.map((_, i) => (i === 0 ? '_(none)_' : '—')).join(' | ')} |`].join('\n');
  }
  const bodyLines = rows.map((row) => `| ${row.map(escapeCell).join(' | ')} |`);
  return [headLine, sepLine, ...bodyLines].join('\n');
}

function formatTermination(list) {
  if (!Array.isArray(list) || !list.length) return '';
  return list
    .map((term) => {
      const obj = term && term.object;
      if (!obj) return '';
      const dev = displayName(obj.device, 'name', 'display');
      const port = displayName(obj, 'name', 'display');
      return dev && port && dev !== port ? `${dev}: ${port}` : (port || dev);
    })
    .filter(Boolean)
    .join(', ');
}

function sortByKey(items, keyFn) {
  return [...items].sort((a, b) => fsLib.compareStrings(String(keyFn(a)), String(keyFn(b))));
}

function renderSnapshotMarkdown(data, opts = {}) {
  const title = opts.title || DEFAULT_TITLE;
  const generatedAt = opts.generatedAt || new Date().toISOString();
  const lastVerified = String(generatedAt).slice(0, 10);
  const sourceUrl = opts.sourceUrl || '';

  const vlans = sortByKey(data.vlans || [], (v) => `${String(v.vid ?? '').padStart(5, '0')}-${v.name || ''}`);
  const prefixes = sortByKey(data.prefixes || [], (p) => p.prefix || '');
  const racks = sortByKey(data.racks || [], (r) => `${displayName(r.site, 'name')}-${r.name || ''}`);
  const devices = sortByKey(data.devices || [], (d) => d.name || '');
  const cables = sortByKey(data.cables || [], (c) => String(c.id ?? '').padStart(8, '0'));
  const vms = sortByKey(data.virtualMachines || [], (vm) => vm.name || '');
  const ips = sortByKey(data.ipAddresses || [], (ip) => ip.address || '');

  const summaryRows = [
    ['VLANs', vlans.length],
    ['Prefixes', prefixes.length],
    ['Racks', racks.length],
    ['Devices', devices.length],
    ['Cables', cables.length],
    ['Virtual machines', vms.length],
    ['IP addresses', ips.length],
  ];

  const vlanRows = vlans.map((v) => [
    v.vid,
    v.name,
    displayName(v.status, 'label', 'value'),
    displayName(v.role, 'name'),
    displayName(v.site, 'name'),
    v.description,
  ]);

  const prefixRows = prefixes.map((p) => [
    p.prefix,
    p.vlan ? `${p.vlan.vid} (${p.vlan.name || ''})`.replace(/\s+\(\)$/, '') : '',
    displayName(p.status, 'label', 'value'),
    displayName(p.role, 'name'),
    p.description,
  ]);

  const rackRows = racks.map((r) => [
    r.name,
    displayName(r.site, 'name'),
    displayName(r.location, 'name'),
    r.u_height,
    displayName(r.status, 'label', 'value'),
    r.description,
  ]);

  const deviceRows = devices.map((d) => [
    d.name,
    displayName(d.role, 'name'),
    displayName(d.device_type, 'model', 'display'),
    displayName(d.site, 'name'),
    displayName(d.rack, 'name'),
    d.position,
    d.serial,
    displayName(d.primary_ip, 'address'),
    displayName(d.status, 'label', 'value'),
  ]);

  const cableRows = cables.map((c) => [
    c.id,
    formatTermination(c.a_terminations),
    formatTermination(c.b_terminations),
    c.type,
    displayName(c.status, 'label', 'value'),
    c.label,
  ]);

  const vmRows = vms.map((vm) => [
    vm.name,
    displayName(vm.cluster, 'name'),
    displayName(vm.device, 'name'),
    displayName(vm.status, 'label', 'value'),
    vm.vcpus,
    vm.memory,
    displayName(vm.primary_ip, 'address'),
  ]);

  const ipRows = ips.map((ip) => [
    ip.address,
    ip.dns_name,
    displayName(ip.status, 'label', 'value'),
    displayName(ip.assigned_object, 'display', 'name'),
    ip.description,
  ]);

  const lines = [
    '---',
    `title: ${yamlQuote(title)}`,
    'description: "Read-only offline snapshot generated from NetBox covering VLANs, prefixes, racks, devices, cables, virtual machines, and IP addresses."',
    'aliases:',
    `  - ${yamlQuote(title)}`,
    'tags:',
    '  - network',
    '  - netbox',
    '  - snapshot',
    'type: Reference',
    'audience: technical',
    'status: proven',
    `last_verified: ${yamlQuote(lastVerified)}`,
    '---',
    `# ${title}`,
    '',
    '> [!WARNING]',
    `> Generated read-only snapshot from NetBox at \`${generatedAt}\`${sourceUrl ? ` (\`${sourceUrl}\`)` : ''}. Do not edit by hand; re-run \`mise run netbox:snapshot\` to refresh.`,
    '',
    '## Summary',
    '',
    renderTable(['Object', 'Count'], summaryRows),
    '',
    '## VLANs',
    '',
    renderTable(['VID', 'Name', 'Status', 'Role', 'Site', 'Description'], vlanRows),
    '',
    '## Prefixes',
    '',
    renderTable(['Prefix', 'VLAN', 'Status', 'Role', 'Description'], prefixRows),
    '',
    '## Racks',
    '',
    renderTable(['Name', 'Site', 'Location', 'U Height', 'Status', 'Description'], rackRows),
    '',
    '## Infrastructure Devices',
    '',
    renderTable(['Name', 'Role', 'Model', 'Site', 'Rack', 'U', 'Serial', 'Primary IP', 'Status'], deviceRows),
    '',
    '## Cables',
    '',
    renderTable(['ID', 'Side A', 'Side B', 'Type', 'Status', 'Label'], cableRows),
    '',
    '## Virtual Machines',
    '',
    renderTable(['Name', 'Cluster', 'Host Device', 'Status', 'vCPUs', 'Memory (MB)', 'Primary IP'], vmRows),
    '',
    '## IP Addresses',
    '',
    renderTable(['Address', 'DNS Name', 'Status', 'Assigned Object', 'Description'], ipRows),
    '',
  ];

  return lines.join('\n');
}

async function runSnapshot(opts = {}) {
  const env = opts.env || process.env;
  const rawUrl = opts.url || trimmedEnvValue(env, 'NETBOX_URL');
  if (!rawUrl) {
    throw new cliLib.UsageError('Missing required --url (or NETBOX_URL environment variable).');
  }
  const baseUrl = normalizeBaseUrl(rawUrl);
  const outPath = opts.out;
  if (!outPath) {
    throw new cliLib.UsageError('Missing required --out <markdown-file>.');
  }
  const token = opts.token !== undefined ? opts.token : trimmedEnvValue(env, 'NETBOX_TOKEN');
  if (!token) {
    throw new Error('NETBOX_TOKEN environment variable is required and must be non-empty.');
  }

  const data = {};
  for (const [key, endpointPath] of ENDPOINTS) {
    data[key] = await fetchAllPages(baseUrl, endpointPath, {
      token,
      fetchImpl: opts.fetchImpl,
    });
  }

  const markdown = renderSnapshotMarkdown(data, {
    title: opts.title || DEFAULT_TITLE,
    generatedAt: opts.generatedAt,
    sourceUrl: baseUrl,
  });
  const writtenPath = fsLib.writeAtomic(outPath, markdown);
  return { writtenPath, data, markdown };
}

function main(argv = process.argv.slice(2), opts = {}) {
  return cliLib.runMain(async (args, ctx) => {
    const parsed = cliLib.parseArgs(args, {
      values: ['url', 'out', 'title'],
    });
    if (parsed.flags.help) {
      ctx.log(usage());
      return 0;
    }
    if (parsed.rest.length) {
      throw new cliLib.UsageError(`unexpected argument: ${parsed.rest[0]}`);
    }
    const res = await runSnapshot({
      url: parsed.values.url,
      out: parsed.values.out,
      title: parsed.values.title,
      env: opts.env,
      fetchImpl: opts.fetchImpl,
      generatedAt: opts.generatedAt,
    });
    ctx.log(`Wrote NetBox snapshot to ${res.writtenPath}`);
    return 0;
  }, { argv, usage, log: opts.log, errorLog: opts.errorLog, errorExit: 1 });
}

if (require.main === module) {
  main().then((code) => {
    process.exitCode = code;
  });
}

module.exports = {
  ENDPOINTS,
  fetchAllPages,
  renderSnapshotMarkdown,
  runSnapshot,
  main,
};
