import type { ConnectorDefinition } from '@ctx/connector-kit';

// SAP S/4HANA (Cloud and on-premise) through its standard OData V2 APIs. Each
// stream is an entity set of a released API; the user needs a communication user
// (Cloud: a communication arrangement for the listed scenarios) with read access,
// signing in with OAuth 2.0 client credentials (recommended on Cloud) or basic auth.
// Composite-key entities (items) use the OData entity URI as their id.

const odata = (service: string, entity: string) => ({ method: 'GET' as const, path: `/${service}/${entity}`, query: { $format: 'json', 'sap-client': '{{config.client}}' } });
const page = { type: 'offset' as const, param: '$skip', limitParam: '$top', limit: 500, start: 0, in: 'query' as const };
const omit = (...nav: string[]) => ({ omit: ['__metadata', ...nav] });

export const sapS4hana: ConnectorDefinition = {
  spec: {
    id: 'sap-s4hana',
    name: 'SAP S/4HANA',
    category: 'accounting',
    description: 'Business partners, customers, suppliers, products, sales orders and items, billing documents, purchase orders, supplier invoices and journal entry items from the S/4HANA OData APIs.',
    docsUrl: 'https://api.sap.com/products/SAPS4HANACloud/apis/ODATA',
    auth: [
      {
        type: 'oauth2ClientCredentials',
        tokenUrl: '{{config.host}}/sap/bc/sec/oauth2/token',
        help: 'S/4HANA Cloud: in the communication system, give the inbound communication user OAuth 2.0 (client credentials); the client id is the user name. Use the same communication arrangements as for basic authentication. The collector fetches and renews its own tokens.',
      },
      {
        type: 'basic',
        usernameLabel: 'Communication user',
        passwordLabel: 'Password',
        help: 'S/4HANA Cloud: create a communication user and a communication arrangement for scenarios SAP_COM_0008 (business partner), SAP_COM_0009 (product), SAP_COM_0109 (sales order), SAP_COM_0120 (billing), SAP_COM_0053 (purchase order), SAP_COM_0057 (supplier invoice) and SAP_COM_0002 (journal entries), read access only. On-premise: a technical user with display authorizations for the same OData services.',
      },
    ],
    config: {
      host: { label: 'API host', type: 'url', required: true, placeholder: 'https://my123456-api.s4hana.cloud.sap', help: 'S/4HANA Cloud API URL, or the on-premise gateway host (tick "Internal host" for a private address).' },
      client: { label: 'SAP client', type: 'string', required: false, placeholder: '100', help: 'On-premise only, when the gateway does not default to the right client.' },
    },
    baseUrl: '{{config.host}}/sap/opu/odata/sap',
    rateLimit: { requestsPerSecond: 5 },
    test: { request: odata('API_BUSINESS_PARTNER', 'A_BusinessPartner?$top=1') },
    streams: {
      business_partners: {
        label: 'SAP_BUSINESS_PARTNER',
        description: 'Business partners: organisations and persons behind customers and suppliers.',
        request: odata('API_BUSINESS_PARTNER', 'A_BusinessPartner'),
        records: '$.d.results',
        id: '$.BusinessPartner',
        pagination: page,
        fields: omit('to_BuPaIdentification', 'to_BuPaIndustry', 'to_BusinessPartnerAddress', 'to_BusinessPartnerBank', 'to_BusinessPartnerContact', 'to_BusinessPartnerRole', 'to_BusinessPartnerTax', 'to_Customer', 'to_Supplier'),
      },
      customers: {
        label: 'SAP_CUSTOMER',
        description: 'Customer master data.',
        request: odata('API_BUSINESS_PARTNER', 'A_Customer'),
        records: '$.d.results',
        id: '$.Customer',
        pagination: page,
        fields: omit('to_CustomerCompany', 'to_CustomerSalesArea', 'to_CustomerText', 'to_CustomerUnloadingPoint'),
      },
      suppliers: {
        label: 'SAP_SUPPLIER',
        description: 'Supplier master data.',
        request: odata('API_BUSINESS_PARTNER', 'A_Supplier'),
        records: '$.d.results',
        id: '$.Supplier',
        pagination: page,
        fields: omit('to_SupplierCompany', 'to_SupplierPurchasingOrg', 'to_SupplierText'),
      },
      products: {
        label: 'SAP_PRODUCT',
        description: 'Products and materials.',
        request: odata('API_PRODUCT_SRV', 'A_Product'),
        records: '$.d.results',
        id: '$.Product',
        pagination: page,
        fields: omit('to_Description', 'to_Plant', 'to_ProductBasicText', 'to_ProductInspectionText', 'to_ProductProcurement', 'to_ProductPurchaseText', 'to_ProductQualityMgmt', 'to_ProductSales', 'to_ProductSalesTax', 'to_ProductStorage', 'to_ProductUnitsOfMeasure', 'to_SalesDelivery', 'to_Valuation'),
      },
      sales_orders: {
        label: 'SAP_SALES_ORDER',
        description: 'Sales order headers with sold-to party, amounts and status.',
        request: odata('API_SALES_ORDER_SRV', 'A_SalesOrder'),
        records: '$.d.results',
        id: '$.SalesOrder',
        pagination: page,
        fields: omit('to_Item', 'to_Partner', 'to_PaymentPlanItemDetails', 'to_PricingElement', 'to_RelatedObject', 'to_Text'),
        relations: [{ type: 'SOLD_TO', target: 'customers', field: 'SoldToParty' }],
      },
      sales_order_items: {
        label: 'SAP_SALES_ORDER_ITEM',
        description: 'Sales order items with material, quantity and net amount.',
        request: odata('API_SALES_ORDER_SRV', 'A_SalesOrderItem'),
        records: '$.d.results',
        id: '$.__metadata.uri',
        pagination: page,
        fields: omit('to_Partner', 'to_PricingElement', 'to_RelatedObject', 'to_SalesOrder', 'to_ScheduleLine', 'to_Text'),
        relations: [
          { type: 'IN_ORDER', target: 'sales_orders', field: 'SalesOrder' },
          { type: 'FOR_PRODUCT', target: 'products', field: 'Material' },
        ],
      },
      billing_documents: {
        label: 'SAP_BILLING_DOCUMENT',
        description: 'Customer invoices and credit memos.',
        request: odata('API_BILLING_DOCUMENT_SRV', 'A_BillingDocument'),
        records: '$.d.results',
        id: '$.BillingDocument',
        pagination: page,
        fields: omit('to_Item', 'to_Partner', 'to_PricingElement', 'to_Text'),
        relations: [{ type: 'BILLED_TO', target: 'customers', field: 'SoldToParty' }],
      },
      purchase_orders: {
        label: 'SAP_PURCHASE_ORDER',
        description: 'Purchase order headers.',
        request: odata('API_PURCHASEORDER_PROCESS_SRV', 'A_PurchaseOrder'),
        records: '$.d.results',
        id: '$.PurchaseOrder',
        pagination: page,
        fields: omit('to_PurchaseOrderItem', 'to_PurchaseOrderNote'),
        relations: [{ type: 'ORDERED_FROM', target: 'suppliers', field: 'Supplier' }],
      },
      supplier_invoices: {
        label: 'SAP_SUPPLIER_INVOICE',
        description: 'Supplier invoices.',
        request: odata('API_SUPPLIERINVOICE_PROCESS_SRV', 'A_SupplierInvoice'),
        records: '$.d.results',
        id: '$.__metadata.uri',
        pagination: page,
        fields: omit('to_SelectedDeliveryNotes', 'to_SelectedPurchaseOrders', 'to_SelectedServiceEntrySheets', 'to_SuplrInvcItemPurOrdRef', 'to_SupplierInvoiceItemGLAcct', 'to_SupplierInvoiceTax', 'to_SupplierInvoiceWhldgTax'),
        relations: [{ type: 'INVOICED_BY', target: 'suppliers', field: 'InvoicingParty' }],
      },
      journal_entry_items: {
        label: 'SAP_JOURNAL_ENTRY_ITEM',
        description: 'General ledger line items. Large; off by default.',
        optional: true,
        request: odata('API_JOURNALENTRYITEMBASIC_SRV', 'A_JournalEntryItemBasic'),
        records: '$.d.results',
        id: '$.__metadata.uri',
        pagination: page,
        fields: omit(),
        relations: [{ type: 'FOR_CUSTOMER', target: 'customers', field: 'Customer' }],
      },
    },
  },
};
