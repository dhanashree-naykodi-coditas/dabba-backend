// Names and kinds only. No values (T-M1-008, M1-FR-020). Source: modules/m1-platform-foundation/requirements.md
export type Kind = 'time_of_day' | 'cutoff' | 'minutes' | 'hours' | 'whole_number' | 'day_list' | 'amount'
  | 'text' | 'text_list' | 'timezone' | 'currency' | 'plan_list' | 'structured';
export interface Def { name: string; description: string; kind: Kind; owner: string; money?: boolean }

const d = (name: string, description: string, kind: Kind, owner: string, money = false): Def => ({ name, description, kind, owner, money });

export const PARAMETER_DEFINITIONS: Def[] = [
  // REQ-027
  d('lunch.deadline', 'Lunch delivery deadline', 'time_of_day', 'M5'),
  d('m2.cutoff', 'Skip, pause and redirect cutoff: time on an earlier day', 'cutoff', 'M2'),
  d('platform.working_days', 'Working days', 'day_list', 'M2'),
  d('m2.referral_reward', 'Referral reward', 'amount', 'M2', true),
  d('m7.payout_day', 'Payout day', 'day_list', 'M7', true),
  d('m7.payout_deductions', 'Payout deductions', 'structured', 'M7', true),
  d('m2.shared_subscription_rules', 'Shared-subscription rules', 'structured', 'M2'),
  d('m2.customer_plans', 'Customer plans', 'plan_list', 'M2', true),
  d('m7.platform_charges', 'Platform charges', 'structured', 'M7', true),
  // not named in REQ-027, registered per OQ-047
  d('m6.exception_payment', 'Payment to the cook for an approved late-cancellation exception', 'amount', 'M6', true),
  d('m7.late_credit', 'Credit for a late meal', 'amount', 'M7', true),
  d('m5.failed_delivery_reasons', 'Reasons a delivery can fail (a list the client chooses)', 'text_list', 'M5'),
  d('m5.late_minutes', 'Minutes after the lunch deadline that make a meal late', 'minutes', 'M5'),
  d('m6.reporting_window_hours', 'Reporting window for an issue', 'hours', 'M6'),
  d('m6.contest_period_hours', 'Contest period', 'hours', 'M6'),
  d('m6.lead_target_hours', "Lead's target time for a contest", 'hours', 'M6'),
  d('m2.trial_days', 'Free-trial length', 'whole_number', 'M2'),
  d('m2.trial_meals', 'Free-trial number of meals', 'whole_number', 'M2'),
  d('m2.max_pause_days', 'Maximum length of a pause', 'whole_number', 'M2'),
  d('m4.replacement_latest_time', 'Latest time to attempt a replacement', 'time_of_day', 'M4'),
  d('m4.room_hold_minutes', 'How long room is held for a new subscription', 'minutes', 'M4'),
  d('platform.delivery_areas', 'List of delivery areas', 'text_list', 'M3'),
  d('m5.rider_assignment_lead_minutes', 'Time before pickup by which every task must have a rider', 'minutes', 'M5'),
  d('m5.max_clock_gap_minutes', "Largest allowed difference between a rider phone's clock and the platform's", 'minutes', 'M5'),
  d('m5.retry_wait_minutes', 'Wait before the rider app shows "not sent, retrying"', 'minutes', 'M5'),
  // DEC-035
  d('platform.time_zone', 'Business time zone', 'timezone', 'platform'),
  d('platform.currency', 'Currency', 'currency', 'platform'),
  d('m1.retention_days', 'Retention period for financial and case records', 'whole_number', 'M1'),
  d('m2.report_photo_limit', 'Photos allowed in a customer report', 'whole_number', 'M2'),
  d('m3.capacity_change_deadline', 'Deadline for a cook to change her capacity: time, days before the day it applies to', 'cutoff', 'M3'),
  d('m3.menu_publication_deadline', 'Menu publication deadline: time, days before the week starts', 'cutoff', 'M3'),
  d('m3.menu_change_deadline', 'Menu change deadline: time, days before the day it applies to', 'cutoff', 'M3'),
  d('m3.unavailable_notice_hours', 'Notice a cook gives when unavailable', 'hours', 'M3'),
  d('m5.steel_boxes_per_customer', 'Steel boxes allowed per customer', 'whole_number', 'M5'),
  d('m5.early_warning_minutes', 'Lead time of the early warning before pickup', 'minutes', 'M5'),
  d('m6.exception_limit', 'Late-cancellation exceptions per customer', 'whole_number', 'M6'),
  d('m6.exception_reasons', 'Valid reasons for an exception', 'text_list', 'M6'),
  d('m6.case_wait_hours', 'Time a case may wait for a decision', 'hours', 'M6'),
  d('m6.alert_response_minutes', 'Response time for an alert', 'minutes', 'M6'),
  d('m6.case_reply_hours', 'Time a cook or rider has to reply to a case', 'hours', 'M6'),
  d('m6.credit_review_total', 'Monthly credit total per customer that triggers a review', 'amount', 'M6', true),
  d('m7.min_payout', 'Minimum cook payout', 'amount', 'M7', true),
  d('m8.languages', 'Languages of notices', 'text_list', 'M8'),
  d('m8.log_retention_days', 'Retention of the notification delivery log', 'whole_number', 'M8'),
  // M8 core (working assumptions, DEC-033; values are not decided)
  d('m8.channel_routes', 'Channels per audience role and notice type, main first, second channel last', 'structured', 'M8'),
  d('m8.escalation_before_meal_minutes', 'Minutes before the meal by which an unconfirmed urgent notice is escalated to operations', 'minutes', 'M8'),
  d('m8.reminder_minutes', 'Minutes between reminders of a safety alert that is not acknowledged', 'minutes', 'M8'),
  d('m8.retry_limit', 'Attempts per channel before the next channel or failure', 'whole_number', 'M8'),
  d('m8.retry_wait_minutes', 'First wait between retries; doubles each time', 'minutes', 'M8'),
  d('m8.default_language', 'Language used when the recipient language is not offered', 'text', 'M8'),
  // sign-in values (M1-FR-015, local-development.md section 3)
  d('m1.code_expiry_minutes', 'Sign-in code lifetime', 'minutes', 'M1'),
  d('m1.code_request_limit', 'Code requests allowed within the block window', 'whole_number', 'M1'),
  d('m1.failed_attempt_limit', 'Failed sign-in attempts allowed within the block window', 'whole_number', 'M1'),
  d('m1.block_window_minutes', 'Block window for code requests and failed attempts', 'minutes', 'M1'),
  d('m1.ops_idle_minutes', 'Idle time after which an operations session ends', 'minutes', 'M1'),
];
