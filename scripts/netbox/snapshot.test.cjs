'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { fetchAllPages, renderSnapshotMarkdown, runSnapshot, main } = require('./snapshot.cjs');

const FAKE_TOKEN = 'test-token-not-real';

function jsonResponse(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  };
}

describe('fetchAllPages', () => {
  it('follows pagination across multiple pages and keeps Bearer auth', async () => {
    const calls = [];
    const fetchImpl = async (url, init) => {
      calls.push({ url, auth: init.headers.Authorization, method: init.method });
      if (url.endsWith('/api/ipam/vlans/?limit=200')) {
        return jsonResponse({
          count: 2,
          next: 'https://proxy.example.com/api/ipam/vlans/?limit=200&offset=200',
          results: [{ vid: 10, name: 'Management' }],
        });
      }
      if (url.endsWith('/api/ipam/vlans/?limit=200&offset=200')) {
        return jsonResponse({
          count: 2,
          next: null,
          results: [{ vid: 100, name: 'Servers' }],
        });
      }
      return jsonResponse({ detail: 'unexpected url' }, 404);
    };

    const items = await fetchAllPages('https://netbox.example.com', '/api/ipam/vlans/', {
      token: FAKE_TOKEN,
      fetchImpl,
    });
    assert.deepEqual(items, [{ vid: 10, name: 'Management' }, { vid: 100, name: 'Servers' }]);
    assert.equal(calls.length, 2);
    assert.equal(calls[0].method, 'GET');
    assert.equal(calls[0].auth, `Bearer ${FAKE_TOKEN}`);
    assert.equal(calls[1].url, 'https://netbox.example.com/api/ipam/vlans/?limit=200&offset=200');
  });

  it('fails closed on HTTP errors without leaking the token', async () => {
    const fetchImpl = async () => jsonResponse({ detail: 'forbidden' }, 401);
    await assert.rejects(
      () => fetchAllPages('https://netbox.example.com', '/api/ipam/vlans/', { token: FAKE_TOKEN, fetchImpl }),
      (err) => {
        assert.match(err.message, /HTTP 401/);
        assert.equal(err.message.includes(FAKE_TOKEN), false);
        return true;
      },
    );
  });

  it('fails closed when token is missing', async () => {
    await assert.rejects(
      () => fetchAllPages('https://netbox.example.com', '/api/ipam/vlans/', { token: '' }),
      /NETBOX_TOKEN is required/,
    );
  });
});

describe('renderSnapshotMarkdown', () => {
  it('renders block-list YAML frontmatter, warning callout, and escaped tables', () => {
    const md = renderSnapshotMarkdown({
      vlans: [{ vid: 10, name: 'Mgmt | Core', status: { label: 'Active' }, role: { name: 'Infra' }, site: { name: 'Main' }, description: 'Line 1\nLine 2' }],
      prefixes: [{ prefix: '192.0.2.0/24', vlan: { vid: 10, name: 'Mgmt' }, status: { label: 'Active' }, role: null, description: 'Example' }],
      racks: [{ name: 'Rack 1', site: { name: 'Main' }, location: { name: 'Room A' }, u_height: 9, status: { label: 'Active' }, description: '' }],
      devices: [{ name: 'sw-01', role: { name: 'Switch' }, device_type: { model: 'Switch-24' }, site: { name: 'Main' }, rack: { name: 'Rack 1' }, position: 8, serial: 'ABC123', primary_ip: { address: '192.0.2.2/24' }, status: { label: 'Active' } }],
      cables: [{ id: 1, a_terminations: [{ object: { device: { name: 'sw-01' }, name: 'Port 1' } }], b_terminations: [{ object: { device: { name: 'srv-01' }, name: 'eth0' } }], type: 'cat6a', status: { label: 'Connected' }, label: 'C1' }],
      virtualMachines: [{ name: 'app-01', cluster: { name: 'Cluster' }, device: { name: 'srv-01' }, status: { label: 'Active' }, vcpus: 2, memory: 4096, primary_ip: { address: '192.0.2.10/24' } }],
      ipAddresses: [{ address: '192.0.2.10/24', dns_name: 'app-01.example.com', status: { label: 'Active' }, assigned_object: { display: 'eth0' }, description: '' }],
    }, {
      title: 'Lab Snapshot',
      generatedAt: '2027-01-02T00:00:00.000Z',
      sourceUrl: 'https://netbox.example.com',
    });

    assert.match(md, /^---\ntitle: "Lab Snapshot"/);
    assert.match(md, /tags:\n  - network\n  - netbox\n  - snapshot\n/);
    assert.match(md, /aliases:\n  - "Lab Snapshot"\n/);
    assert.match(md, /last_verified: "2027-01-02"/);
    assert.match(md, /> \[!WARNING\]/);
    assert.match(md, /Do not edit by hand/);
    assert.match(md, /\| 10 \| Mgmt \\\| Core \| Active \| Infra \| Main \| Line 1 Line 2 \|/);
    assert.match(md, /\| 192\.0\.2\.0\/24 \| 10 \(Mgmt\) \|/);
    assert.match(md, /\| 1 \| sw-01: Port 1 \| srv-01: eth0 \| cat6a \| Connected \| C1 \|/);
    assert.match(md, /\| app-01 \| Cluster \| srv-01 \| Active \| 2 \| 4096 \| 192\.0\.2\.10\/24 \|/);
    assert.match(md, /\| 192\.0\.2\.10\/24 \| app-01\.example\.com \|/);
  });
});

describe('runSnapshot and main', () => {
  it('writes snapshot atomically to disk', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'netbox-snapshot-test-'));
    try {
      const outFile = path.join(tmpDir, 'nested', 'snapshot.md');
      const fetchImpl = async () => jsonResponse({ count: 0, next: null, results: [] });
      const res = await runSnapshot({
        url: 'https://netbox.example.com',
        out: outFile,
        token: FAKE_TOKEN,
        fetchImpl,
        generatedAt: '2027-01-02T01:02:03.000Z',
      });
      assert.equal(res.writtenPath, path.resolve(outFile));
      const content = fs.readFileSync(outFile, 'utf8');
      assert.match(content, /# NetBox Network Snapshot/);
      assert.match(content, /\| VLANs \| 0 \|/);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('returns exit code 2 on missing required flags and 1 when NETBOX_TOKEN is absent', async () => {
    const errors = [];
    const codeMissingArgs = await main(['--url', 'https://netbox.example.com'], {
      env: { NETBOX_TOKEN: FAKE_TOKEN },
      errorLog: (m) => errors.push(m),
      log: () => {},
    });
    assert.equal(codeMissingArgs, 2);

    const codeMissingToken = await main(['--url', 'https://netbox.example.com', '--out', path.join(os.tmpdir(), 'x.md')], {
      env: {},
      errorLog: (m) => errors.push(m),
      log: () => {},
    });
    assert.equal(codeMissingToken, 1);
    assert.ok(errors.some((e) => /NETBOX_TOKEN/.test(e)));
  });
});
