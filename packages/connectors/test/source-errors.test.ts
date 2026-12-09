import { describe, expect, it } from 'vitest';
import { errorClassOf, mongoErrorClass, mysqlErrorClass, mysqlSourceErrorClass, pgSourceErrorClass } from '../src/index.ts';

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

  it('mongodb: code 18 and AuthenticationFailed are auth; 13 is permission', () => {
    expect(mongoErrorClass({ code: 18, codeName: 'AuthenticationFailed', name: 'MongoServerError' })).toBe('auth');
    expect(mongoErrorClass({ name: 'MongoServerError', codeName: 'AuthenticationFailed' })).toBe('auth');
    expect(mongoErrorClass({ code: 13, codeName: 'Unauthorized', name: 'MongoServerError' })).toBe('permission');
    expect(mongoErrorClass({ code: 50, codeName: 'MaxTimeMSExpired', name: 'MongoServerError' })).toBe('timeout');
    expect(mongoErrorClass({ name: 'MongoServerSelectionError', message: 'Server selection timed out after 15000 ms' })).toBe('timeout');
    expect(mongoErrorClass({ name: 'MongoServerSelectionError', message: 'connect ECONNREFUSED 127.0.0.1:27017' })).toBe('network');
  });
});
