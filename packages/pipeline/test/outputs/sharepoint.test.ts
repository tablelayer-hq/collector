import { describe, expect, it } from 'vitest';
import { SharePointWriter } from '../../src/index.ts';
import { TENANT, ctx, fakeService, json, sampleLedger, sampleResult, tenantCredential, unzip } from './helpers.ts';

// The SharePoint drop through Microsoft Graph (Sites.Selected, app-only), against a fake
// Graph: the workbook goes to the site's folder as `<slug>-<run>.xlsx` and `<slug>.xlsx`.

const SITE = 'contoso.sharepoint.com,1111aaaa-0000-0000-0000-000000000000,2222bbbb-0000-0000-0000-000000000000';

describe('SharePoint drop', () => {
  it('uploads the workbook twice into the folder, with an app token for Graph', async () => {
    const svc = fakeService((c) => json({ webUrl: `https://contoso.sharepoint.com/sites/x/${c.url.pathname.split('/').at(-1)}` }, 201));
    const cred = tenantCredential(TENANT);
    const result = sampleResult();
    const receipt = await new SharePointWriter({ siteId: SITE, folder: 'Shared Metrics/Weekly', credential: cred, fetchImpl: svc.fetch }).write(result, sampleLedger(result), ctx());
    expect(svc.calls.map((c) => `${c.method} ${decodeURIComponent(c.url.pathname)}`)).toEqual([
      `PUT /v1.0/sites/${SITE}/drive/root:/Shared Metrics/Weekly/support_load/support_load-${result.run}.xlsx:/content`,
      `PUT /v1.0/sites/${SITE}/drive/root:/Shared Metrics/Weekly/support_load/support_load.xlsx:/content`,
    ]);
    expect(svc.calls[0]!.headers.get('content-type')).toBe('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    expect(unzip(svc.calls[0]!.body).get('xl/workbook.xml')).toContain('Result');
    expect(cred.resources).toEqual(['https://graph.microsoft.com']);
    expect(receipt.location).toMatch(/^https:\/\/contoso\.sharepoint\.com\//);
  });

  it('uses another library when driveId is set, and refuses .. in the folder', async () => {
    const svc = fakeService(() => json({}, 200));
    const result = sampleResult();
    await new SharePointWriter({ siteId: SITE, driveId: 'b!drive', folder: 'M', credential: tenantCredential(TENANT), fetchImpl: svc.fetch }).write(result, sampleLedger(result), ctx());
    expect(svc.calls[0]!.url.pathname).toMatch(/^\/v1\.0\/drives\/b!drive\/root:\/M\//);
    expect(() => new SharePointWriter({ siteId: SITE, folder: 'a/../b', credential: tenantCredential(TENANT) })).toThrow(/\.\./);
  });

  it('fails on a missing site grant with Graph’s code, without retrying a 403', async () => {
    const svc = fakeService(() => json({ error: { code: 'accessDenied', message: 'Either scp or roles claim need to be present' } }, 403));
    const result = sampleResult();
    await expect(new SharePointWriter({ siteId: SITE, folder: 'M', credential: tenantCredential(TENANT), fetchImpl: svc.fetch }).write(result, sampleLedger(result), ctx())).rejects.toThrow(/answered 403 accessDenied/);
    expect(svc.calls).toHaveLength(1);
  });
});
