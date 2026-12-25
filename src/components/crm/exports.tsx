'use client';
import { exportSchemas } from '@/modules/crm/exports';
import { ExportForm, type ExportProps } from './export-form';

export function ExportWorkspace(props: ExportProps) {
  return <ExportForm {...props} exportSchemas={exportSchemas} />;
}
