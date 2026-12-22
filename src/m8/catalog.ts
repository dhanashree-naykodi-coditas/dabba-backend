import type { Role } from '../m1/roles.js';

export interface NoticeType {
  audiences: Role[] | 'any';
  /** The only data fields a request may carry (M8-EC-11, M8-NFR-05: least data that works). */
  fields: string[];
  essential?: boolean;
  /** Placeholder wording for local testing only. Real wording is the client's (OQ-095). */
  templates: Record<string, string>;
}

const STAFF: Role[] = ['operations', 'lead', 'administrator', 'finance'];

export const CATALOGUE: Record<string, NoticeType> = {
  verification_code: { audiences: 'any', fields: ['code', 'purpose'], essential: true, templates: { en: 'Your Dabba code is {code}.' } },
  meal_moved: { audiences: ['customer'], fields: ['day', 'new_cook'], templates: { en: 'Your meal on {day} will come from {new_cook}.' } },
  ops_alert: { audiences: STAFF, fields: ['kind', 'reference'], templates: { en: 'Alert: {kind} ({reference}).' } },
  allergen_change: { audiences: ['customer'], fields: ['day', 'cook'], essential: true, templates: { en: 'The meal on {day} from {cook} has changed its allergens or diet. Please check the menu.' } },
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
  data_breach: { audiences: 'any', fields: [], essential: true, templates: { en: 'We found a problem that may affect your data. Please contact us.' } },
};

export function fill(template: string, data: Record<string, unknown>): string {
  return template.replace(/\{(\w+)\}/g, (_, k) => {
    if (data[k] === undefined || data[k] === null) throw new Error(`missing_field:${k}`);
    return String(data[k]);
  });
}
