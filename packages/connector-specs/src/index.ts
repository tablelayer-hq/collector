import type { ConnectorDefinition } from '@ctx/connector-kit';
import { sapBusinessOne } from './sap-business-one.ts';
import { sapS4hana } from './sap-s4hana.ts';

// Connector specs maintained here, on top of the built-in catalog of @ctx/connector-kit.
// Data only (no drivers, no runtime), so the platform can list them without
// depending on the connectors that reach customer systems.
// `group` overrides the directory section where the spec categories have no fit.

export const extraConnectors: Array<{ definition: ConnectorDefinition; group?: string }> = [
  { definition: sapS4hana, group: 'ERP' },
  { definition: sapBusinessOne, group: 'ERP' },
];

export const getExtraConnector = (id: string): ConnectorDefinition | undefined => extraConnectors.find((c) => c.definition.spec.id === id)?.definition;
