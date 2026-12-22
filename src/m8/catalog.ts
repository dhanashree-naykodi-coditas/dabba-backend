import type { Role } from '../m1/roles.js';

export interface NoticeType {
  audiences: Role[] | 'any';
  /** The only data fields a request may carry (M8-EC-11, M8-NFR-05: least data that works). */
  fields: string[];
  essential?: boolean;
  /** Safety or money wording: not sent until a named person has approved it (M8-FR-18). */
  needsApproval?: boolean;
  /** Sent on every channel of the route at once, not main then fallback (M8-FR-07). */
  allChannels?: boolean;
  /** The customer is asked to confirm; an unconfirmed notice counts as not delivered (M8-FR-07). */
  needsConfirmation?: boolean;
  /** Placeholder wording for local testing only. Real wording is the client's (OQ-095). */
  templates: Record<string, string>;
}

const STAFF: Role[] = ['operations', 'lead', 'administrator', 'finance'];

export const CATALOGUE: Record<string, NoticeType> = {
  verification_code: { audiences: 'any', fields: ['code', 'purpose'], essential: true, templates: { en: 'Your Dabba code is {code}.' } },
  meal_moved: { audiences: ['customer'], fields: ['day', 'new_cook'], templates: { en: 'Your meal on {day} will come from {new_cook}.' } },
  ops_alert: { audiences: STAFF, fields: ['kind', 'reference'], essential: true, templates: { en: 'Alert: {kind} ({reference}).' } },
  allergen_change: { audiences: ['customer'], fields: ['day', 'cook'], essential: true, needsApproval: true, allChannels: true, needsConfirmation: true, templates: { en: 'The meal on {day} from {cook} has changed its allergens or diet. Please check the menu.' } },
  request_outcome: { audiences: ['customer'], fields: ['kind', 'outcome', 'days'], essential: true, templates: { en: 'Your {kind} request: {outcome} ({days}).' } },
  exception_outcome: { audiences: ['customer'], fields: ['day'], essential: true, templates: { en: 'An exception was approved: your meal on {day} is skipped and not charged.' } },
  cook_new_meal: { audiences: ['cook'], fields: ['day'], essential: true, templates: { en: 'A meal was added to your list for {day}.' } },
  meal_unfulfilled: { audiences: ['customer'], fields: ['day'], essential: true, templates: { en: 'We could not arrange your meal on {day}. You will not be charged for it.' } },
  rider_task_changed: { audiences: ['rider'], fields: ['day', 'what'], essential: true, templates: { en: 'Your delivery for {day} changed: {what}.' } },
  rider_task_cancelled: { audiences: ['rider'], fields: ['day'], essential: true, templates: { en: 'Your delivery for {day} was cancelled.' } },
  issue_outcome: { audiences: ['customer'], fields: ['day', 'outcome'], essential: true, templates: { en: 'About your meal on {day}: {outcome}.' } },
  case_reply_request: { audiences: ['cook', 'rider'], fields: ['day'], essential: true, templates: { en: 'Please reply about the meal on {day}.' } },
  case_decided: { audiences: ['cook', 'rider'], fields: ['day', 'cause'], essential: true, templates: { en: 'The case about the meal on {day} was decided: {cause}.' } },
  exception_refused: { audiences: ['customer'], fields: ['day'], essential: true, templates: { en: 'We could not make an exception for {day}.' } },
  advance_confirmed: { audiences: ['customer'], fields: ['amount', 'receipt'], essential: true, needsApproval: true, templates: { en: 'Your payment of {amount} is confirmed. Receipt {receipt}.' } },
  payment_failed: { audiences: ['customer'], fields: [], essential: true, needsApproval: true, templates: { en: 'Your payment did not go through. Your plan has not started.' } },
  payment_problem: { audiences: ['customer'], fields: [], essential: true, needsApproval: true, templates: { en: 'There is a problem with your payment. Please pay again to keep your plan.' } },
  payout_paid: { audiences: ['cook'], fields: ['amount'], essential: true, needsApproval: true, templates: { en: 'Your payout of {amount} was sent.' } },
  deduction_held: { audiences: ['cook'], fields: [], essential: true, needsApproval: true, templates: { en: 'A deduction is on hold until your contest is decided.' } },
  refund_done: { audiences: ['customer'], fields: ['amount'], essential: true, needsApproval: true, templates: { en: 'A refund of {amount} was sent to you.' } },
  safety_incident: { audiences: ['operations', 'lead', 'administrator'], fields: ['reference'], essential: true, needsApproval: true, allChannels: true, templates: { en: 'SAFETY INCIDENT {reference}. Please acknowledge it in the inbox.' } },
  urgent_escalation: { audiences: ['operations', 'lead', 'administrator'], fields: ['customer', 'day', 'cook', 'why'], essential: true, templates: { en: 'An urgent notice was {why}: customer {customer}, meal on {day} from {cook}. Please call her.' } },
  data_breach: { audiences: 'any', fields: [], essential: true, needsApproval: true, templates: { en: 'We found a problem that may affect your data. Please contact us.' } },
};

export function fill(template: string, data: Record<string, unknown>): string {
  return template.replace(/\{(\w+)\}/g, (_, k) => {
    if (data[k] === undefined || data[k] === null) throw new Error(`missing_field:${k}`);
    return String(data[k]);
  });
}
