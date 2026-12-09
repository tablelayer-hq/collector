import type { ConnectorDefinition } from '@ctx/connector-kit';

// SAP Business One through the Service Layer (OData V4 at /b1s/v2). The collector
// logs in with a company database user; the session cookie comes back from /Login
// and is renewed before the Service Layer's 30-minute idle timeout. Documents are
// read as headers; their line arrays stay out (lines are not separate entity sets).

const page = { type: 'offset' as const, param: '$skip', limitParam: '$top', limit: 100, start: 0, in: 'query' as const };
const docOmit = ['odata.etag', 'DocumentLines', 'DocumentAdditionalExpenses', 'WithholdingTaxDataCollection', 'DocumentPackages', 'DocumentSpecialLines', 'DocumentInstallments', 'DownPaymentsToDraw', 'ElectronicProtocols', 'TaxExtension', 'AddressExtension', 'DocumentReferences'];
const doc = (entity: string, label: string, description: string) => ({
  label,
  description,
  request: { method: 'GET' as const, path: `/${entity}` },
  records: '$.value',
  id: '$.DocEntry',
  pagination: page,
  fields: { omit: docOmit },
  relations: [{ type: 'FOR_PARTNER', target: 'business_partners', field: 'CardCode' }],
});

export const sapBusinessOne: ConnectorDefinition = {
  spec: {
    id: 'sap-business-one',
    name: 'SAP Business One',
    category: 'accounting',
    description: 'Business partners, items, sales orders, A/R invoices and credit memos, purchase orders, A/P invoices, chart of accounts and journal entries from the Business One Service Layer.',
    docsUrl: 'https://help.sap.com/docs/SAP_BUSINESS_ONE_VERSION_FOR_SAP_HANA',
    auth: [
      {
        type: 'session',
        login: { path: '/Login', body: { CompanyDB: '{{config.company}}', UserName: '{{credentials.username}}', Password: '{{credentials.password}}' } },
        cookies: ['B1SESSION', 'ROUTEID'],
        ttlSeconds: 1500,
        usernameLabel: 'Business One user',
        passwordLabel: 'Password',
        help: 'A Business One user with read authorization for the listed objects; a dedicated user keeps the collector from taking a named user license session.',
      },
    ],
    config: {
      host: { label: 'Service Layer URL', type: 'url', required: true, placeholder: 'https://b1-server:50000', help: 'The Service Layer address, usually port 50000. Tick "Internal host" for a server in your network.' },
      company: { label: 'Company database', type: 'string', required: true, placeholder: 'SBODEMOUS' },
    },
    baseUrl: '{{config.host}}/b1s/v2',
    // The Service Layer pages at 20 rows unless asked for more.
    headers: { Prefer: 'odata.maxpagesize=100' },
    rateLimit: { requestsPerSecond: 5 },
    test: { request: { method: 'GET', path: '/BusinessPartners', query: { $top: '1', $select: 'CardCode' } } },
    streams: {
      business_partners: {
        label: 'B1_BUSINESS_PARTNER',
        description: 'Customers, suppliers and leads (CardType C, S, L).',
        request: { method: 'GET', path: '/BusinessPartners' },
        records: '$.value',
        id: '$.CardCode',
        pagination: page,
        fields: { omit: ['odata.etag', 'BPAddresses', 'ContactEmployees', 'BPBankAccounts', 'BPFiscalTaxIDCollection', 'BPPaymentMethods', 'BPWithholdingTaxCollection', 'BPPaymentDates', 'BPBranchAssignment', 'BPAccountReceivablePaybleCollection', 'BPIntrastatExtension', 'BPBlockSendingMarketingContents', 'BPCurrenciesCollection', 'ElectronicProtocols'] },
      },
      items: {
        label: 'B1_ITEM',
        description: 'Items: products, services and fixed assets.',
        request: { method: 'GET', path: '/Items' },
        records: '$.value',
        id: '$.ItemCode',
        pagination: page,
        fields: { omit: ['odata.etag', 'ItemPrices', 'ItemWarehouseInfoCollection', 'ItemPreferredVendors', 'ItemLocalizationInfos', 'ItemProjects', 'ItemDistributionRules', 'ItemAttributeGroups', 'ItemDepreciationParameters', 'ItemPeriodControls', 'ItemUnitOfMeasurementCollection', 'ItemBarCodeCollection', 'ItemIntrastatExtension'] },
      },
      sales_orders: doc('Orders', 'B1_SALES_ORDER', 'Sales order headers: customer, dates, totals and status.'),
      invoices: doc('Invoices', 'B1_INVOICE', 'A/R invoice headers.'),
      credit_notes: doc('CreditNotes', 'B1_CREDIT_NOTE', 'A/R credit memo headers.'),
      purchase_orders: doc('PurchaseOrders', 'B1_PURCHASE_ORDER', 'Purchase order headers.'),
      purchase_invoices: doc('PurchaseInvoices', 'B1_PURCHASE_INVOICE', 'A/P invoice headers.'),
      accounts: {
        label: 'B1_ACCOUNT',
        description: 'Chart of accounts.',
        request: { method: 'GET', path: '/ChartOfAccounts' },
        records: '$.value',
        id: '$.Code',
        pagination: page,
        fields: { omit: ['odata.etag'] },
      },
      journal_entries: {
        label: 'B1_JOURNAL_ENTRY',
        description: 'Journal entry headers. Large; off by default.',
        optional: true,
        request: { method: 'GET', path: '/JournalEntries' },
        records: '$.value',
        id: '$.JdtNum',
        pagination: page,
        fields: { omit: ['odata.etag', 'JournalEntryLines', 'WithholdingTaxDataCollection', 'ElectronicProtocols'] },
      },
    },
  },
};
