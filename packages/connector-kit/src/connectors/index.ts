import { airtable } from './airtable.ts'
import { asana } from './asana.ts'
import { brevo } from './brevo.ts'
import { clickup } from './clickup.ts'
import { confluence } from './confluence.ts'
import { docusign } from './docusign.ts'
import { fireflies } from './fireflies.ts'
import { gong } from './gong.ts'
import { googleAnalytics } from './google-analytics.ts'
import { googleSearchConsole } from './google-search-console.ts'
import { googleSheets } from './google-sheets.ts'
import { hubspot } from './hubspot.ts'
import { intercom } from './intercom.ts'
import { jira } from './jira.ts'
import { lemonsqueezy } from './lemonsqueezy.ts'
import { linear } from './linear.ts'
import { loopio } from './loopio.ts'
import { monday } from './monday.ts'
import { netsuite } from './netsuite.ts'
import { notion } from './notion.ts'
import { paddle } from './paddle.ts'
import { pipedrive } from './pipedrive.ts'
import { planhat } from './planhat.ts'
import { posthog } from './posthog.ts'
import { quickbooks } from './quickbooks.ts'
import { salesforce } from './salesforce.ts'
import { salesloft } from './salesloft.ts'
import { semrush } from './semrush.ts'
import { sensorTower } from './sensor-tower.ts'
import { sentry } from './sentry.ts'
import { servicenow } from './servicenow.ts'
import { similarweb } from './similarweb.ts'
import { stripe } from './stripe.ts'
import { trello } from './trello.ts'
import { trustpilot } from './trustpilot.ts'
import { xero } from './xero.ts'
import { youtrack } from './youtrack.ts'
import { zendesk } from './zendesk.ts'

import type { ConnectorDefinition } from '../types.ts'

export { airtable, asana, brevo, clickup, confluence, docusign, fireflies, gong, googleAnalytics, googleSearchConsole, googleSheets, hubspot, intercom, jira, lemonsqueezy, linear, loopio, monday, netsuite, notion, paddle, pipedrive, planhat, posthog, quickbooks, salesforce, salesloft, semrush, sensorTower, sentry, servicenow, similarweb, stripe, trello, trustpilot, xero, youtrack, zendesk }

/** Every built-in connector, in catalog order (by category: CRM and sales, billing, accounting, support, work, knowledge, data, analytics, market intelligence). */
export const builtinConnectors: ConnectorDefinition[] = [
  hubspot,
  salesforce,
  pipedrive,
  salesloft,
  stripe,
  paddle,
  lemonsqueezy,
  quickbooks,
  xero,
  netsuite,
  zendesk,
  intercom,
  servicenow,
  planhat,
  gong,
  fireflies,
  jira,
  linear,
  asana,
  clickup,
  monday,
  trello,
  youtrack,
  sentry,
  notion,
  confluence,
  googleSheets,
  airtable,
  docusign,
  loopio,
  posthog,
  googleAnalytics,
  brevo,
  googleSearchConsole,
  sensorTower,
  similarweb,
  semrush,
  trustpilot
]
