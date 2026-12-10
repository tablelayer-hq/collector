import { describe, expect, it } from 'vitest';
import { errorClassOf, leadingKeyword, mongoErrorClass, mysqlErrorClass, mysqlSourceErrorClass, normaliseStatement, pgSourceErrorClass, referencedFromShowplan, sqlServerErrorClass, sqlServerLogicalType, sqlServerNativeType, sqlServerOptions, sqlServerSourceErrorClass } from '../src/index.ts';

// Why a connection to a source failed, as `collector test` and the heartbeat report it:
// a refused login is `auth` on every wire kind, separate from a missing privilege.

describe('source error classes', () => {
  it('postgres and redshift: 28P01 and 28000 are auth; statement classes stay', () => {
    expect(pgSourceErrorClass({ code: '28P01', message: 'password authentication failed for user "shop"' })).toBe('auth');
    expect(pgSourceErrorClass({ code: '28000', message: 'no pg_hba.conf entry for host' })).toBe('auth');
    expect(pgSourceErrorClass({ code: '42501', message: 'permission denied for table orders' })).toBe('permission');
    expect(pgSourceErrorClass({ code: 'ECONNREFUSED', message: 'connect ECONNREFUSED 127.0.0.1:5432' })).toBe('network');
    expect(pgSourceErrorClass(new Error('timeout expired'))).toBe('timeout');
    expect(pgSourceErrorClass(new Error('Connection terminated due to connection timeout'))).toBe('timeout');
    expect(pgSourceErrorClass(new Error('Query read timeout'))).toBe('timeout');
    // Validation keeps its own classes: a login problem there is not a statement error.
    expect(errorClassOf({ code: '28P01' })).toBe('other');
  });

  it('mysql: 1045, 1044 and 1698 are auth for the connection, permission for a statement', () => {
    for (const errno of [1045, 1044, 1698]) expect(mysqlSourceErrorClass({ errno, code: 'ER_ACCESS_DENIED_ERROR' }), String(errno)).toBe('auth');
    expect(mysqlErrorClass({ errno: 1045 })).toBe('permission');
    expect(mysqlSourceErrorClass({ errno: 1142, code: 'ER_TABLEACCESS_DENIED_ERROR' })).toBe('permission');
    expect(mysqlSourceErrorClass({ code: 'ETIMEDOUT' })).toBe('timeout');
    expect(mysqlSourceErrorClass({ code: 'ENOTFOUND' })).toBe('network');
  });

  it('sqlserver: 18456 and ELOGIN are auth for the connection, 229 is permission', () => {
    // mssql wraps the server error: ConnectionError { code: 'ELOGIN', originalError: { number: 18456 } }.
    expect(sqlServerSourceErrorClass({ name: 'ConnectionError', code: 'ELOGIN', originalError: { number: 18456 } })).toBe('auth');
    expect(sqlServerSourceErrorClass({ number: 4060 })).toBe('auth');
    expect(sqlServerSourceErrorClass({ code: 'ESOCKET' })).toBe('network');
    expect(sqlServerSourceErrorClass({ code: 'ETIMEOUT' })).toBe('timeout');
    expect(sqlServerSourceErrorClass({ code: 'EREQUEST', number: 229 })).toBe('permission');
    expect(sqlServerErrorClass({ number: 18456 })).toBe('other');
    expect(sqlServerErrorClass({ number: 102 })).toBe('syntax');
    expect(sqlServerErrorClass({ number: 208 })).toBe('unknown_object');
    expect(sqlServerErrorClass({ number: 207 })).toBe('unknown_object');
    expect(sqlServerErrorClass({ number: 245 })).toBe('type');
  });

  it('sqlserver: types, options, statement texts and showplans', () => {
    expect(sqlServerNativeType('nvarchar', 400, 0, 0)).toBe('nvarchar(200)');
    expect(sqlServerNativeType('varchar', -1, 0, 0)).toBe('varchar(max)');
    expect(sqlServerNativeType('decimal', 9, 19, 4)).toBe('decimal(19,4)');
    expect(sqlServerNativeType('datetime2', 8, 27, 7)).toBe('datetime2(7)');
    expect(['bit', 'money', 'datetimeoffset(7)', 'uniqueidentifier', 'ntext', 'rowversion'].map(sqlServerLogicalType)).toEqual(['boolean', 'number', 'timestamp', 'uuid', 'other', 'binary']);
    // TLS on and verified unless the source says otherwise; Entra secrets go to the driver's own auth.
    expect(sqlServerOptions({ host: 'h', database: 'd', auth: { type: 'sql', user: 'u', password: 'p' } })).toMatchObject({ server: 'h', port: 1433, user: 'u', options: { encrypt: true, trustServerCertificate: false } });
    expect(sqlServerOptions({ host: 'h', database: 'd', auth: { type: 'entraServicePrincipal', tenantId: 't', clientId: 'c', clientSecret: 's' } }).authentication).toEqual({ type: 'azure-active-directory-service-principal-secret', options: { tenantId: 't', clientId: 'c', clientSecret: 's' } });
    expect(normaliseStatement('SELECT c.[email] FROM [shop].[sales].[orders] o JOIN customers c ON o.customer_id = c.id', 'shop')).toBe('SELECT c.email FROM sales.orders o JOIN dbo.customers c ON o.customer_id = c.id');
    expect(normaliseStatement('SELECT * FROM other.sales.orders', 'shop')).toBe('SELECT * FROM other.sales.orders');
    expect(leadingKeyword('/* hi */ -- x\n (SELECT 1)')).toBe('SELECT');
    expect(leadingKeyword('WITH x AS (SELECT 1) DELETE FROM t')).toBe('WITH');
    const plan = '<ShowPlanXML><StmtSimple StatementType="SELECT"><Object Database="[shop]" Schema="[sales]" Table="[orders]" Alias="[o]" /><ColumnReference Database="[shop]" Schema="[sales]" Table="[orders]" Alias="[o]" Column="[id]" /><ColumnReference Column="Expr1001" /></StmtSimple></ShowPlanXML>';
    expect(referencedFromShowplan(plan)).toEqual({ datasets: ['sales.orders'], fields: ['orders.id'] });
  });

  it('mongodb: code 18 and AuthenticationFailed are auth; 13 is permission', () => {
    expect(mongoErrorClass({ code: 18, codeName: 'AuthenticationFailed', name: 'MongoServerError' })).toBe('auth');
    expect(mongoErrorClass({ name: 'MongoServerError', codeName: 'AuthenticationFailed' })).toBe('auth');
    expect(mongoErrorClass({ code: 13, codeName: 'Unauthorized', name: 'MongoServerError' })).toBe('permission');
    expect(mongoErrorClass({ code: 50, codeName: 'MaxTimeMSExpired', name: 'MongoServerError' })).toBe('timeout');
    expect(mongoErrorClass({ name: 'MongoServerSelectionError', message: 'Server selection timed out after 15000 ms' })).toBe('timeout');
    expect(mongoErrorClass({ name: 'MongoServerSelectionError', message: 'connect ECONNREFUSED 127.0.0.1:27017' })).toBe('network');
  });
});
