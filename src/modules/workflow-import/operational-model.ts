import { createOperationsSchema } from './operational-shape';
export * from './operational-shape';

export const tutorBalanceKey = 'tutor_fee_balance_minor';
export const tutorFields = ['student', 'course', 'topic', 'tutor', 'start_time', 'end_time', 'tutor_fee_due_minor', 'tutor_fee_paid_minor', tutorBalanceKey] as const;
export const workflowOperationsSchema = createOperationsSchema(tutorFields);
